/**
 * config.ts — TOML config loader with validation and env var expansion
 *
 * Loads operad.toml (or tmx.toml fallback), expands $ENV_VAR references, validates schema,
 * and returns a fully typed TmxConfig.
 */

import { existsSync, readFileSync } from "node:fs";
import type {
  TmxConfig,
  OrchestratorConfig,
  AdbConfig,
  AdbExpectedDevice,
  BatteryConfig,
  BootConfig,
  TelemetrySinkConfig,
  SessionConfig,
  HealthCheckConfig,
  HealthDefaults,
  SessionType,
  WakeLockPolicy,
  HealthCheckType,
  ProtectedCheckpoints,
  SkillsConfig,
} from "./types.js";
import { parseTomlAgents, type AgentConfig } from "./agents.js";
import { getRuntime } from "./runtimes/index.js";
import { detectPlatform } from "./platform/platform.js";
import { parseTomlMinimal } from "./toml.js";
import { ADB_DEVICE_ICONS } from "./adb-devices.js";

/** Default config search paths from platform (operad primary, tmx/drey fallback for compat) */
const CONFIG_PATHS = detectPlatform().configPaths();

/** Expand $VAR and ${VAR} references in a string */
function expandEnvVars(input: string): string {
  return input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (_match, braced, unbraced) => {
      const varName = braced ?? unbraced;
      return process.env[varName] ?? "";
    }
  );
}

/** Recursively expand env vars in all string values of an object */
function expandDeep(obj: unknown): unknown {
  if (typeof obj === "string") return expandEnvVars(obj);
  if (Array.isArray(obj)) return obj.map(expandDeep);
  if (obj !== null && typeof obj === "object") {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      result[k] = expandDeep(v);
    }
    return result;
  }
  return obj;
}

/** Parse TOML string — uses Bun's built-in TOML or our minimal parser */
function parseTOML(content: string): Record<string, unknown> {
  // Try Bun's built-in TOML support if available (untyped access avoids bun-types dep)
  const g = globalThis as Record<string, unknown>;
  if (g.Bun != null) {
    const bun = g.Bun as Record<string, unknown>;
    if (typeof bun.TOML === "object" && bun.TOML !== null) {
      const toml = bun.TOML as { parse: (s: string) => Record<string, unknown> };
      return toml.parse(content);
    }
  }
  // Fallback: use our minimal TOML parser (works in Node.js and Bun)
  return parseTomlMinimal(content);
}

// -- Validation ---------------------------------------------------------------

/** Structured config validation error with actionable fix instructions */
export interface ConfigError {
  field: string;
  message: string;
  fix: string;
}

/** Internal error class used by type coercion helpers */
class ConfigParseError extends Error {
  constructor(public path: string, message: string) {
    super(`Config error at '${path}': ${message}`);
    this.name = "ConfigParseError";
  }
}

const VALID_SESSION_TYPES: SessionType[] = ["claude", "opencode", "codex", "agy", "daemon", "service"];
const VALID_WAKE_POLICIES: WakeLockPolicy[] = ["always", "active_sessions", "boot_only", "never"];
const VALID_HEALTH_CHECKS: HealthCheckType[] = ["tmux_alive", "http", "process", "custom"];
const NAME_PATTERN = /^[a-z0-9-]+$/;

/**
 * Parse and validate raw TOML data into a fully typed TmxConfig.
 * Throws on structural errors (wrong types, invalid enum values, etc.).
 */
function parseRawConfig(raw: Record<string, unknown>): TmxConfig {
  const errors: string[] = [];

  // Orchestrator section — accepts [operad] or [orchestrator] for backwards compat
  const plat = detectPlatform();
  const orc = ((raw as any).operad ?? raw.orchestrator ?? {}) as Record<string, unknown>;
  const orchestrator: OrchestratorConfig = {
    socket: asString(orc.socket, "orchestrator.socket", plat.defaultSocketPath()),
    state_file: asString(orc.state_file, "orchestrator.state_file", plat.defaultStatePath()),
    log_dir: asString(orc.log_dir, "orchestrator.log_dir", plat.defaultLogDir()),
    health_interval_s: asNumber(orc.health_interval_s, "orchestrator.health_interval_s", 120),
    boot_timeout_s: asNumber(orc.boot_timeout_s, "orchestrator.boot_timeout_s", 300),
    process_budget: asNumber(orc.process_budget, "orchestrator.process_budget", 32),
    wake_lock_policy: asEnum(orc.wake_lock_policy, VALID_WAKE_POLICIES,
      "orchestrator.wake_lock_policy", "active_sessions") as WakeLockPolicy,
    auto_watchdog: asBool(orc.auto_watchdog, "orchestrator.auto_watchdog", true),
    dashboard_port: asNumber(orc.dashboard_port, "orchestrator.dashboard_port", 18970),
    bind: asString(orc.bind, "orchestrator.bind", "127.0.0.1"),
    allowed_origins: asStringArray(orc.allowed_origins, "orchestrator.allowed_origins", []),
    memory_warning_mb: asNumber(orc.memory_warning_mb, "orchestrator.memory_warning_mb", 2000),
    memory_critical_mb: asNumber(orc.memory_critical_mb, "orchestrator.memory_critical_mb", 1200),
    memory_emergency_mb: asNumber(orc.memory_emergency_mb, "orchestrator.memory_emergency_mb", 800),
    quota_weekly_tokens: asNumber(orc.quota_weekly_tokens, "orchestrator.quota_weekly_tokens", 0),
    quota_warning_pct: asNumber(orc.quota_warning_pct, "orchestrator.quota_warning_pct", 75),
    quota_critical_pct: asNumber(orc.quota_critical_pct, "orchestrator.quota_critical_pct", 90),
    quota_window_hours: asNumber(orc.quota_window_hours, "orchestrator.quota_window_hours", 5),
    protected_checkpoints: parseProtectedCheckpoints(orc),
  };

  // ADB section
  const adbRaw = (raw.adb ?? {}) as Record<string, unknown>;
  const adb: AdbConfig = {
    // Default to enabled only where ADB is a real capability. This defaulted
    // to true everywhere, so on Linux, WSL, macOS and Windows every boot ran
    // the connect script — empty by default, i.e. `timeout 45 ""`, which exits
    // 127 — then notified "ADB fix failed — processes may be killed" and
    // installed a permanent 300s retry interval that repeated forever. None of
    // it is meaningful off Android. An explicit `enabled = true` still works
    // anywhere, for a desktop driving a phone over ADB.
    enabled: asBool(adbRaw.enabled, "adb.enabled", plat.hasAdb),
    connect_script: asString(adbRaw.connect_script, "adb.connect_script",
      ""),
    connect_timeout_s: asNumber(adbRaw.connect_timeout_s, "adb.connect_timeout_s", 45),
    retry_interval_s: asNumber(adbRaw.retry_interval_s, "adb.retry_interval_s", 300),
    phantom_fix: asBool(adbRaw.phantom_fix, "adb.phantom_fix", true),
    boot_delay_s: asNumber(adbRaw.boot_delay_s, "adb.boot_delay_s", 15),
    // Off by default: it restarts every app on the phone. See soft-restart.ts.
    soft_restart: asBool(adbRaw.soft_restart, "adb.soft_restart", false),
    device_reconnect_s: asNumber(adbRaw.device_reconnect_s, "adb.device_reconnect_s", 120),
    scan_subnets: parseSubnets(adbRaw.scan_subnets),
    scan_interval_s: asNumber(adbRaw.scan_interval_s, "adb.scan_interval_s", 600),
    devices: parseAdbDevices(adbRaw.device),
  };

  // Battery section
  const batRaw = (raw.battery ?? {}) as Record<string, unknown>;
  const battery: BatteryConfig = {
    enabled: asBool(batRaw.enabled, "battery.enabled", true),
    low_threshold_pct: asNumber(batRaw.low_threshold_pct, "battery.low_threshold_pct", 10),
    poll_interval_s: asNumber(batRaw.poll_interval_s, "battery.poll_interval_s", 60),
  };

  // Telemetry sink section
  const tsRaw = (raw.telemetry_sink ?? {}) as Record<string, unknown>;
  const telemetry_sink: TelemetrySinkConfig = {
    enabled: asBool(tsRaw.enabled, "telemetry_sink.enabled", false),
    port: asNumber(tsRaw.port, "telemetry_sink.port", 18971),
    max_body_bytes: asNumber(tsRaw.max_body_bytes, "telemetry_sink.max_body_bytes", 4096),
    ring_buffer_size: asNumber(tsRaw.ring_buffer_size, "telemetry_sink.ring_buffer_size", 500),
    rotate_at_bytes: asNumber(tsRaw.rotate_at_bytes, "telemetry_sink.rotate_at_bytes", 10 * 1024 * 1024),
  };

  // Boot recency config
  const bootRaw = (raw.boot ?? {}) as Record<string, unknown>;
  const boot: BootConfig = {
    auto_start: asNumber(bootRaw.auto_start, "boot.auto_start", 6),
    visible: asNumber(bootRaw.visible, "boot.visible", 10),
    respect_manual_exit: asBool(
      bootRaw.respect_manual_exit, "boot.respect_manual_exit", true,
    ),
  };

  // Health defaults
  const hdRaw = (raw.health_defaults ?? {}) as Record<string, Record<string, unknown>>;
  const health_defaults: HealthDefaults = {};
  for (const type of VALID_SESSION_TYPES) {
    const hd = hdRaw[type] ?? {};
    health_defaults[type] = {
      check: asEnum(hd.check, VALID_HEALTH_CHECKS, `health_defaults.${type}.check`, "tmux_alive") as HealthCheckType,
      unhealthy_threshold: asNumber(hd.unhealthy_threshold, `health_defaults.${type}.unhealthy_threshold`, 2),
      interval_s: hd.interval_s != null ? asNumber(hd.interval_s, `health_defaults.${type}.interval_s`, 120) : undefined,
    };
  }

  // Skill marketplace section.
  // Defaults to enabled: the previous CLI-flag-only gate could not be reached
  // from `operad stream` (the flag was never forwarded to the spawned daemon),
  // so the feature was effectively unreachable. Set `enabled = false` under
  // [skills] to turn the surface off.
  const skillsRaw = (raw.skills ?? {}) as Record<string, unknown>;
  const skills: SkillsConfig = {
    enabled: asBool(skillsRaw.enabled, "skills.enabled", true),
  };

  // Sessions
  const sessionRaw = (raw.session ?? []) as Record<string, unknown>[];
  const sessions: SessionConfig[] = [];
  const seenNames = new Set<string>();

  for (let i = 0; i < sessionRaw.length; i++) {
    const s = sessionRaw[i];
    const prefix = `session[${i}]`;

    const name = asString(s.name, `${prefix}.name`, "");
    if (!name) {
      errors.push(`${prefix}: 'name' is required`);
      continue;
    }
    if (!NAME_PATTERN.test(name)) {
      errors.push(`${prefix}: name '${name}' must match [a-z0-9-]+`);
    }
    if (seenNames.has(name)) {
      errors.push(`${prefix}: duplicate session name '${name}'`);
    }
    seenNames.add(name);

    const type = asEnum(s.type, VALID_SESSION_TYPES, `${prefix}.type`, "claude") as SessionType;

    // Path required for any agent runtime (they are all project-cwd-scoped)
    // and for daemons (no implicit fallback dir). Asking the runtime registry
    // rather than listing ids keeps a newly added adapter from silently
    // skipping this check.
    const path = s.path != null ? asString(s.path, `${prefix}.path`, "") : undefined;
    const isAgentRuntime = getRuntime(type) !== null;
    if ((isAgentRuntime || type === "daemon") && !path) {
      errors.push(`${prefix}: 'path' is required for type '${type}'`);
    }

    // Command required for service/daemon types
    const command = s.command != null ? asString(s.command, `${prefix}.command`, "") : undefined;
    if ((type === "service" || type === "daemon") && !command) {
      // Daemon type can have path-only (just cd into it), but service needs a command
      if (type === "service") {
        errors.push(`${prefix}: 'command' is required for type 'service'`);
      }
    }

    // Parse health override if present
    let health: HealthCheckConfig | undefined;
    const hRaw = s.health as Record<string, unknown> | undefined;
    if (hRaw) {
      health = {
        check: asEnum(hRaw.check, VALID_HEALTH_CHECKS, `${prefix}.health.check`, "tmux_alive") as HealthCheckType,
        unhealthy_threshold: asNumber(hRaw.unhealthy_threshold, `${prefix}.health.unhealthy_threshold`, 2),
        interval_s: hRaw.interval_s != null ? asNumber(hRaw.interval_s, `${prefix}.health.interval_s`, 120) : undefined,
        url: hRaw.url != null ? asString(hRaw.url, `${prefix}.health.url`, "") : undefined,
        process_pattern: hRaw.process_pattern != null ? asString(hRaw.process_pattern, `${prefix}.health.process_pattern`, "") : undefined,
        command: hRaw.command != null ? asString(hRaw.command, `${prefix}.health.command`, "") : undefined,
      };
    }

    // Parse env if present
    const env = (s.env ?? {}) as Record<string, string>;

    sessions.push({
      name,
      type,
      path,
      command,
      auto_go: asBool(s.auto_go, `${prefix}.auto_go`, false),
      priority: asNumber(s.priority, `${prefix}.priority`, 10),
      depends_on: asStringArray(s.depends_on, `${prefix}.depends_on`, []),
      headless: asBool(s.headless, `${prefix}.headless`, false),
      env,
      health,
      max_restarts: asNumber(s.max_restarts, `${prefix}.max_restarts`, 3),
      restart_backoff_s: asNumber(s.restart_backoff_s, `${prefix}.restart_backoff_s`, 5),
      enabled: asBool(s.enabled, `${prefix}.enabled`, true),
      bare: asBool(s.bare, `${prefix}.bare`, false),
      cleanup_patterns: asStringArray(s.cleanup_patterns, `${prefix}.cleanup_patterns`, []),
      // Optional Android package whose launcher activity is exposed via the
      // dashboard's "Launch app" button. Empty string omitted so consumers
      // can rely on `!!cfg.launch_package` as a presence check.
      launch_package: (() => {
        const raw = asString(s.launch_package, `${prefix}.launch_package`, "");
        return raw ? raw : undefined;
      })(),
    });
  }

  // Validate dependency references
  for (const session of sessions) {
    for (const dep of session.depends_on) {
      if (!seenNames.has(dep)) {
        errors.push(`session '${session.name}': depends_on '${dep}' does not exist`);
      }
    }
  }

  // Validate process budget
  const enabledCount = sessions.filter((s) => s.enabled).length;
  if (orchestrator.process_budget < enabledCount + 5) {
    errors.push(
      `orchestrator.process_budget (${orchestrator.process_budget}) must be >= ` +
      `enabled sessions (${enabledCount}) + 5 overhead`
    );
  }

  // Agent definitions from [[agent]] sections
  const agentRaw = (raw.agent ?? []) as Record<string, unknown>[];
  const agents: AgentConfig[] = parseTomlAgents(
    agentRaw, asString, asNumber, asBool, asEnum, asStringArray,
  );

  // Tool definitions from [[tool]] sections (user-defined shell tools)
  const toolRaw = (raw.tool ?? []) as Record<string, unknown>[];
  const tools: import("./tools.js").TomlToolConfig[] = toolRaw.map((t, i) => ({
    name: asString(t.name, `tool[${i}].name`, ""),
    description: asString(t.description, `tool[${i}].description`, ""),
    category: (t.category ? asString(t.category, `tool[${i}].category`, "analyze") : "analyze") as import("./tools.js").ToolCategory,
    command: asString(t.command, `tool[${i}].command`, ""),
    timeout_ms: t.timeout_ms != null ? asNumber(t.timeout_ms, `tool[${i}].timeout_ms`, 30000) : undefined,
    params: Array.isArray(t.params)
      ? (t.params as Record<string, unknown>[]).map((p, j) => ({
          name: asString(p.name, `tool[${i}].params[${j}].name`, ""),
          type: p.type ? asString(p.type, `tool[${i}].params[${j}].type`, "string") : undefined,
          required: p.required != null ? asBool(p.required, `tool[${i}].params[${j}].required`, false) : undefined,
          description: p.description ? asString(p.description, `tool[${i}].params[${j}].description`, "") : undefined,
        }))
      : undefined,
  })).filter((t) => t.name && t.command);

  // Workflow definitions from [[workflow]] sections (DAG of tasks).
  // Each [[workflow]] has a name + array of [[workflow.task]] entries; each
  // task carries `id`, `command`, optional `cwd`/`timeout_s`/`needs`/`on`.
  const workflowRaw = (raw.workflow ?? []) as Record<string, unknown>[];
  const workflows: import("./workflow.js").WorkflowConfig[] = [];
  for (let i = 0; i < workflowRaw.length; i++) {
    const w = workflowRaw[i];
    const prefix = `workflow[${i}]`;
    const name = asString(w.name, `${prefix}.name`, "");
    if (!name) {
      errors.push(`${prefix}: 'name' is required`);
      continue;
    }
    if (!NAME_PATTERN.test(name)) {
      errors.push(`${prefix}: name '${name}' must match [a-z0-9-]+`);
    }
    const enabled = w.enabled != null ? asBool(w.enabled, `${prefix}.enabled`, true) : true;
    const taskRaw = Array.isArray(w.task) ? (w.task as Record<string, unknown>[]) : [];
    if (taskRaw.length === 0) {
      errors.push(`${prefix}: at least one [[${prefix}.task]] is required`);
      continue;
    }
    const seenIds = new Set<string>();
    const tasks = taskRaw.map((t, j) => {
      const tp = `${prefix}.task[${j}]`;
      const id = asString(t.id, `${tp}.id`, "");
      if (!id) errors.push(`${tp}: 'id' is required`);
      if (seenIds.has(id)) errors.push(`${tp}: duplicate task id '${id}'`);
      seenIds.add(id);
      const command = asString(t.command, `${tp}.command`, "");
      if (!command) errors.push(`${tp}: 'command' is required`);
      const onRaw = t.on != null ? asString(t.on, `${tp}.on`, "success") : undefined;
      if (onRaw && !["success", "error", "always"].includes(onRaw)) {
        errors.push(`${tp}: 'on' must be one of success|error|always (got '${onRaw}')`);
      }
      return {
        id,
        command,
        cwd: t.cwd != null ? asString(t.cwd, `${tp}.cwd`, "") : undefined,
        timeout_s: t.timeout_s != null ? asNumber(t.timeout_s, `${tp}.timeout_s`, 600) : undefined,
        needs: t.needs != null ? asStringArray(t.needs, `${tp}.needs`, []) : undefined,
        on: onRaw as "success" | "error" | "always" | undefined,
      };
    });
    workflows.push({ name, enabled, tasks });
  }

  if (errors.length > 0) {
    throw new Error(`Config validation failed:\n  ${errors.join("\n  ")}`);
  }

  return { orchestrator, adb, battery, boot, telemetry_sink, sessions, health_defaults, agents, tools, workflows, skills };
}

// -- Type coercion helpers ----------------------------------------------------

function asString(val: unknown, path: string, fallback: string): string {
  if (val == null) return fallback;
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  throw new ConfigParseError(path, `expected string, got ${typeof val}`);
}

function asNumber(val: unknown, path: string, fallback: number): number {
  if (val == null) return fallback;
  const n = Number(val);
  if (isNaN(n)) throw new ConfigParseError(path, `expected number, got '${val}'`);
  return n;
}

function asBool(val: unknown, path: string, fallback: boolean): boolean {
  if (val == null) return fallback;
  if (typeof val === "boolean") return val;
  if (val === "true") return true;
  if (val === "false") return false;
  throw new ConfigParseError(path, `expected boolean, got '${val}'`);
}

function asEnum<T extends string>(val: unknown, valid: T[], path: string, fallback: T): T {
  if (val == null) return fallback;
  const s = String(val);
  if (valid.includes(s as T)) return s as T;
  throw new ConfigParseError(path, `must be one of: ${valid.join(", ")} (got '${s}')`);
}

function asStringArray(val: unknown, path: string, fallback: string[]): string[] {
  if (val == null) return fallback;
  if (Array.isArray(val)) return val.map(String);
  throw new ConfigParseError(path, `expected array, got '${typeof val}'`);
}

/** Parse `adb.scan_subnets`: IPv4 /24 networks ("a.b.c.0/24"; "a.b.c" also accepted). */
function parseSubnets(val: unknown): string[] {
  const list = asStringArray(val, "adb.scan_subnets", []);
  return list.map((raw, i) => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\.0\/24)?$/.exec(raw.trim());
    if (!m || m.slice(1).some((o) => Number(o) > 255)) {
      throw new ConfigParseError(`adb.scan_subnets[${i}]`, `expected an IPv4 /24 such as "192.168.1.0/24", got "${raw}"`);
    }
    return `${m[1]}.${m[2]}.${m[3]}.0/24`;
  });
}

/** Parse `[[adb.device]]` — the dedicated test devices the dashboard tracks. */
function parseAdbDevices(val: unknown): AdbExpectedDevice[] {
  if (val == null) return [];
  if (!Array.isArray(val)) throw new ConfigParseError("adb.device", "expected [[adb.device]] tables");
  return val.map((raw, i) => {
    const d = (raw ?? {}) as Record<string, unknown>;
    const path = `adb.device[${i}]`;
    const host = asString(d.host, `${path}.host`, "").trim();
    if (!host) throw new ConfigParseError(`${path}.host`, "required (IP, hostname or serial)");
    const optNum = (v: unknown, key: string) => (v == null ? undefined : asNumber(v, `${path}.${key}`, 0));
    return {
      name: asString(d.name, `${path}.name`, host),
      host,
      port: optNum(d.port, "port"),
      server: optNum(d.server, "server"),
      model: d.model == null ? undefined : asString(d.model, `${path}.model`, ""),
      serial: d.serial == null ? undefined : asString(d.serial, `${path}.serial`, "").trim() || undefined,
      icon: d.icon == null ? undefined : asEnum(d.icon, [...ADB_DEVICE_ICONS], `${path}.icon`, "phone"),
    };
  });
}

// -- Public API ---------------------------------------------------------------

/** Parse [operad.checkpoints] for protected checkpoint config */
function parseProtectedCheckpoints(orc: Record<string, unknown>): ProtectedCheckpoints {
  const cp = (orc.checkpoints ?? {}) as Record<string, unknown>;
  return {
    protected_files: asStringArray(cp.protected_files, "orchestrator.checkpoints.protected_files",
      ["*.toml", "*.env", "package.json", "Dockerfile"]),
    protected_git: asStringArray(cp.protected_git, "orchestrator.checkpoints.protected_git",
      ["push", "merge", "rebase"]),
    protected_tools: asStringArray(cp.protected_tools, "orchestrator.checkpoints.protected_tools",
      ["session-stop", "session-send"]),
  };
}

/**
 * Validate a fully-parsed TmxConfig and return structured errors with fix instructions.
 * Returns an empty array if the config is valid.
 * Note: sessions are optional — a config with no sessions is valid (user may add them later).
 * Only truly broken entries (missing required fields) are flagged.
 */
export function validateConfig(config: TmxConfig): ConfigError[] {
  const errors: ConfigError[] = [];

  for (const session of config.sessions ?? []) {
    if (!session.name) {
      errors.push({
        field: "session.name",
        message: "Session missing required field: name",
        fix: 'Add name = "my-session"',
      });
    }
    if (!session.command && (session.type === "service")) {
      errors.push({
        field: `session.${session.name || "?"}.command`,
        message: `Session '${session.name || "?"}' (type=service) missing required field: command`,
        fix: 'Add command = "my-command"',
      });
    }
  }

  return errors;
}

/** Find the config file in standard locations */
export function findConfigPath(explicit?: string): string | null {
  if (explicit) {
    const expanded = expandEnvVars(explicit);
    return existsSync(expanded) ? expanded : null;
  }
  for (const p of CONFIG_PATHS) {
    const expanded = expandEnvVars(p);
    if (existsSync(expanded)) return expanded;
  }
  return null;
}

/** Load, expand, validate, and return a TmxConfig */
export function loadConfig(configPath?: string): TmxConfig {
  const path = findConfigPath(configPath);
  if (!path) {
    throw new Error(
      `Config file not found. Searched:\n  ${CONFIG_PATHS.map(expandEnvVars).join("\n  ")}\n` +
      `Copy operad.toml.example to ~/.config/operad/operad.toml to get started.`
    );
  }

  const content = readFileSync(path, "utf-8");
  const raw = parseTOML(content);
  const expanded = expandDeep(raw) as Record<string, unknown>;
  const config = parseRawConfig(expanded);

  // Run structured validation and print actionable errors
  const errors = validateConfig(config);
  if (errors.length > 0) {
    console.error(`\nConfig validation failed (${path}):\n`);
    for (const e of errors) {
      console.error(`  ✗ ${e.field}: ${e.message}`);
      console.error(`    Fix: ${e.fix}\n`);
    }
    console.error(`Run 'operad doctor' for a full diagnostic.\n`);
    process.exit(1);
  }

  return config;
}

/** Validate a config file and return errors (empty array = valid) */
export function validateConfigFile(configPath: string): string[] {
  try {
    const content = readFileSync(configPath, "utf-8");
    const raw = parseTOML(content);
    const expanded = expandDeep(raw) as Record<string, unknown>;
    const config = parseRawConfig(expanded);
    // Also run structured validation and include those errors
    const structuredErrors = validateConfig(config);
    if (structuredErrors.length > 0) {
      return structuredErrors.map((e) => `${e.field}: ${e.message} (Fix: ${e.fix})`);
    }
    return [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // parseRawConfig throws a multi-line message whose first line is the
    // "Config validation failed:" header followed by indented per-field
    // errors. Drop the header and trim the indentation so callers get a clean
    // list of actual errors rather than a phantom entry for the header.
    return msg
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line !== "Config validation failed:");
  }
}

/** Get resolved health config for a session (session override > type default) */
export function getHealthConfig(session: SessionConfig, defaults: HealthDefaults): HealthCheckConfig {
  const typeDefault = defaults[session.type] ?? {
    check: "tmux_alive" as HealthCheckType,
    unhealthy_threshold: 2,
  };
  if (session.health) {
    return { ...typeDefault, ...session.health };
  }
  return typeDefault;
}
