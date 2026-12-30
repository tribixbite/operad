/**
 * session-commands.ts — IPC/REST command handlers for session management
 *
 * Extracted from daemon.ts to reduce file size and improve separation of concerns.
 * Each cmd* method corresponds to one IPC command case (or REST endpoint) that
 * directly manipulates session lifecycle, registry, or returns session state.
 *
 * Dependencies are injected via OrchestratorContext.
 */

import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import type { IpcResponse } from "./types.js";
import type { OrchestratorContext } from "./orchestrator-context.js";
import {
  suspendSession,
  resumeSession,
  unfreezeSession,
  describeUnfreeze,
  sendGoToSession,
  sendKeys,
  sessionExists,
  createTermuxTab,
} from "./session.js";
import { getRuntime } from "./runtimes/index.js";
import {
  parseRecentProjects,
  deriveName,
  isValidName,
  nextSuffix,
} from "./registry.js";
import type { RecentProject } from "./registry.js";
import { runHealthSweep } from "./health.js";
import { computeQuotaStatus } from "./memory-db.js";
import { computeShutdownOrder } from "./deps.js";
import { resolveOpenTarget as resolveOpenTargetFn } from "./session-resolver.js";
import type { SessionConfig, SessionType } from "./types.js";

/** Format uptime as a human-readable string (e.g., "2h 15m") */
function formatUptime(start: Date): string {
  const ms = Date.now() - start.getTime();
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (days > 0) return `${days}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

/** Promise-based sleep */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * All IPC/REST session command handlers, extracted from Daemon.
 *
 * Receives only the shared OrchestratorContext — SSE refresh and status
 * notification after mutations go through ctx.pushSseState() and
 * ctx.updateStatusNotification() callbacks.
 */
export class SessionCommands {
  constructor(private readonly ctx: OrchestratorContext) {}

  // -- Status / info -----------------------------------------------------------

  /** Status command — return session states and daemon info */
  cmdStatus(name?: string): IpcResponse {
    const state = this.ctx.state.getState();
    const sessionLabels = this.ctx.state.getDisplayLabels("session");

    if (name) {
      const resolved = this.ctx.resolveName(name);
      if (!resolved) return { ok: false, error: `Unknown session: ${name}` };
      const s = state.sessions[resolved];
      if (!s) return { ok: false, error: `No state for session: ${resolved}` };
      return {
        ok: true,
        data: {
          session: s,
          config: this.ctx.config.sessions.find((c) => c.name === resolved),
        },
      };
    }

    const { budget, wake, agentConfigs } = this.ctx;
    const memoryDb = this.ctx.getMemoryDb();
    return {
      ok: true,
      data: {
        daemon_start: state.daemon_start,
        boot_complete: state.boot_complete,
        adb_fixed: state.adb_fixed,
        procs: budget.check(),
        wake_lock: wake.isHeld(),
        memory: state.memory ?? null,
        battery: state.battery ?? null,
        quota: memoryDb
          ? computeQuotaStatus(memoryDb, this.ctx.config.orchestrator)
          : null,
        trust: memoryDb
          ? agentConfigs.map((a) => {
              const { score, recommended } = memoryDb.getRecommendedAutonomy(a.name);
              return {
                agent: a.name,
                score,
                recommended,
                current: a.autonomy_level ?? "observe",
              };
            })
          : [],
        specializations: memoryDb
          ? (() => {
              try {
                const allSpecs = memoryDb.getSpecializations();
                // Lightweight summary: top domain per agent
                const byAgent = new Map<string, { domain: string; confidence: number }>();
                for (const s of allSpecs) {
                  const existing = byAgent.get(s.agent_name);
                  if (!existing || s.confidence > existing.confidence) {
                    byAgent.set(s.agent_name, { domain: s.domain, confidence: s.confidence });
                  }
                }
                return Array.from(byAgent.entries()).map(([agent, top]) => ({
                  agent,
                  top_domain: top.domain,
                  confidence: top.confidence,
                }));
              } catch {
                /* specializations table may not exist during first run */
                return [];
              }
            })()
          : [],
        sessions: Object.values(state.sessions).map((s) => {
          const cfg = this.ctx.config.sessions.find((c) => c.name === s.name);
          const label = sessionLabels[s.name] ?? null;
          return {
            ...s,
            type: cfg?.type ?? "daemon",
            path: cfg?.path ?? null,
            has_build_script: cfg?.path
              ? existsSync(join(cfg.path, "build-on-termux.sh"))
              : false,
            uptime: s.uptime_start ? formatUptime(new Date(s.uptime_start)) : null,
            // True when this session is defined in operad.toml. Lets the
            // dashboard group "registered" (config-defined) sessions above
            // ad-hoc/discovered ones in the inactive list.
            from_config: !!cfg,
            // Whether this session will auto-boot. Drives the dashboard's ⭐
            // autostart pin/badge. Reflects the effective `enabled` flag
            // (TOML/recency-resolved, then overlaid with the user's
            // persisted pin). Sessions with no config entry never autostart.
            autostart: cfg?.enabled ?? false,
            // Claude session_id (JSONL UUID) the conversation viewer should
            // open for this session. Prefer the runtime live-JSONL binding
            // (set when 2+ sessions share a project path), then the config
            // resume id, else null (viewer uses the project's most-recent
            // conversation). This is what disambiguates same-path sessions.
            session_id: s.bound_jsonl_id ?? cfg?.session_id ?? null,
            // Android package whose launcher activity the dashboard's "Launch
            // app" button should fire. Surfaces here so the UI can decide
            // whether to render the icon without re-fetching config.
            launch_package: cfg?.launch_package ?? null,
            // Display name the user gave it in the dashboard (state.json
            // display_labels); tmux, IPC and the CLI keep using `name`.
            label,
          };
        }),
      },
    };
  }

  // -- Lifecycle ---------------------------------------------------------------

  /** Start command — start one or all sessions (re-enables boot-disabled sessions on demand) */
  async cmdStart(name?: string): Promise<IpcResponse> {
    if (name) {
      const resolved = this.ctx.resolveName(name);
      if (!resolved) {
        // Not a loaded session — try fuzzy-matching to open it
        return this.cmdOpen(name);
      }
      // Re-enable if disabled by boot recency filtering (on-demand play)
      const sessionConfig = this.ctx.config.sessions.find((s) => s.name === resolved);
      if (sessionConfig && !sessionConfig.enabled) {
        sessionConfig.enabled = true;
        this.ctx.log.info(`Re-enabled session '${resolved}' for on-demand start`, {
          session: resolved,
        });
      }
      // An explicit start overrides an earlier exit: the user has asked for
      // this project again, so stop excluding it from auto-boot.
      const startPath = sessionConfig?.path ?? this.ctx.resolveSessionPath(resolved);
      if (startPath) this.ctx.state.clearManualClose(resolve(startPath));
      // Same for an earlier explicit stop: boot may start it again from now on.
      this.ctx.state.clearUserStop(resolved);
      const success = await this.ctx.startSession(resolved);
      return {
        ok: success,
        data: success ? `Started '${resolved}'` : `Failed to start '${resolved}'`,
      };
    }
    this.ctx.state.clearAllUserStops();
    await this.ctx.startAllSessions();
    return { ok: true, data: "All sessions started" };
  }

  /** Stop command — stop one or all sessions */
  async cmdStop(name?: string): Promise<IpcResponse> {
    if (name) {
      const resolved = this.ctx.resolveName(name);
      if (!resolved) return { ok: false, error: `Unknown session: ${name}` };
      const success = await this.ctx.stopSessionByName(resolved);
      // Remember it, so a daemon restart (upgrade, watchdog) does not start
      // it again. Only a single-session stop counts: "stop all" is also how
      // a shutdown or a full cycle starts, and must not leave everything
      // off at the next boot.
      if (success) this.ctx.state.recordUserStop(resolved);
      return {
        ok: success,
        data: success ? `Stopped '${resolved}'` : `Failed to stop '${resolved}'`,
      };
    }
    // Stop all in reverse dependency order
    const shutdownOrder = computeShutdownOrder(this.ctx.config.sessions);
    for (const batch of shutdownOrder) {
      await Promise.all(batch.sessions.map((n) => this.ctx.stopSessionByName(n)));
    }
    return { ok: true, data: "All sessions stopped" };
  }

  /** Restart command */
  async cmdRestart(name?: string): Promise<IpcResponse> {
    if (name) {
      const resolved = this.ctx.resolveName(name);
      if (!resolved) return { ok: false, error: `Unknown session: ${name}` };
      await this.ctx.stopSessionByName(resolved);
      await sleep(500);
      const success = await this.ctx.startSession(resolved);
      return {
        ok: success,
        data: success ? `Restarted '${resolved}'` : `Failed to restart '${resolved}'`,
      };
    }
    await this.cmdStop();
    await sleep(500);
    return this.cmdStart();
  }

  /**
   * Force-cleanup a session — "cleave broken stuff".
   *
   * The motivating case: termux-x11 crashes but the BambuStudio child
   * (or any other GUI consumer) is left orphaned, reparented to init,
   * still consuming CPU. Normal stop only kills processes the daemon
   * tracks; it can't reach an orphan whose adopted PID died with the
   * X server.
   *
   * Strategy:
   *   1. Run the normal stop path (kills tracked PIDs, group-kills
   *      anything matching the bare-service pattern from
   *      bareServicePattern in bare-service.ts).
   *   2. Then a wider sweep — pkill -9 -f for every keyword the daemon
   *      knows for this session type. For x2d this means BambuStudio,
   *      run_gui.sh, bambu-studio. Catches orphans the regular stop
   *      path missed because the parent PID was already gone.
   *   3. Reset state to stopped + drop any adopted PID record.
   *
   * Returns the count of pkill matches per pattern (best-effort —
   * pkill doesn't always emit a count).
   */
  async cmdForceCleanup(name: string): Promise<IpcResponse> {
    const resolved = this.ctx.resolveName(name);
    if (!resolved) return { ok: false, error: `Unknown session: ${name}` };

    // Step 1: normal stop (covers tracked PIDs + adoptedPids).
    await this.ctx.stopSessionByName(resolved);

    // Step 2: wide sweep. Derive the pattern set from session config.
    const cfg = this.ctx.config.sessions.find((s) => s.name === resolved);
    // Patterns are opt-in per session via `cleanup_patterns`.
    //
    // These used to be guessed from the session's command string, with
    // hardcoded entries including `chromium.*--type=` and `xfce4-session`.
    // `pkill -9 -f` matches against EVERY process on the machine, so cleaning
    // up a playwright session SIGKILLed every Chromium renderer the user had
    // open, and an xfce session killed their entire desktop. Those guesses
    // were also specific to one developer's setup and shipped to everyone.
    const patterns: string[] = cfg?.cleanup_patterns ?? [];

    // Never let a pattern match the daemon itself or anything it descends
    // from — a self-match here is unrecoverable.
    const selfPids = new Set<number>();
    selfPids.add(process.pid);
    if (typeof process.ppid === "number") selfPids.add(process.ppid);

    const sweep: Array<{ pattern: string; killed: number; skipped?: number }> = [];
    for (const p of patterns) {
      try {
        const before = spawnSync("pgrep", ["-f", p], { encoding: "utf-8", timeout: 3000 });
        const pids = before.status === 0
          ? (before.stdout ?? "")
              .trim()
              .split("\n")
              .map((line) => Number(line.trim()))
              .filter((n) => Number.isInteger(n) && n > 0)
          : [];
        const targets = pids.filter((pid) => !selfPids.has(pid));
        const skipped = pids.length - targets.length;
        // Signal each surviving PID individually rather than `pkill -9 -f`,
        // so the self-protection filter above actually applies.
        let killed = 0;
        for (const pid of targets) {
          try {
            process.kill(pid, "SIGKILL");
            killed++;
          } catch {
            // Already gone, or not ours to signal.
          }
        }
        sweep.push({ pattern: p, killed, ...(skipped > 0 ? { skipped } : {}) });
      } catch {
        sweep.push({ pattern: p, killed: 0 });
      }
    }

    // Step 3: ensure state is stopped + clear adoption.
    this.ctx.state.forceStatus(resolved, "stopped");

    this.ctx.log.info(
      `Force-cleanup '${resolved}' — patterns swept: ${JSON.stringify(sweep)}`,
      { session: resolved },
    );
    return {
      ok: true,
      data: {
        session: resolved,
        sweep,
        total_killed: sweep.reduce((n, s) => n + s.killed, 0),
      },
    };
  }

  /** Health command — run health sweep now */
  cmdHealth(): IpcResponse {
    const results = runHealthSweep(
      this.ctx.config,
      this.ctx.state,
      this.ctx.log,
      this.ctx.adoptedPids,
    );
    return { ok: true, data: results };
  }

  /** Memory command — return system memory + per-session RSS + pressure */
  cmdMemory(): IpcResponse {
    const sysMem = this.ctx.systemMemory.getSystemMemory();
    const sessions: Array<{ name: string; rss_mb: number | null; activity: string | null }> = [];

    for (const session of this.ctx.config.sessions) {
      const s = this.ctx.state.getSession(session.name);
      sessions.push({
        name: session.name,
        rss_mb: s?.rss_mb ?? null,
        activity: s?.activity ?? null,
      });
    }

    return { ok: true, data: { system: sysMem, sessions } };
  }

  // -- Session interaction -----------------------------------------------------

  /** Go command — send "go" to a Claude session */
  async cmdGo(name: string): Promise<IpcResponse> {
    const resolved = this.ctx.resolveName(name);
    if (!resolved) return { ok: false, error: `Unknown session: ${name}` };
    const result = await sendGoToSession(resolved, this.ctx.log);
    const ok = result === "ready";
    return {
      ok,
      data: ok
        ? `Sent 'go' to '${resolved}'`
        : `Failed to send 'go' to '${resolved}' (${result})`,
    };
  }

  /** Send command — send arbitrary text to a session */
  cmdSend(name: string, text: string): IpcResponse {
    const resolved = this.ctx.resolveName(name);
    if (!resolved) return { ok: false, error: `Unknown session: ${name}` };
    const sent = sendKeys(resolved, text, true);
    return {
      ok: sent,
      data: sent ? `Sent to '${resolved}'` : `Failed to send to '${resolved}'`,
    };
  }

  /** Tabs command — create Termux UI tabs for sessions */
  cmdTabs(names?: string[]): IpcResponse {
    const targetSessions = names?.length
      ? names.map((n) => this.ctx.resolveName(n)).filter((n): n is string => n !== null)
      : this.ctx.config.sessions
          .filter((s) => !s.headless && s.enabled)
          .map((s) => s.name);

    let restored = 0;
    let skipped = 0;

    for (let i = 0; i < targetSessions.length; i++) {
      const name = targetSessions[i];
      if (!sessionExists(name)) {
        skipped++;
        continue;
      }

      if (createTermuxTab(name, this.ctx.log)) {
        restored++;
      } else {
        skipped++;
      }

      // Stagger tab creation to avoid Termux UI race conditions.
      // TermuxService processes intents async — give each tab 1.5s to initialize.
      if (i < targetSessions.length - 1) {
        spawnSync("sleep", ["1.5"], { timeout: 3000 });
      }
    }

    return { ok: true, data: { restored, skipped, total: targetSessions.length } };
  }

  // -- Dynamic session management (open/close/register/clone/create) -----------

  /**
   * Open command — start a Claude session for `path`.
   *
   * Default behaviour is **reuse-existing**: if any config session is already
   * registered at `path`, this method starts the most appropriate existing
   * entry instead of registering a new suffixed copy. The dashboard's
   * Recent/Inactive "Open" button calls this with no `name`, so the user
   * never accidentally accumulates `foo`, `foo-2`, `foo-3` for the same
   * project.
   *
   * Multi-instance creation is opt-in via `forceNew = true` (CLI `--new`,
   * REST `?new=1`). Explicitly providing a unique `name` also implies
   * "create new".
   *
   * Fuzzy-matches path input against config sessions and recent history if
   * the literal path doesn't exist on disk.
   */
  async cmdOpen(
    path: string,
    name?: string,
    autoGo = false,
    priority = 50,
    forceNew = false,
    // Which agent to run. Defaults to Claude Code; `operad open <path>
    // --runtime agy` (or the REST `?runtime=`) opens the session as that
    // tool instead, and the choice is persisted in the registry so a
    // restart or the next boot brings back the same tool.
    runtime: SessionType = "claude",
  ): Promise<IpcResponse> {
    let resolvedPath: string;

    if (existsSync(path)) {
      resolvedPath = resolve(path);
    } else {
      // Not a valid path — fuzzy match against session names and recent projects
      const matched = resolveOpenTargetFn(
        this.ctx.config,
        this.ctx.registry,
        path,
      );
      if (!matched) {
        return {
          ok: false,
          error: `No project matching '${path}' found in config or recent history`,
        };
      }
      resolvedPath = matched;
    }

    // Opening a project is an explicit request for it — it cancels any
    // earlier exit, so auto-boot picks it up again from here on.
    this.ctx.state.clearManualClose(resolvedPath);

    const baseName = name ?? deriveName(path);
    if (!isValidName(baseName)) {
      return {
        ok: false,
        error: `Invalid session name '${baseName}' — must match [a-z0-9-]+`,
      };
    }

    // Find any existing sessions of this runtime registered for this path.
    // Only the same runtime counts: ~/git/x2d also has a bare `x2d` service
    // (the X server + Bambu Studio), and opening a Claude session there
    // started that service instead.
    const existingByPath = this.ctx.config.sessions.filter(
      (s) => s.path && resolve(s.path) === resolvedPath && s.type === runtime,
    );

    // Reuse path: caller didn't ask for a new instance and didn't supply an
    // explicit name → start (or no-op) the existing session for this path.
    // This is the dashboard "Open" button behaviour.
    if (existingByPath.length > 0 && !forceNew && !name) {
      // Prefer a session that's already running so we don't disturb live state.
      const runningExisting = existingByPath.find((s) => {
        const st = this.ctx.state.getSession(s.name);
        return !!st && (st.status === "running" || st.status === "starting" || st.status === "degraded");
      });
      // Otherwise prefer the canonical (un-suffixed) name if present.
      const canonical = existingByPath.find((s) => s.name === baseName);
      // Otherwise fall back to whichever entry the registry recorded most recently.
      const fallback = (() => {
        const entries = existingByPath
          .map((s) => ({ s, reg: this.ctx.registry.find(s.name) }))
          .sort((a, b) => {
            const at = a.reg?.last_active ? new Date(a.reg.last_active).getTime() : 0;
            const bt = b.reg?.last_active ? new Date(b.reg.last_active).getTime() : 0;
            return bt - at;
          });
        return entries[0]?.s ?? existingByPath[0];
      })();
      const target = (runningExisting ?? canonical ?? fallback).name;

      const targetState = this.ctx.state.getSession(target);
      if (
        targetState &&
        (targetState.status === "running" ||
          targetState.status === "degraded" ||
          targetState.status === "starting")
      ) {
        this.ctx.log.info(
          `Open '${resolvedPath}' → reusing already-running session '${target}'`,
          { session: target },
        );
        return {
          ok: true,
          data: `Reusing existing session '${target}' (${resolvedPath}) — already running`,
        };
      }

      // Re-enable disabled sessions before starting (mirrors cmdStart's behaviour).
      const cfg = this.ctx.config.sessions.find((s) => s.name === target);
      if (cfg && !cfg.enabled) {
        cfg.enabled = true;
        this.ctx.log.info(`Re-enabled session '${target}' for on-demand open`, { session: target });
      }
      this.ctx.state.clearUserStop(target);
      const started = await this.ctx.startSession(target);
      this.ctx.log.info(
        `Open '${resolvedPath}' → starting existing session '${target}' (${started ? "ok" : "failed"})`,
        { session: target },
      );
      return {
        ok: started,
        data: started
          ? `Started existing session '${target}' (${resolvedPath})`
          : `Failed to start existing session '${target}'`,
      };
    }

    let sessionName: string;
    if (existingByPath.length === 0) {
      // First instance — check for name conflict only
      const nameConflict = this.ctx.config.sessions.find((s) => s.name === baseName);
      const samePath = !!nameConflict?.path && resolve(nameConflict.path) === resolvedPath;
      if (nameConflict && !samePath) {
        return {
          ok: false,
          error: `Name '${baseName}' conflicts with an existing session at a different path`,
        };
      }
      if (nameConflict) {
        // Same project, different runtime (e.g. the `x2d` service): name
        // this one after its runtime instead, `x2d-claude`.
        const base = `${baseName}-${runtime}`;
        const taken = this.ctx.config.sessions.map((s) => s.name);
        sessionName = taken.includes(base) ? nextSuffix(base, taken) : base;
      } else {
        sessionName = baseName;
      }
    } else if (name && !this.ctx.config.sessions.some((s) => s.name === name)) {
      // Caller supplied an explicit name that isn't taken — honour it as-is.
      sessionName = name;
    } else {
      // Explicit multi-instance create — find next available suffix.
      const pattern = new RegExp(
        `^${baseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:-\\d+)?$`,
      );
      const existingNames = this.ctx.config.sessions
        .filter((s) => pattern.test(s.name))
        .map((s) => s.name);
      sessionName = nextSuffix(baseName, existingNames);
    }

    // Add to registry. The runtime goes in with it: the registry is the only
    // durable record of a dynamically opened session, and an entry without a
    // type is restored as Claude Code whatever it was.
    const entry = this.ctx.registry.add({
      name: sessionName,
      path: resolvedPath,
      priority,
      auto_go: autoGo,
      type: runtime,
    });
    if (!entry) {
      return { ok: false, error: `Failed to register session '${sessionName}'` };
    }

    // Create SessionConfig and merge into live config
    const sessionConfig: SessionConfig = {
      name: sessionName,
      type: runtime,
      path: entry.path,
      command: undefined,
      auto_go: autoGo,
      priority,
      depends_on: [],
      headless: false,
      env: {},
      health: undefined,
      max_restarts: 3,
      restart_backoff_s: 5,
      enabled: true,
      bare: false,
    };
    this.ctx.config.sessions.push(sessionConfig);
    this.ctx.state.initFromConfig(this.ctx.config.sessions);

    // Start the session
    const started = await this.ctx.startSession(sessionName);
    this.ctx.log.info(`Opened session '${sessionName}' at ${entry.path}`, {
      session: sessionName,
    });

    return {
      ok: true,
      data: `Opened '${sessionName}' (${entry.path})${started ? " — started" : " — registered but not started"}`,
    };
  }

  /**
   * Dedupe command — collapse duplicate registry/config entries that share a path.
   *
   * Older versions of cmdOpen unconditionally suffixed when a path already had
   * a registered session, so clicking "Open" in the dashboard repeatedly grew
   * `foo`, `foo-2`, `foo-3` … all bound to the same project (and sometimes the
   * same Claude session_id). This command cleans up that accumulation:
   *
   * For each path with multiple registry entries we keep one "winner":
   *   1. The unique entry whose tmux session is live (if any), else
   *   2. The entry whose state is currently running, else
   *   3. The canonical (un-suffixed) name, else
   *   4. The most-recently-active registry entry.
   *
   * All other entries for the same path are removed from the registry, the
   * live session config list, and persistent state — but only when the entry
   * has no live tmux session (we never tear down a running session as part of
   * dedupe; if two entries both still have live tmux, neither is dropped and
   * we report the conflict).
   *
   * `dryRun = true` returns the plan without mutating anything.
   */
  async cmdDedupe(dryRun = false): Promise<IpcResponse> {
    type Plan = {
      path: string;
      kept: string;
      removed: string[];
      kept_reason: string;
      conflicts: string[];
    };

    // Group config sessions by canonical path.
    const byPath = new Map<string, SessionConfig[]>();
    for (const s of this.ctx.config.sessions) {
      if (!s.path) continue;
      const key = resolve(s.path);
      const arr = byPath.get(key) ?? [];
      arr.push(s);
      byPath.set(key, arr);
    }

    const plans: Plan[] = [];

    for (const [pathKey, entries] of byPath) {
      if (entries.length < 2) continue; // unique — nothing to dedupe

      // Classify each candidate.
      const annotated = entries.map((s) => {
        const st = this.ctx.state.getSession(s.name);
        const tmuxAlive = sessionExists(s.name);
        const stateRunning =
          !!st && (st.status === "running" || st.status === "starting" || st.status === "degraded");
        const reg = this.ctx.registry.find(s.name);
        const lastActive = reg?.last_active ? new Date(reg.last_active).getTime() : 0;
        return { s, st, tmuxAlive, stateRunning, lastActive };
      });

      const liveTmux = annotated.filter((a) => a.tmuxAlive);

      // Pick winner.
      let winner: typeof annotated[number];
      let reason: string;
      const conflicts: string[] = [];

      if (liveTmux.length === 1) {
        winner = liveTmux[0];
        reason = "only entry with live tmux";
      } else if (liveTmux.length > 1) {
        // Multiple live tmux sessions for the same path — these are real
        // separate instances the user spawned with --new. Don't tear any down,
        // just report.
        winner = liveTmux.sort((a, b) => b.lastActive - a.lastActive)[0];
        reason = "multiple live tmux instances — keeping all running, only dropping dead duplicates";
        for (const c of liveTmux) {
          if (c !== winner) conflicts.push(c.s.name);
        }
      } else {
        // No live tmux — pick by running-state, then canonical name, then recency.
        const baseName = deriveName(pathKey);
        winner =
          annotated.find((a) => a.stateRunning) ??
          annotated.find((a) => a.s.name === baseName) ??
          annotated.sort((a, b) => b.lastActive - a.lastActive)[0];
        reason = annotated.some((a) => a.stateRunning)
          ? "state marked running"
          : annotated.some((a) => a.s.name === baseName)
            ? "canonical (un-suffixed) name"
            : "most recently active";
      }

      // Drop everything else that has no live tmux.
      const droppable = annotated.filter(
        (a) => a !== winner && !a.tmuxAlive && !conflicts.includes(a.s.name),
      );
      if (droppable.length === 0 && conflicts.length === 0) continue;

      plans.push({
        path: pathKey,
        kept: winner.s.name,
        kept_reason: reason,
        removed: droppable.map((d) => d.s.name),
        conflicts,
      });
    }

    if (!dryRun) {
      for (const plan of plans) {
        for (const dropName of plan.removed) {
          // Stop in case a stale state lingers (no-op if not running).
          await this.ctx.stopSessionByName(dropName);
          this.ctx.registry.remove(dropName);
          this.ctx.config.sessions = this.ctx.config.sessions.filter(
            (s) => s.name !== dropName,
          );
          this.ctx.state.removeSession(dropName);
          this.ctx.log.info(`Dedupe: removed '${dropName}' (kept '${plan.kept}' for ${plan.path})`, {
            session: dropName,
          });
        }
      }
      this.ctx.registry.flush();
    }

    const summary = {
      dry_run: dryRun,
      groups_with_duplicates: plans.length,
      removed_total: plans.reduce((n, p) => n + p.removed.length, 0),
      conflict_total: plans.reduce((n, p) => n + p.conflicts.length, 0),
      plans,
    };
    return { ok: true, data: summary };
  }

  /** Close command — stop and unregister a dynamic session */
  async cmdClose(name: string): Promise<IpcResponse> {
    const resolved = this.ctx.resolveName(name);
    if (!resolved) return { ok: false, error: `Unknown session: ${name}` };

    // Capture the path BEFORE the config entry is dropped — afterwards there
    // is nothing left to resolve it from.
    const closedPath = this.ctx.resolveSessionPath(resolved);

    // Stop the session if it's running
    await this.ctx.stopSessionByName(resolved);

    // Remove from registry if dynamically opened
    const regEntry = this.ctx.registry.find(resolved);
    if (regEntry) {
      this.ctx.registry.remove(resolved);
    }

    // Remove from live session list (config sessions reappear on next boot)
    this.ctx.config.sessions = this.ctx.config.sessions.filter(
      (s) => s.name !== resolved,
    );

    // Remove session state so it vanishes from dashboard immediately
    this.ctx.state.removeSession(resolved);

    // Record the close so boot recency stops resurrecting the project, and
    // persist the un-pin rather than deleting it.
    //
    // Clearing the override here is what made `close` self-defeating: the
    // registry entry went, but the next boot re-derived the very same session
    // from Claude's history (the project is recent BECAUSE you were just in
    // it), re-registered it, and started it — with the one piece of state
    // that could have said "no" having just been deleted.
    this.ctx.state.setAutostartOverride(resolved, false);
    this.ctx.state.clearUserStop(resolved);
    if (closedPath) this.ctx.state.recordManualClose(resolve(closedPath));

    this.ctx.log.info(
      `Closed session '${resolved}'${closedPath ? ` (${closedPath} excluded from auto-boot)` : ""}`,
      { session: resolved },
    );
    return { ok: true, data: `Closed '${resolved}'` };
  }

  /**
   * Set (or clear) a session's ⭐ autostart pin. Pinning forces the
   * session to auto-boot on the next daemon start and immediately flips
   * its live `enabled` flag; un-pinning keeps it from auto-booting. The
   * choice is persisted in state.json so it survives restarts.
   *
   * For a tracked session that has no config entry yet (an ad-hoc /
   * discovered session the user wants to start auto-booting), we
   * materialise a minimal claude config from its resolved path — mirroring
   * cmdOpen's registration — so the pin has something to act on.
   */
  async cmdSetAutostart(name: string, enabled: boolean): Promise<IpcResponse> {
    const resolved = this.ctx.resolveName(name) ?? name;
    let cfg = this.ctx.config.sessions.find((s) => s.name === resolved);

    if (!cfg) {
      // No config entry — only meaningful to pin (enabled=true). For
      // un-pin there's nothing to disable, so just record the override.
      if (enabled) {
        const path = this.ctx.resolveSessionPath(resolved);
        if (!path) {
          return {
            ok: false,
            error: `Cannot pin '${name}' for autostart — no project path is known for it`,
          };
        }
        cfg = {
          name: resolved, type: "claude", path, command: undefined,
          auto_go: false, priority: 50, depends_on: [], headless: false,
          env: {}, health: undefined, max_restarts: 3, restart_backoff_s: 5,
          enabled: true, bare: false,
        };
        this.ctx.config.sessions.push(cfg);
        this.ctx.state.initFromConfig(this.ctx.config.sessions);
        this.ctx.registry.add({ name: resolved, path, priority: 50, auto_go: false });
      }
    } else {
      cfg.enabled = enabled;
    }

    this.ctx.state.setAutostartOverride(resolved, enabled);
    // Pinning is the strongest "yes" there is — it must clear a recorded
    // exit, or the pin would be honoured while boot discovery still skipped
    // the project. Un-pinning records one, so the ⭐ toggle and an exit mean
    // the same thing.
    // Only agent sessions take part in boot recency, which is what a manual
    // close steers. A service (the bare `x2d`) shares its directory with a
    // Claude session there, so un-pinning the service recorded a close for
    // ~/git/x2d and boot then skipped the Claude session too.
    const pinPath = cfg?.path ?? this.ctx.resolveSessionPath(resolved);
    const isAgent = cfg ? getRuntime(cfg.type) !== null : true;
    if (pinPath && isAgent) {
      if (enabled) this.ctx.state.clearManualClose(resolve(pinPath));
      else this.ctx.state.recordManualClose(resolve(pinPath));
    }
    this.ctx.log.info(
      `${enabled ? "Pinned" : "Unpinned"} session '${resolved}' for autostart`,
      { session: resolved },
    );
    return { ok: true, data: { name: resolved, autostart: enabled } };
  }

  /** Recent command — parse history.jsonl for recently active projects */
  cmdRecent(count = 20): IpcResponse {
    const home = homedir();
    const historyPath = join(home, ".claude", "history.jsonl");
    const rawProjects = parseRecentProjects(historyPath, 1000);

    // Enrich with running/registered/config status
    const configNames = new Set(this.ctx.config.sessions.map((s) => s.name));
    const runningNames = new Set<string>();
    for (const s of Object.values(this.ctx.state.getState().sessions)) {
      if (s.status === "running" || s.status === "degraded" || s.status === "starting") {
        runningNames.add(s.name);
      }
    }

    const results: RecentProject[] = rawProjects.slice(0, count).map((p) => {
      // Try to match by derived name or by path
      const matchedConfig = this.ctx.config.sessions.find((s) => s.path === p.path);
      const matchedName = matchedConfig?.name ?? p.name;

      let status: RecentProject["status"] = "untracked";
      if (runningNames.has(matchedName)) {
        status = "running";
      } else if (
        this.ctx.registry.find(matchedName) ||
        this.ctx.registry.findByPath(p.path)
      ) {
        status = "registered";
      } else if (configNames.has(matchedName) || matchedConfig) {
        status = "config";
      }

      return {
        name: matchedName,
        path: p.path,
        last_active: p.last_active,
        session_id: p.session_id,
        status,
      };
    });

    // Merge registry-only entries that don't appear in history.jsonl
    const existingPaths = new Set(results.map((r) => r.path));
    for (const entry of this.ctx.registry.entries()) {
      if (existingPaths.has(entry.path)) continue;
      const status: RecentProject["status"] = runningNames.has(entry.name)
        ? "running"
        : "registered";
      results.push({
        name: entry.name,
        path: entry.path,
        last_active: entry.last_active,
        session_id: entry.session_id ?? "",
        status,
      });
    }

    // Re-sort combined list by last_active descending
    results.sort(
      (a, b) => new Date(b.last_active).getTime() - new Date(a.last_active).getTime(),
    );

    return { ok: true, data: results.slice(0, count) };
  }

  /** Register projects by scanning a directory (default ~/git) */
  cmdRegister(scanPath?: string): IpcResponse {
    const home = homedir();
    const dirPath = resolve(scanPath ?? join(home, "git"));

    if (!existsSync(dirPath)) {
      return { ok: false, error: `Directory not found: ${dirPath}` };
    }

    // Read all entries, filter to directories, sort by mtime descending
    let entries: Array<{ name: string; path: string; mtime: number }>;
    try {
      const names = readdirSync(dirPath);
      entries = names
        .filter((n) => !n.startsWith(".")) // skip hidden dirs
        .map((n) => {
          const full = join(dirPath, n);
          try {
            const st = statSync(full);
            if (!st.isDirectory()) return null;
            return { name: n, path: full, mtime: st.mtimeMs };
          } catch {
            /* stat failed — skip entry */
            return null;
          }
        })
        .filter((e): e is NonNullable<typeof e> => e !== null);
      entries.sort((a, b) => b.mtime - a.mtime);
    } catch (err) {
      return { ok: false, error: `Failed to scan ${dirPath}: ${err}` };
    }

    // Collect existing names for suffix dedup
    const existingNames = [
      ...this.ctx.config.sessions.map((s) => s.name),
      ...this.ctx.registry.entries().map((e) => e.name),
    ];

    const registered: string[] = [];
    let skipped = 0;
    for (const entry of entries) {
      // Skip if already in config or registry by path
      if (this.ctx.config.sessions.find((s) => s.path === entry.path)) {
        skipped++;
        continue;
      }
      if (this.ctx.registry.findByPath(entry.path)) {
        skipped++;
        continue;
      }

      let entryName = deriveName(entry.path);
      if (existingNames.includes(entryName)) {
        entryName = nextSuffix(entryName, existingNames);
      }

      const added = this.ctx.registry.add({
        name: entryName,
        path: entry.path,
        priority: 50,
        auto_go: false,
      });
      if (added) {
        registered.push(entryName);
        existingNames.push(entryName);
      } else {
        skipped++;
      }
    }

    this.ctx.log.info(
      `Register: ${registered.length} added, ${skipped} skipped from ${dirPath}`,
    );
    return { ok: true, data: { registered, skipped, total: entries.length } };
  }

  /** Clone a git repo and register it */
  cmdClone(url: string, nameOverride?: string): IpcResponse {
    const home = homedir();
    const gitDir = join(home, "git");

    // Derive target dir name from URL: strip trailing .git, take basename
    const urlBasename =
      url.replace(/\.git$/, "").split("/").pop() ?? "unnamed";
    const dirName = nameOverride ?? urlBasename.toLowerCase().replace(/[^a-z0-9-]/g, "-");
    const targetDir = join(gitDir, dirName);

    if (existsSync(targetDir)) {
      // Dir exists — just register it if not already registered
      if (this.ctx.registry.findByPath(targetDir)) {
        return {
          ok: true,
          data: { name: dirName, path: targetDir, message: "Already registered" },
        };
      }
      const existingNames = [
        ...this.ctx.config.sessions.map((s) => s.name),
        ...this.ctx.registry.entries().map((e) => e.name),
      ];
      let regName = deriveName(targetDir);
      if (existingNames.includes(regName)) regName = nextSuffix(regName, existingNames);
      this.ctx.registry.add({ name: regName, path: targetDir, priority: 50, auto_go: false });
      return {
        ok: true,
        data: { name: regName, path: targetDir, message: "Existing dir registered" },
      };
    }

    // Clone the repo
    if (!existsSync(gitDir)) mkdirSync(gitDir, { recursive: true });
    const result = spawnSync("git", ["clone", url, targetDir], {
      timeout: 120_000,
      stdio: "pipe",
      env: process.env,
    });

    if (result.status !== 0) {
      const stderr = result.stderr?.toString().trim() ?? "Unknown error";
      return { ok: false, error: `git clone failed: ${stderr}` };
    }

    // Register the cloned dir
    const existingNames = [
      ...this.ctx.config.sessions.map((s) => s.name),
      ...this.ctx.registry.entries().map((e) => e.name),
    ];
    let regName = deriveName(targetDir);
    if (existingNames.includes(regName)) regName = nextSuffix(regName, existingNames);
    this.ctx.registry.add({ name: regName, path: targetDir, priority: 50, auto_go: false });

    this.ctx.log.info(`Cloned ${url} → ${targetDir} as '${regName}'`);
    return { ok: true, data: { name: regName, path: targetDir } };
  }

  /** Create a new project directory, git init, and register it */
  cmdCreate(name: string): IpcResponse {
    if (!isValidName(name)) {
      return {
        ok: false,
        error: `Invalid name '${name}' — must match [a-z0-9-]+`,
      };
    }

    const home = homedir();
    const targetDir = join(home, "git", name);

    if (existsSync(targetDir)) {
      return { ok: false, error: `Directory already exists: ${targetDir}` };
    }

    mkdirSync(targetDir, { recursive: true });
    spawnSync("git", ["init"], { cwd: targetDir, timeout: 10_000, stdio: "pipe" });

    // Register the new dir
    const existingNames = [
      ...this.ctx.config.sessions.map((s) => s.name),
      ...this.ctx.registry.entries().map((e) => e.name),
    ];
    let regName = name;
    if (existingNames.includes(regName)) regName = nextSuffix(regName, existingNames);
    this.ctx.registry.add({ name: regName, path: targetDir, priority: 50, auto_go: false });

    this.ctx.log.info(`Created project '${regName}' at ${targetDir}`);
    return { ok: true, data: { name: regName, path: targetDir } };
  }

  // -- Session suspension (SIGSTOP/SIGCONT) ------------------------------------

  /** Suspend a single session by name — freezes all processes via SIGSTOP */
  cmdSuspend(name: string): IpcResponse {
    const resolved = this.ctx.resolveName(name);
    if (!resolved) return { ok: false, error: `Unknown session: ${name}` };
    const s = this.ctx.state.getSession(resolved);
    if (!s) return { ok: false, error: `No state for session: ${resolved}` };
    if (s.suspended) return { ok: true, data: `'${resolved}' already suspended` };
    if (s.status !== "running" && s.status !== "degraded") {
      return {
        ok: false,
        error: `Cannot suspend '${resolved}' — status is ${s.status}`,
      };
    }
    const ok = suspendSession(resolved, this.ctx.log);
    if (ok) {
      this.ctx.state.setSuspended(resolved, true);
      this.ctx.updateStatusNotification();
      this.ctx.pushSseState();
    }
    return {
      ok,
      data: ok ? `Suspended '${resolved}'` : `Failed to suspend '${resolved}'`,
    };
  }

  /** Resume a single suspended session — unfreezes processes via SIGCONT */
  cmdResume(name: string): IpcResponse {
    const resolved = this.ctx.resolveName(name);
    if (!resolved) return { ok: false, error: `Unknown session: ${name}` };
    const s = this.ctx.state.getSession(resolved);
    if (!s) return { ok: false, error: `No state for session: ${resolved}` };
    if (!s.suspended) return { ok: true, data: `'${resolved}' not suspended` };
    const ok = resumeSession(resolved, this.ctx.log);
    if (ok) {
      this.ctx.state.setSuspended(resolved, false);
      this.ctx.updateStatusNotification();
      this.ctx.pushSseState();
    }
    return {
      ok,
      data: ok ? `Resumed '${resolved}'` : `Failed to resume '${resolved}'`,
    };
  }

  /**
   * Make an unresponsive session take keys again. Unlike cmdResume this acts
   * on what the panes and processes actually are, not on the suspended flag:
   * it continues stopped processes, leaves copy/view mode and re-enables pane
   * input (see unfreezeSession), then clears the suspended flags.
   */
  cmdUnfreeze(name: string): IpcResponse {
    const resolved = this.ctx.resolveName(name);
    if (!resolved) return { ok: false, error: `Unknown session: ${name}` };
    const report = unfreezeSession(resolved, this.ctx.log);
    if (report.panes === 0) return { ok: false, error: describeUnfreeze(resolved, report) };
    const s = this.ctx.state.getSession(resolved);
    if (s?.suspended || s?.auto_suspended) this.ctx.state.setSuspended(resolved, false);
    this.ctx.updateStatusNotification();
    this.ctx.pushSseState();
    return { ok: true, data: describeUnfreeze(resolved, report) };
  }

  /** Suspend all sessions except the named one — "make room" for a heavy build */
  cmdSuspendOthers(name: string): IpcResponse {
    const resolved = this.ctx.resolveName(name);
    if (!resolved) return { ok: false, error: `Unknown session: ${name}` };
    const sessions = this.ctx.state.getState().sessions;
    let suspended = 0;
    for (const [sName, s] of Object.entries(sessions)) {
      if (sName === resolved) continue;
      if (s.suspended) continue;
      if (s.status !== "running" && s.status !== "degraded") continue;
      if (suspendSession(sName, this.ctx.log)) {
        this.ctx.state.setSuspended(sName, true);
        suspended++;
      }
    }
    this.ctx.updateStatusNotification();
    this.ctx.pushSseState();
    return {
      ok: true,
      data: `Suspended ${suspended} sessions (except '${resolved}')`,
    };
  }

  /** Suspend all running sessions */
  cmdSuspendAll(): IpcResponse {
    const sessions = this.ctx.state.getState().sessions;
    let suspended = 0;
    for (const [sName, s] of Object.entries(sessions)) {
      if (s.suspended) continue;
      if (s.status !== "running" && s.status !== "degraded") continue;
      if (suspendSession(sName, this.ctx.log)) {
        this.ctx.state.setSuspended(sName, true);
        suspended++;
      }
    }
    this.ctx.updateStatusNotification();
    this.ctx.pushSseState();
    return { ok: true, data: `Suspended ${suspended} sessions` };
  }

  /** Resume all suspended sessions */
  cmdResumeAll(): IpcResponse {
    const sessions = this.ctx.state.getState().sessions;
    let resumed = 0;
    for (const [sName, s] of Object.entries(sessions)) {
      if (!s.suspended) continue;
      if (resumeSession(sName, this.ctx.log)) {
        this.ctx.state.setSuspended(sName, false);
        resumed++;
      }
    }
    this.ctx.updateStatusNotification();
    this.ctx.pushSseState();
    return { ok: true, data: `Resumed ${resumed} sessions` };
  }
}
