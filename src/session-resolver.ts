/**
 * session-resolver.ts — Pure session-name resolution helpers
 *
 * Extracted from daemon.ts. Resolves fuzzy session names (exact → prefix →
 * substring) and disk paths for sessions defined in config, registry, or
 * Claude history.jsonl. No daemon state — all deps passed in.
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { TmxConfig, SessionConfig, RuntimeOverride, ConversationPin } from "./types.js";
import type { Registry } from "./registry.js";
import { parseRecentProjects, findNamedSessions, deriveName, isValidName, nextSuffix } from "./registry.js";
import type { StateManager } from "./state.js";
import { TranscriptTitleCache } from "./title-cache.js";
import type { Logger } from "./log.js";

/**
 * Fuzzy-match a session name (exact → prefix → substring) against config
 * sessions and registry entries. Returns null on no-match or ambiguous match.
 */
export function resolveSessionName(
  config: TmxConfig,
  registry: Registry,
  input: string,
): string | null {
  const names = config.sessions.map((s) => s.name);
  for (const entry of registry.entries()) {
    if (!names.includes(entry.name)) names.push(entry.name);
  }
  if (names.includes(input)) return input;
  const prefix = names.filter((n) => n.startsWith(input));
  if (prefix.length === 1) return prefix[0];
  const substring = names.filter((n) => n.includes(input));
  if (substring.length === 1) return substring[0];
  return null;
}

/**
 * Resolve a session name to its cwd path. Returns null if no match or the
 * resolved session has no path.
 */
export function resolveSessionPath(
  config: TmxConfig,
  registry: Registry,
  sessionName: string,
): string | null {
  const resolved = resolveSessionName(config, registry, sessionName);
  if (!resolved) return null;
  const cfg = config.sessions.find((s: SessionConfig) => s.name === resolved);
  if (cfg?.path) return cfg.path;
  for (const entry of registry.entries()) {
    if (entry.name === resolved && entry.path) return entry.path;
  }
  return null;
}

/**
 * Resolve an `operad open` target to an absolute path. Searches config
 * sessions, registry, and ~/.claude/history.jsonl. Returns null on no-match.
 */
export function resolveOpenTarget(
  config: TmxConfig,
  registry: Registry,
  input: string,
): string | null {
  const lower = input.toLowerCase();

  const configExact = config.sessions.find((s) => s.name === lower && s.path);
  if (configExact?.path) return resolve(configExact.path);

  const regExact = registry.find(lower);
  if (regExact) return regExact.path;

  const historyPath = join(homedir(), ".claude", "history.jsonl");
  const recent = parseRecentProjects(historyPath, 1000);

  const recentExact = recent.find((p) => p.name === lower);
  if (recentExact) return recentExact.path;

  const allSources: Array<{ name: string; path: string }> = [
    ...config.sessions.filter((s) => s.path).map((s) => ({ name: s.name, path: s.path! })),
    ...registry.entries().map((e) => ({ name: e.name, path: e.path })),
    ...recent,
  ];

  const prefix = allSources.filter((s) => s.name.startsWith(lower));
  if (prefix.length === 1) return resolve(prefix[0].path);

  const substring = allSources.filter((s) => s.name.includes(lower));
  if (substring.length === 1) return resolve(substring[0].path);

  if (prefix.length > 0) return resolve(prefix[0].path);
  if (substring.length > 0) return resolve(substring[0].path);

  return null;
}

/**
 * Resolve which Claude sessions to auto-start based on Claude history recency.
 *
 * Phase 1: Primary instances — one per project path, no session_id, uses `cc`.
 * Phase 2: Named sessions — user-renamed via /rename, resumed by session_id.
 * Phase 3: Partition into auto-start vs visible-only vs hidden based on config.
 *
 * Non-claude sessions (services/daemons) are untouched — they always start.
 * Called during boot() after mergeRegistrySessions() but before startAllSessions().
 *
 * NOTE: Mutates config.sessions (enables/disables sessions) and calls
 * registry.add() for newly discovered projects. Both mutations are
 * intentional — callers expect the side effects.
 */
export function resolveBootSessions(
  config: TmxConfig,
  registry: Registry,
  state: StateManager,
  log: Logger,
  // Path to Claude's history.jsonl. Defaults to the real per-user file; tests
  // pass a fixture so they don't read (and aren't slowed by) the real history.
  historyPath: string = join(homedir(), ".claude", "history.jsonl"),
  // Where to persist the rename-scan cache (title-cache.ts) between boots,
  // or null to keep it in memory. The daemon passes a file beside its state;
  // the default keeps tests and library callers from writing anywhere.
  titleCachePath: string | null = null,
): void {
  const recentProjects = parseRecentProjects(historyPath, 1000);
  const titles = new TranscriptTitleCache(titleCachePath);
  const namedSessions = findNamedSessions(historyPath, 7, titles);
  titles.save();
  const { auto_start, visible } = config.boot;

  /**
   * True when the user closed this project and hasn't gone back to it.
   *
   * Recency on its own cannot express that: a project you just exited is the
   * most recent thing in Claude's history, so quitting a session was the
   * surest way to get it auto-started on the next boot. A close therefore
   * outranks recency until the project shows activity NEWER than the close,
   * which means the user picked it up again.
   */
  const manualCloses = config.boot.respect_manual_exit ? state.getManualCloses() : {};
  const isManuallyClosed = (projectPath: string, lastActive: string): boolean => {
    const closedAt = manualCloses[resolve(projectPath)];
    if (!closedAt) return false;
    const closedMs = Date.parse(closedAt);
    if (Number.isNaN(closedMs)) return false;
    const activeMs = Date.parse(lastActive);
    return Number.isNaN(activeMs) || activeMs <= closedMs;
  };
  const skippedAsClosed: string[] = [];

  // Build path→config lookup (one entry per path for primary matching).
  //
  // Named instances (session_id set) are excluded: they are Phase 2's
  // domain, and repurposing one as the primary meant clearing its
  // session_id below — which destroyed the very marker Phase 2's dedup
  // relies on. After each boot the last config entry for a path was the
  // named session the previous boot had just registered, so every boot
  // wiped it and re-registered the "missing" named session under a fresh
  // -N suffix. On one device that minted 51 duplicates of one session,
  // each boot starting another `claude --resume` of the same conversation
  // until memory ran out.
  const configByPath = new Map<string, SessionConfig>();
  for (const s of config.sessions) {
    if (s.path && !s.session_id) configByPath.set(resolve(s.path), s);
  }

  // Track ranked claude sessions for partitioning
  const recentClaude: { config: SessionConfig; rank: number }[] = [];
  let rank = 0;

  // --- Phase 1: Primary instances (one per project, no session_id, uses cc) ---
  for (const proj of recentProjects) {
    if (rank >= visible) break;

    const resolvedPath = resolve(proj.path);
    if (isManuallyClosed(resolvedPath, proj.last_active)) {
      skippedAsClosed.push(deriveName(proj.path));
      continue;
    }
    const existing = configByPath.get(resolvedPath);

    if (existing) {
      if (existing.type === "claude" && existing.enabled) {
        // Primary instance uses cc (--continue). configByPath only holds
        // entries without a session_id, so nothing needs clearing here —
        // and named instances are never hijacked into primaries.
        recentClaude.push({ config: existing, rank: rank++ });
      }
    } else {
      // Untracked project — auto-register
      const name = deriveName(proj.path);
      if (!config.sessions.find((s) => s.name === name)) {
        registry.add({ name, path: resolvedPath, priority: 50, auto_go: false });
        const newConfig: SessionConfig = {
          name, type: "claude", path: resolvedPath, command: undefined,
          auto_go: false, priority: 50, depends_on: [], headless: false,
          env: {}, health: undefined, max_restarts: 3, restart_backoff_s: 5,
          enabled: true, bare: false,
        };
        config.sessions.push(newConfig);
        configByPath.set(resolvedPath, newConfig);
        recentClaude.push({ config: newConfig, rank: rank++ });
      }
    }
  }

  // --- Phase 2: Named sessions (user-renamed via /rename, resumed by session_id) ---
  const registeredIds = new Set<string>();
  // Check existing config/registry for already-registered named sessions
  for (const s of config.sessions) {
    if (s.session_id) registeredIds.add(s.session_id);
  }

  for (const named of namedSessions) {
    if (rank >= visible) break;
    if (registeredIds.has(named.session_id)) continue;
    // Registry backstop: config.sessions can lose a merged entry (name
    // conflict with the TOML, in-memory mutation), but registry.json
    // persists across boots. Never mint a second name for a session_id
    // the registry already tracks.
    if (registry.findBySessionId(named.session_id)) continue;

    const resolvedPath = resolve(named.path);
    if (isManuallyClosed(resolvedPath, named.last_active)) {
      skippedAsClosed.push(named.title);
      continue;
    }
    // Sanitize title to valid session name
    const titleName = named.title.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-");
    if (!titleName || !isValidName(titleName)) continue;

    // Check name conflicts — suffix if needed
    const existingNames = config.sessions.map((s) => s.name);
    const sessionName = existingNames.includes(titleName)
      ? nextSuffix(titleName, existingNames.filter((n) => n === titleName || n.match(new RegExp(`^${titleName}-\\d+$`))))
      : titleName;

    registry.add({
      name: sessionName, path: resolvedPath, priority: 50,
      auto_go: false, session_id: named.session_id,
    });

    const newConfig: SessionConfig = {
      name: sessionName, type: "claude", path: resolvedPath, command: undefined,
      auto_go: false, priority: 50, depends_on: [], headless: false,
      env: {}, health: undefined, max_restarts: 3, restart_backoff_s: 5,
      enabled: true, bare: false, session_id: named.session_id,
    };
    config.sessions.push(newConfig);
    registeredIds.add(named.session_id);
    recentClaude.push({ config: newConfig, rank: rank++ });
  }

  // Partition claude sessions: auto-start vs visible-only vs hidden
  const autoStartNames = new Set<string>();
  const visibleNames = new Set<string>();

  for (const { config: sc, rank: r } of recentClaude) {
    if (r < auto_start) {
      autoStartNames.add(sc.name);
    } else if (r < visible) {
      visibleNames.add(sc.name);
    }
  }

  // Disable claude sessions not in auto-start set
  for (const s of config.sessions) {
    if (s.type !== "claude") continue;
    if (autoStartNames.has(s.name)) continue;
    if (visibleNames.has(s.name)) {
      s.enabled = false;
      continue;
    }
    if (!autoStartNames.has(s.name)) {
      s.enabled = false;
    }
  }

  // Re-init state entries for any newly added sessions
  state.initFromConfig(config.sessions);

  log.info(`Boot recency: auto-start=[${[...autoStartNames].join(",")}] ` +
    `visible=[${[...visibleNames].join(",")}]` +
    (skippedAsClosed.length > 0 ? ` closed-by-user=[${skippedAsClosed.join(",")}]` : ""));
}

/**
 * Final boot-time adjustment of which sessions start, applied after the
 * recency partition and the ⭐ autostart pins. Mutates `enabled`.
 *
 * - A session the user stopped explicitly stays stopped (until an explicit
 *   start). Without this every non-Claude service was started again on each
 *   daemon restart, so `operad stop x2d` lasted only until the next upgrade.
 * - A session that is already running in tmux is adopted even if recency
 *   would not start it. Otherwise a dynamically opened session that ranked
 *   "visible" lost its state at boot and showed as pending while its agent
 *   kept running untracked (seen with `match`, 2026-11-26).
 *
 * `isRunning` answers "does this session already have live processes";
 * the daemon passes a tmux-session check.
 */
export function applyBootStopsAndAdoptions(
  sessions: SessionConfig[],
  userStops: Record<string, string>,
  isRunning: (s: SessionConfig) => boolean,
  log: Logger,
): { held: string[]; adopted: string[] } {
  const held: string[] = [];
  const adopted: string[] = [];
  for (const s of sessions) {
    if (userStops[s.name]) {
      if (s.enabled) held.push(s.name);
      s.enabled = false;
      continue;
    }
    if (!s.enabled && isRunning(s)) {
      s.enabled = true;
      adopted.push(s.name);
    }
  }
  if (held.length > 0) {
    log.info(`Boot: leaving stopped by user: ${held.join(", ")} (operad start <name> to start)`);
  }
  if (adopted.length > 0) {
    log.info(`Boot: adopting already-running sessions recency would not start: ${adopted.join(", ")}`);
  }
  return { held, adopted };
}

/**
 * Apply recorded agent switches (state.runtime_overrides) to TOML-declared
 * sessions: a session the user had switched from Claude Code to Codex in its
 * pane boots as Codex. An override only applies while the TOML still declares
 * the type it was recorded against — an edited TOML `type` is the user's
 * newer word. Returns the names of overrides that no longer apply (session
 * gone or TOML changed) so the caller can drop them.
 */
export function applyRuntimeOverrides(
  sessions: SessionConfig[],
  overrides: Record<string, RuntimeOverride>,
): string[] {
  const stale: string[] = [];
  for (const [name, o] of Object.entries(overrides)) {
    const cfg = sessions.find((s) => s.name === name);
    if (!cfg || cfg.type !== o.declared) {
      stale.push(name);
      continue;
    }
    cfg.type = o.type;
    // A conversation id from TOML belongs to the declared runtime.
    cfg.session_id = undefined;
  }
  return stale;
}

/**
 * Resume TOML-declared sessions on the conversation their agent was last
 * seen on (state.conversation_pins, written by the monitoring poll for
 * runtimes that can locate their conversations — agy, Codex).
 *
 * Call after applyRuntimeOverrides, so a session switched to Codex picks up
 * its Codex pin. A pin applies only to a session currently of the pin's
 * type: an id is meaningless to another runtime. Returns the names of pins
 * that no longer apply (session gone, or now a different agent).
 */
export function applyConversationPins(
  sessions: SessionConfig[],
  pins: Record<string, ConversationPin>,
): string[] {
  const stale: string[] = [];
  for (const [name, pin] of Object.entries(pins)) {
    const cfg = sessions.find((s) => s.name === name);
    if (!cfg || cfg.type !== pin.type) {
      stale.push(name);
      continue;
    }
    cfg.session_id = pin.id;
  }
  return stale;
}

/**
 * Rebuild the session list after a config reload (SIGHUP).
 *
 * `loadConfig()` returns only the TOML sessions, but the daemon also runs
 * sessions it opened itself (registry entries: auto-registered recent
 * projects, `operad open`, the dashboard). Replacing the list with the
 * TOML one made those vanish from status, health checks and the dashboard
 * until the next boot, while their tmux sessions kept running.
 *
 * Adds each registry session the TOML does not declare (TOML wins a name
 * clash, as at boot). For one the daemon already had, the live `enabled`
 * and `session_id` are kept: boot resolved them from recency and pins,
 * and a reload is not a reboot. Returns the names added.
 */
export function mergeReloadedSessions(
  fresh: SessionConfig[],
  previous: readonly SessionConfig[],
  registrySessions: readonly SessionConfig[],
): string[] {
  const declared = new Set(fresh.map((s) => s.name));
  const before = new Map(previous.map((s) => [s.name, s]));
  const added: string[] = [];
  for (const rc of registrySessions) {
    if (declared.has(rc.name)) continue;
    const prior = before.get(rc.name);
    if (prior) {
      rc.enabled = prior.enabled;
      rc.session_id = prior.session_id;
    }
    fresh.push(rc);
    declared.add(rc.name);
    added.push(rc.name);
  }
  return added;
}
