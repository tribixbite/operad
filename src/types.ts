/**
 * types.ts — All shared interfaces for the operad orchestrator
 */

// -- Session state machine ----------------------------------------------------

/** Valid session states (see state diagram in plan) */
export type SessionStatus =
  | "pending"    // configured but not yet evaluated
  | "waiting"    // deps not yet satisfied
  | "starting"   // tmux session created, waiting for health check
  | "running"    // healthy and active
  | "degraded"   // health checks failing, may auto-restart
  | "failed"     // exceeded restart limit or explicit failure
  | "stopping"   // graceful shutdown in progress
  | "stopped";   // cleanly stopped

/** Valid state transitions */
export const VALID_TRANSITIONS: Record<SessionStatus, SessionStatus[]> = {
  pending:  ["waiting", "starting", "stopped"],  // "starting" for direct-boot path that skips waiting
  waiting:  ["starting", "stopped"],
  starting: ["running", "degraded", "failed", "stopping"],  // "degraded" for unhealthy start
  running:  ["degraded", "stopping", "stopped", "failed"],  // "failed" for explicit failure
  degraded: ["starting", "running", "stopping", "failed"],  // "running" for post-restart reset
  failed:   ["stopping", "stopped", "pending", "starting"], // "starting" for manual recovery
  stopping: ["stopped"],
  stopped:  ["pending", "starting"],  // "starting" for restart path (stop → start)
};

// -- Config types (parsed from TOML) ------------------------------------------

/** Supported platform identifiers */
export type { PlatformId } from "./platform/platform.js";

/**
 * Session type determines startup and health check behavior.
 *
 * Coding agents ("claude", "opencode", "codex") share the same lifecycle —
 * spawn a TUI in tmux, wait for an idle prompt, optionally send "go".
 * The differences live in `src/runtimes/<id>.ts` adapters; new agents
 * can be added by registering an adapter and extending this union.
 *
 * "daemon" and "service" remain the catch-alls for arbitrary commands
 * with no readiness contract — the difference between them is mostly
 * historical (priority ordering and health-check defaults).
 */
export type SessionType =
  | "claude"
  | "opencode"
  | "codex"
  | "agy"
  | "daemon"
  | "service";

/** Wake lock acquisition policy */
export type WakeLockPolicy = "always" | "active_sessions" | "boot_only" | "never";

/** Health check method */
export type HealthCheckType = "tmux_alive" | "http" | "process" | "custom";

/** Per-session health check config */
export interface HealthCheckConfig {
  check: HealthCheckType;
  /** Override global interval for this session */
  interval_s?: number;
  /** Consecutive failures before transitioning to degraded */
  unhealthy_threshold: number;
  /** HTTP endpoint for http checks */
  url?: string;
  /** Process name pattern for process checks */
  process_pattern?: string;
  /** Shell command for custom checks (exit 0 = healthy) */
  command?: string;
}

/** Per-session environment variables */
export interface SessionEnv {
  [key: string]: string;
}

/** Single session definition from config */
export interface SessionConfig {
  name: string;
  type: SessionType;
  /** Working directory (for claude/daemon types) */
  path?: string;
  /** Command to run (for service/daemon types) */
  command?: string;
  /** Auto-send "go" after startup (claude type only) */
  auto_go: boolean;
  /** Start priority — lower number starts first, used for topological tie-breaking */
  priority: number;
  /** Session names this depends on */
  depends_on: string[];
  /** Whether this session runs without a UI tab */
  headless: boolean;
  /** Per-session env vars */
  env: SessionEnv;
  /** Health check override */
  health?: HealthCheckConfig;
  /** Max restart attempts before entering failed state */
  max_restarts: number;
  /** Restart backoff base in seconds */
  restart_backoff_s: number;
  /** Whether to auto-start on boot */
  enabled: boolean;
  /** Spawn as detached process instead of tmux session (for commands that crash in tmux PTY) */
  bare: boolean;
  /**
   * Extra `pkill -f` patterns for `operad cleanup <session>`, for GUI helpers
   * that escape the tmux tree and are reparented to init.
   *
   * Opt-in and empty by default. This replaces a set of hardcoded heuristics
   * that guessed patterns from the session's command string — including
   * `chromium.*--type=` and `xfce4-session`, which match the user's own
   * browser and desktop session and killed them system-wide.
   *
   * Patterns still never match the daemon or any of its ancestors.
   */
  cleanup_patterns?: string[];
  /** Claude session ID for --resume (multi-instance support) */
  session_id?: string;
  /**
   * Android package whose launcher activity should be shown when the user
   * clicks the "Launch app" button in the dashboard.
   *
   * Set on services that run a backend daemon (termux-x11 server, syncthing,
   * etc.) but rely on a separate user-facing Android app for the UI. The
   * dashboard surfaces this as a button on the session's row that runs
   * `monkey -p <pkg> -c android.intent.category.LAUNCHER 1` server-side.
   */
  launch_package?: string;
}

/** ADB configuration block */
export interface AdbConfig {
  enabled: boolean;
  connect_script: string;
  connect_timeout_s: number;
  retry_interval_s: number;
  /** Apply phantom process killer fix */
  phantom_fix: boolean;
  /** Seconds to wait for wireless debugging to initialize after fresh boot (default 15) */
  boot_delay_s: number;
  /**
   * Soft-restart the Android framework during `operad stream`, before agents
   * start, when the tmux tree is in the running com.termux's cgroup. This
   * orphans the cgroup so low-memory kills of the app no longer take the
   * sessions. Restarts every app on the device (default false).
   */
  soft_restart: boolean;
  /**
   * Seconds between checks that reattach a `[[adb.device]]` which dropped
   * off its configured adb server (see adb-reconnect.ts). 0 turns it off
   * (default 120).
   */
  device_reconnect_s: number;
  /**
   * /24 networks (e.g. "192.168.1.0/24") searched on port 5555 for a
   * `[[adb.device]]` with a `serial` that is not on any adb server. The
   * networks of the configured and last-known hosts are always searched.
   */
  scan_subnets: string[];
  /** Minimum seconds between such searches (default 600). */
  scan_interval_s: number;
  /**
   * Dedicated test devices (`[[adb.device]]`). The dashboard shows each one
   * with its status, so a phone that dropped off adb shows as down instead of
   * silently vanishing from `adb devices`.
   */
  devices: AdbExpectedDevice[];
}

/** Silhouette the dashboard draws for a device. */
export type AdbDeviceIcon = "phone" | "phone-stylus" | "pixel" | "tablet" | "emulator";

/** One `[[adb.device]]` entry. */
export interface AdbExpectedDevice {
  /** Label shown on the dashboard. */
  name: string;
  /** IP or hostname (matched against the serial's host part), or a full serial. */
  host: string;
  /** adb port, for reconnect and the reachability probe. Omit for a rotating wireless-debugging port. */
  port?: number;
  /** adb server the device is attached to (`adb -P`); default 5037. */
  server?: number;
  /** adb model (e.g. "Pixel_8_Pro"): narrows the match when two devices share a host. */
  model?: string;
  /**
   * Hardware serial (`adb shell getprop ro.serialno`). When set, the device
   * is identified by it instead of by address, so a DHCP move or a switch
   * to the other subnet does not lose it; `host` is then only where to look
   * first.
   */
  serial?: string;
  /** Icon override; inferred from the model when unset. */
  icon?: AdbDeviceIcon;
}

/** Boot recency configuration — controls which Claude sessions auto-start */
export interface BootConfig {
  /** Auto-start the N most recently used Claude sessions (default 6) */
  auto_start: number;
  /** Show up to N recent sessions on dashboard with play button (default 10) */
  visible: number;
  /**
   * Honour a deliberate exit (default true).
   *
   * When an agent session's shell exits, stop supervising it rather than
   * restarting it, clear its ⭐ pin, and keep boot recency from reopening
   * the project until it is used again. Set false to get the old behaviour
   * where any session that goes away is brought back.
   */
  respect_manual_exit: boolean;
}

/** Battery monitoring configuration block */
export interface BatteryConfig {
  /** Enable battery monitoring (default true) */
  enabled: boolean;
  /** Battery percentage threshold to trigger low-battery actions (default 10) */
  low_threshold_pct: number;
  /** Poll interval in seconds (default 60 — battery changes slowly) */
  poll_interval_s: number;
}

// -- Telemetry sink types -----------------------------------------------------

/** Known telemetry SDK identifiers inferred from Host + path */
export type TelemetrySdk =
  | "aria"          // Microsoft Aria / OneDS collector
  | "onecollector"  // OneCollector (self.events.data.microsoft.com)
  | "adjust"        // Adjust attribution SDK
  | "appcenter"     // Visual Studio App Center crashes/analytics
  | "ecs"           // Edge Configuration Service
  | "analytics"     // Generic analytics (browser_usage_stats, etc.)
  | "vortex"        // Microsoft Vortex telemetry
  | "google"        // Google clientservices / play services
  | "rewards"       // Microsoft Rewards Platform
  | "webxt"         // Edge WebXT services
  | "unknown";      // Unrecognized endpoint

/** A single captured telemetry request */
export interface TelemetryRecord {
  /** ISO timestamp of capture */
  ts: string;
  /** HTTP method */
  method: string;
  /** Request path */
  path: string;
  /** Original Host header (reveals pre-redirect domain) */
  host: string;
  /** Content-Type header */
  content_type: string;
  /** User-Agent header */
  user_agent: string;
  /** Body size in bytes (before truncation) */
  body_bytes: number;
  /** Truncated body preview */
  body_preview: string;
  /** Inferred SDK origin */
  sdk: TelemetrySdk;
}

/** Aggregated stats for the telemetry sink */
export interface TelemetryStats {
  /** Total requests captured since start */
  total: number;
  /** Requests per hour (rolling) */
  per_hour: number;
  /** Breakdown by SDK */
  by_sdk: Record<TelemetrySdk, number>;
  /** ISO timestamp of sink start */
  started_at: string;
}

/** Telemetry sink server configuration */
export interface TelemetrySinkConfig {
  /** Enable the telemetry sink (default false) */
  enabled: boolean;
  /** Port to listen on (default 18971) */
  port: number;
  /** Max body bytes to read per request (default 4096) */
  max_body_bytes: number;
  /** In-memory ring buffer size for recent records (default 500) */
  ring_buffer_size: number;
  /** Rotate JSONL log at this size in bytes (default 10MB) */
  rotate_at_bytes: number;
}

/** Top-level orchestrator config */
export interface OrchestratorConfig {
  socket: string;
  state_file: string;
  log_dir: string;
  /** Seconds between health sweeps */
  health_interval_s: number;
  /** Max seconds to wait for full boot sequence */
  boot_timeout_s: number;
  /** Android 12+ phantom process limit */
  process_budget: number;
  wake_lock_policy: WakeLockPolicy;
  /**
   * Start the supervision watchdog from `operad stream` when none is running.
   *
   * The watchdog restarts the daemon after an OOM kill — the normal way it
   * dies on Android. Nothing else starts the watchdog itself, so without this
   * a killed daemon stays dead until someone notices. Set false to manage
   * supervision yourself (systemd, launchd, a boot script you control).
   */
  auto_watchdog: boolean;
  /** HTTP dashboard port (0 = disabled) */
  dashboard_port: number;
  /**
   * Interface the dashboard binds to. Defaults to 127.0.0.1 — the API can
   * start/kill processes and install skills, so exposing it to the network is
   * opt-in. Set "0.0.0.0" to reach it from other devices (still token-gated).
   */
  bind: string;
  /**
   * Extra browser origins permitted to make cross-origin API calls. Empty by
   * default; the dashboard itself is same-origin and needs no entry here.
   */
  allowed_origins: string[];
  /** MemAvailable threshold for warning pressure (MB) */
  memory_warning_mb: number;
  /** MemAvailable threshold for critical pressure (MB) */
  memory_critical_mb: number;
  /** MemAvailable threshold for emergency pressure (MB) */
  memory_emergency_mb: number;
  /** Approximate weekly token budget (0 = unconfigured / unlimited) */
  quota_weekly_tokens: number;
  /** Warn at this % of weekly quota (default: 75) */
  quota_warning_pct: number;
  /** Critical alert at this % of weekly quota (default: 90) */
  quota_critical_pct: number;
  /** Rolling window size in hours for velocity calculation (default: 5, matches Anthropic) */
  quota_window_hours: number;
  /** Protected checkpoints — tools/files that always require human approval */
  protected_checkpoints: ProtectedCheckpoints;
}

/**
 * Agent autonomy levels — determines tool auto-approval scope.
 * Trust calibration recommends level changes based on agent track record.
 */
export type AutonomyLevel =
  | "observe"     // read-only tools auto-approved
  | "suggest"     // read + propose changes (diffs shown, not applied)
  | "supervised"  // all tools available, mutate+ requires approval
  | "trusted"     // observe/analyze/mutate auto-approved; communicate/orchestrate need approval
  | "autonomous"; // everything auto-approved; human notified post-hoc

/** Protected checkpoint config — always require human approval regardless of autonomy */
export interface ProtectedCheckpoints {
  /** File patterns that always require approval for writes */
  protected_files: string[];
  /** Git operations that always require approval */
  protected_git: string[];
  /** Tools that always require approval */
  protected_tools: string[];
}

/** Default health check configs by session type */
export interface HealthDefaults {
  [type: string]: HealthCheckConfig;
}

/** Full parsed config file */
/**
 * Skill marketplace settings ([skills] TOML section).
 *
 * The marketplace was previously reachable only by hand-running
 * `operad daemon --enable-skills-preview` — the normal boot path
 * (`operad stream` / watchdog / Termux:Boot) never forwarded that flag, so
 * in practice the feature could not be turned on at all. Config makes the
 * choice persistent across restarts.
 */
export interface SkillsConfig {
  /** Expose the skill marketplace REST/IPC surface and the dashboard panel. */
  enabled: boolean;
}

export interface TmxConfig {
  orchestrator: OrchestratorConfig;
  adb: AdbConfig;
  battery: BatteryConfig;
  boot: BootConfig;
  telemetry_sink: TelemetrySinkConfig;
  sessions: SessionConfig[];
  health_defaults: HealthDefaults;
  /** Agent definitions from TOML [[agent]] sections */
  agents: import("./agents.js").AgentConfig[];
  /** User-defined tool definitions from TOML [[tool]] sections */
  tools: import("./tools.js").TomlToolConfig[];
  /** Workflow definitions from TOML [[workflow]] sections — DAG of tasks. */
  workflows: import("./workflow.js").WorkflowConfig[];
  /** Skill marketplace settings from the [skills] section. */
  skills: SkillsConfig;
}

// -- Runtime state (persisted to JSON) ----------------------------------------

/** A recorded agent switch for a TOML-declared session (see TmxState.runtime_overrides). */
export interface RuntimeOverride {
  /** Agent running in the pane. */
  type: SessionType;
  /** TOML `type` when the switch was recorded. */
  declared: SessionType;
}

/** The conversation a TOML-declared session's agent was last on (see TmxState.conversation_pins). */
export interface ConversationPin {
  /** Runtime that issued the id; a pin is only used for a session of this type. */
  type: SessionType;
  /** Conversation id, passed to the runtime's resume flag. */
  id: string;
}

/** Per-session runtime state */

export interface SessionState {
  name: string;
  status: SessionStatus;
  /** ISO timestamp when session entered running state */
  uptime_start: string | null;
  /** Number of restarts since last manual start */
  restart_count: number;
  /** Last error message */
  last_error: string | null;
  /** ISO timestamp of last health check */
  last_health_check: string | null;
  /** Consecutive health check failures */
  consecutive_failures: number;
  /** PID of the tmux server process (if known) */
  tmux_pid: number | null;
  /** Resident set size of session process tree in MB (from memory monitor) */
  rss_mb: number | null;
  /** CPU activity classification (from activity detector) */
  activity: "active" | "idle" | "stopped" | "unknown" | null;
  /** Whether the session is frozen via SIGSTOP (uses zero CPU, pages can be swapped) */
  suspended: boolean;
  /** Whether auto-suspend froze this session (so auto-resume knows to unfreeze it) */
  auto_suspended: boolean;
  /** Last few non-empty lines from tmux pane (ephemeral, not persisted) */
  last_output: string | null;
  /** Claude session status: "working" (mid-task), "waiting" (prompt visible), null (non-claude/unknown) */
  claude_status: "working" | "waiting" | null;
  /**
   * Claude conversation (JSONL UUID) this session is bound to at runtime,
   * discovered by the live-JSONL binder. Only set when 2+ sessions share a
   * project path and need disambiguating; null otherwise (the viewer then
   * falls back to config.session_id or the project's most-recent
   * conversation). Persisted so it survives daemon restarts.
   */
  bound_jsonl_id?: string | null;
}

/**
 * Switchboard — master control for enabling/disabling subsystems.
 * Persisted in state.json so toggles survive daemon restarts.
 */
export interface Switchboard {
  /** Master kill-switch — if false, all autonomous subsystems are disabled */
  all: boolean;
  /** SDK bridge (streaming, attach/detach) */
  sdkBridge: boolean;
  /** Cognitive timer (periodic maybeTriggerOoda checks) */
  cognitive: boolean;
  /** OODA auto-trigger (automatic master controller runs) */
  oodaAutoTrigger: boolean;
  /** Memory injection into SDK queries */
  memoryInjection: boolean;
  /** Mind meld profile injection into OODA prompts */
  mindMeld: boolean;
  /** Per-agent enable overrides — true means "use agent.enabled", false force-disables */
  agents: Record<string, boolean>;
}

/** Default switchboard — core features on, autonomous subsystems opt-in */
export function defaultSwitchboard(): Switchboard {
  return {
    all: true,
    sdkBridge: true,
    cognitive: false,
    oodaAutoTrigger: false,
    memoryInjection: true,
    mindMeld: false,
    agents: {},
  };
}

/**
 * The boolean fields a switchboard patch may set.
 *
 * Listed explicitly so an unknown key in a client patch cannot be persisted
 * as switchboard state. Kept in sync with the Switchboard interface above;
 * `agents` is handled separately as a record.
 */
export const SWITCHBOARD_BOOLEAN_KEYS = [
  "all",
  "sdkBridge",
  "cognitive",
  "oodaAutoTrigger",
  "memoryInjection",
  "mindMeld",
] as const satisfies ReadonlyArray<keyof Switchboard>;

/** Result of {@link parseSwitchboardPatch}. */
export interface SwitchboardPatchParse {
  /** The validated patch — only whitelisted keys with boolean values. */
  patch: Partial<Switchboard>;
  /**
   * Human-readable descriptions of everything that was dropped (unknown key,
   * wrong-typed value, non-object body). Empty when the input was clean.
   */
  rejected: string[];
}

/**
 * Validate an untrusted switchboard patch (REST PUT body / WS message).
 *
 * The single whitelist shared by both transports. Only the boolean keys in
 * SWITCHBOARD_BOOLEAN_KEYS with real boolean values, plus an `agents` object
 * of boolean values, survive. Everything else is reported in `rejected`, so
 * the caller picks the policy: REST refuses the whole patch with a 400, WS
 * (fire-and-forget, no per-message error contract) applies the clean part.
 *
 * Why it matters: updateSwitchboard Object.assigns the patch onto the live
 * board and persists it. Unvalidated, a string "false" was stored truthy, an
 * array body spread its indices in as keys, and invented keys were saved.
 *
 * `ignoreKeys` names envelope fields the caller carries alongside the patch
 * (WS `type`) that are neither applied nor reported.
 */
export function parseSwitchboardPatch(
  raw: unknown,
  ignoreKeys: readonly string[] = [],
): SwitchboardPatchParse {
  const patch: Partial<Switchboard> = {};
  const rejected: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    rejected.push("patch must be a JSON object");
    return { patch, rejected };
  }
  const allowed = new Set<string>([...SWITCHBOARD_BOOLEAN_KEYS, "agents", ...ignoreKeys]);
  // Object.keys reads own properties only, and JSON.parse makes `__proto__`
  // an ordinary own key — so it lands here as "unknown", never a setter call.
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) rejected.push(`unknown key '${key}'`);
  }
  const obj = raw as Record<string, unknown>;
  for (const key of SWITCHBOARD_BOOLEAN_KEYS) {
    if (!(key in obj)) continue;
    if (typeof obj[key] === "boolean") patch[key] = obj[key] as boolean;
    else rejected.push(`'${key}' must be a boolean`);
  }
  if ("agents" in obj) {
    const agents = obj.agents;
    if (agents && typeof agents === "object" && !Array.isArray(agents)) {
      const cleaned: Record<string, boolean> = {};
      for (const [name, value] of Object.entries(agents)) {
        // An own `__proto__` key assigned onto a plain {} would invoke the
        // prototype setter instead of storing an entry, so refuse the name.
        if (name === "__proto__") rejected.push("agent name '__proto__' is not allowed");
        else if (typeof value === "boolean") cleaned[name] = value;
        else rejected.push(`agents.${name} must be a boolean`);
      }
      patch.agents = cleaned;
    } else {
      rejected.push("'agents' must be an object of booleans");
    }
  }
  return { patch, rejected };
}

/**
 * Whether the switchboard currently permits SDK bridge use (attach/prompt).
 * The master switch `all` gates everything; `sdkBridge` gates the bridge.
 * Shared by the WS and REST transports so the kill-switch covers both.
 */
export function isSdkBridgeAllowed(sb: Switchboard): boolean {
  return sb.all && sb.sdkBridge;
}

/** What a dashboard display label names: a session or an `[[adb.device]]`. */
export type DisplayLabelKind = "session" | "adb";

/** Longest display label the dashboard accepts. */
export const MAX_DISPLAY_LABEL = 40;

/** Full persisted state */
export interface TmxState {
  /** Schema version for forward-compat migrations (added v0.4.0) */
  schemaVersion?: number;
  /** ISO timestamp of daemon start */
  daemon_start: string;
  /** Whether boot sequence has completed */
  boot_complete: boolean;
  /** Whether ADB fix was applied */
  adb_fixed: boolean;
  /** Per-session states keyed by name */
  sessions: Record<string, SessionState>;
  /** Latest system memory snapshot (populated by daemon, not persisted) */
  memory?: SystemMemorySnapshot | null;
  /**
   * Latest battery snapshot (populated by daemon). Written to disk when
   * `radios_disabled` changes, so a restarted daemon can re-enable radios.
   */
  battery?: BatterySnapshot | null;
  /** Switchboard — subsystem enable/disable controls */
  switchboard?: Switchboard;
  /**
   * Persisted per-session autostart pins, keyed by session name. A value
   * of `true` forces the session to auto-boot; `false` keeps it from
   * auto-booting even if recency/TOML would otherwise enable it. Applied
   * over `config.sessions[].enabled` after boot resolution so the user's
   * explicit ⭐ pin choices survive daemon restarts. Absent name = no
   * override (use the resolved default).
   */
  autostart_overrides?: Record<string, boolean>;
  /**
   * Agent a TOML-declared session was last seen running when it differs
   * from the TOML `type` (the user quit one agent in the pane and started
   * another), keyed by session name. `declared` is the TOML type at the time,
   * so an override is dropped once the user edits the TOML type. Applied over
   * the TOML type at boot. Registry sessions record a switch in the registry.
   */
  runtime_overrides?: Record<string, RuntimeOverride>;
  /**
   * Conversation each TOML-declared agy/Codex session was last seen on,
   * keyed by session name, so a restart or boot resumes it. Registry
   * sessions keep theirs in the registry entry's `session_id`.
   */
  conversation_pins?: Record<string, ConversationPin>;
  /**
   * Last address each `[[adb.device]]` (by name) was seen at, verified by
   * its hardware serial: a phone DHCP moved is looked for there first.
   */
  adb_hosts?: Record<string, string>;
  /**
   * Display names the user gave in the dashboard, keyed by the real name.
   * Only what the dashboard shows changes: tmux sessions, the config, IPC
   * and the CLI keep using the real name.
   */
  display_labels?: Partial<Record<DisplayLabelKind, Record<string, string>>>;
  /**
   * Projects the user has deliberately closed, keyed by absolute project
   * path, valued with the ISO time of the close.
   *
   * Boot discovery ranks projects purely by their recency in Claude Code's
   * `history.jsonl`, which has no notion of "and then I quit this one". So
   * exiting a session put it straight back on the next boot's auto-start
   * list — and auto-restart brought it back within the same run — with
   * nothing the user could do short of editing config. A close is now
   * recorded here and outranks recency until the project is used again
   * (history activity NEWER than the close means the user came back to it,
   * so it auto-starts again).
   */
  manual_closes?: Record<string, string>;
  /**
   * Sessions the user stopped explicitly (`operad stop <name>`, the
   * dashboard's Stop), name → ISO time. Boot leaves these stopped instead of
   * starting them again; an explicit start clears the entry.
   */
  user_stops?: Record<string, string>;
}

/** Battery snapshot stored in state */
export interface BatterySnapshot {
  percentage: number;
  charging: boolean;
  temperature: number;
  /** Whether low-battery radio-disable actions are active */
  radios_disabled: boolean;
}

/** System memory snapshot stored in state (mirrors SystemMemory from memory.ts) */
export interface SystemMemorySnapshot {
  total_mb: number;
  available_mb: number;
  swap_total_mb: number;
  swap_free_mb: number;
  pressure: string;
  used_pct: number;
}

// -- IPC protocol -------------------------------------------------------------

/** Commands the CLI can send to the daemon */
export type IpcCommand =
  | { cmd: "status"; name?: string }
  | { cmd: "start"; name?: string }
  | { cmd: "stop"; name?: string }
  | { cmd: "restart"; name?: string }
  | { cmd: "health" }
  | { cmd: "stream" }
  | { cmd: "boot" } // backwards compat alias
  | { cmd: "shutdown"; kill?: boolean }
  | { cmd: "go"; name: string }
  | { cmd: "send"; name: string; text: string }
  | { cmd: "tabs"; names?: string[] }
  | { cmd: "config" }
  | { cmd: "memory" }
  | { cmd: "open"; path: string; name?: string; auto_go?: boolean; priority?: number; force_new?: boolean; runtime?: SessionType }
  | { cmd: "dedupe"; dry_run?: boolean }
  | { cmd: "close"; name: string }
  | { cmd: "autostart"; name: string; enabled: boolean }
  | { cmd: "recent"; count?: number }
  | { cmd: "suspend"; name: string }
  | { cmd: "resume"; name: string }
  | { cmd: "unfreeze"; name: string }
  | { cmd: "suspend-others"; name: string }
  | { cmd: "suspend-all" }
  | { cmd: "resume-all" }
  | { cmd: "register"; path?: string }
  | { cmd: "clone"; url: string; name?: string }
  | { cmd: "create"; name: string }
  | { cmd: "switchboard_reset" }
  // Skill marketplace (Phase A0, behind --enable-skills-preview)
  | {
      cmd: "skill.install";
      provider: string;
      locator: string;
      version?: string;
      force_take_ownership?: boolean;
      accept_cap_downgrade?: boolean;
    }
  | { cmd: "skill.uninstall"; id: string; force_revoke?: boolean }
  | { cmd: "skill.list"; provider?: string }
  | { cmd: "skill.info"; id: string }
  | { cmd: "skill.events"; limit?: number }
  | { cmd: "skill.search"; query?: string; provider?: string; limit?: number; cursor?: string }
  | { cmd: "tool.autonomy.list" }
  | { cmd: "tool.autonomy.set"; tool_id: string; bucket: string };

/** Response from daemon to CLI */
export interface IpcResponse {
  ok: boolean;
  data?: unknown;
  error?: string;
}

// -- Logging ------------------------------------------------------------------

/** Structured log entry */
export interface LogEntry {
  ts: string;
  level: "debug" | "info" | "warn" | "error";
  msg: string;
  session?: string;
  [key: string]: unknown;
}

// -- Process count (informational) --------------------------------------------

/** Phantom process count snapshot (phantom killer is disabled on this device) */
export interface ProcessCount {
  phantom_procs: number;
}

// -- Health check result ------------------------------------------------------

export interface HealthResult {
  session: string;
  healthy: boolean;
  message: string;
  /** Duration of check in milliseconds */
  duration_ms: number;
  /**
   * Set when the session's tmux panes ended without being killed — the
   * shell was exited. Distinguishes "the user closed this" from "it broke",
   * which auto-restart has to answer differently.
   */
  user_exited?: boolean;
}

// -- Token tracking -----------------------------------------------------------

/** Token usage for a single Claude session JSONL file */
export interface SessionTokenUsage {
  session_id: string;
  jsonl_path: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  turns: number;
  cost_usd: number;
  /**
   * Tokens from models with no published rate, excluded from `cost_usd`.
   *
   * Cost was previously computed by applying one hardcoded Opus-3-era rate to
   * every model, which made every figure wrong by whatever ratio the real
   * model differed by. Rather than guess a rate for a model we do not have
   * one for, its tokens are reported here so the UI can say the total is
   * incomplete instead of silently under-reporting.
   */
  unpriced_tokens: number;
  /** Normalized ids of the models counted in `unpriced_tokens`. */
  unpriced_models: string[];
  file_size_bytes: number;
  last_modified: string;
  /**
   * Per-calendar-day usage buckets (local time), ascending by date.
   * Produced by the same single pass that computes the totals above, so
   * All-time / Weekly / Daily views need no extra file reads. Empty only
   * for sessions whose entries carried no parseable `timestamp`.
   */
  daily: TokenDayBucket[];
}

/** Token counters accumulated over an arbitrary period. */
export interface TokenTotals {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  /** input + output + cache_read + cache_creation */
  total_tokens: number;
  turns: number;
  cost_usd: number;
  /**
   * Tokens from models with no published rate, excluded from `cost_usd`.
   *
   * Cost was previously computed by applying one hardcoded Opus-3-era rate to
   * every model, which made every figure wrong by whatever ratio the real
   * model differed by. Rather than guess a rate for a model we do not have
   * one for, its tokens are reported here so the UI can say the total is
   * incomplete instead of silently under-reporting.
   */
  unpriced_tokens: number;
  /** Normalized ids of the models counted in `unpriced_tokens`. */
  unpriced_models: string[];
}

/** Usage attributed to a single calendar day (`YYYY-MM-DD`, local time). */
export interface TokenDayBucket extends TokenTotals {
  date: string;
}

/** Aggregated token usage for a project (all JSONL files) */
export interface ProjectTokenUsage {
  name: string;
  path: string;
  sessions: SessionTokenUsage[];
  total: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
    turns: number;
    cost_usd: number;
  };
}

/** Selectable window for the dashboard's token view. */
export type TokenRange = "all" | "week" | "day";

/** One session's contribution within a selected range. */
export interface TokenRangeSession {
  session_id: string;
  project: string;
  path: string;
  totals: TokenTotals;
  last_modified: string;
}

/** One project's contribution within a selected range. */
export interface TokenRangeProject {
  name: string;
  path: string;
  totals: TokenTotals;
  sessions: TokenRangeSession[];
}

/**
 * Range-scoped token summary served by `GET /api/token-usage`.
 * All figures derive from the Claude Code JSONL logs — the only source that
 * is populated regardless of whether the agent/SDK cost tables are in use.
 */
export interface TokenRangeSummary {
  range: TokenRange;
  /** Inclusive ISO start of the range; null for all-time. */
  since: string | null;
  totals: TokenTotals;
  projects: TokenRangeProject[];
  /** Daily series covering the range (ascending). Always ≥1 entry when data exists. */
  daily: TokenDayBucket[];
  generated_at: string;
  /** Wall-clock milliseconds the scan took (cache hits make this ~0). */
  scan_ms: number;
}

// -- Conversation viewer ------------------------------------------------------

/** A single structured block within an assistant message */
export interface ConversationBlock {
  type: "text" | "thinking" | "tool_use" | "tool_result";
  /** Text content (text/thinking blocks — thinking truncated to 500 chars) */
  text?: string;
  /** Tool name (tool_use blocks) */
  tool_name?: string;
  /** Truncated tool input JSON (tool_use — max 200 chars) */
  tool_input?: string;
  /** Truncated tool result (tool_result — max 1000 chars) */
  tool_result?: string;
}

/** A single conversation entry (user prompt, assistant response, or tool result) */
export interface ConversationEntry {
  uuid: string;
  type: "user" | "assistant" | "tool_result";
  timestamp: string;
  /** User prompt text or concatenated assistant text */
  content: string;
  /** Structured content blocks (assistant messages only) */
  blocks?: ConversationBlock[];
  /** Token usage for this turn */
  usage?: { input: number; output: number; cache_read: number; cache_create: number };
  /** Model used for this response */
  model?: string;
}

/** Paginated conversation response */
export interface ConversationPage {
  entries: ConversationEntry[];
  /** Cursor for pagination — UUID of oldest entry in this page */
  oldest_uuid: string | null;
  has_more: boolean;
  session_id: string;
  /** Available JSONL sessions for the session picker */
  session_list: Array<{ id: string; last_modified: string; title?: string }>;
  /**
   * Set when the caller asked for a `session_id` that is not on disk. The
   * page then holds the project's newest conversation instead, which is a
   * different conversation from the one requested — callers must say so
   * rather than present it as the one asked for.
   */
  requested_session_missing?: boolean;
  /** Echoed when the page is the window around this entry. */
  anchor_uuid?: string;
  /** Set when an `around` anchor was requested but not found in the file. */
  anchor_missing?: boolean;
}

// -- Session timeline ---------------------------------------------------------

/** A single event in the session timeline */
export interface TimelineEvent {
  timestamp: string;
  source: "trace" | "conversation" | "state";
  event: string;
  detail?: string;
}

// -- Prompt library -----------------------------------------------------------

/** A single prompt from history.jsonl */
export interface PromptEntry {
  id: string;
  display: string;
  timestamp: number;
  project: string;
  sessionId?: string;
  starred: boolean;
}

/** Paginated prompt search result */
export interface PromptSearchResult {
  prompts: PromptEntry[];
  total: number;
  offset: number;
  limit: number;
}

// -- Daily cost timeline ------------------------------------------------------

/** Aggregated cost data for a single day */
export interface DailyCost {
  date: string;
  input_cost: number;
  output_cost: number;
  cache_cost: number;
  total_cost: number;
  turns: number;
  sessions: Array<{ session_id: string; name: string; cost: number }>;
}

// -- Conversation delta (live streaming) --------------------------------------

/** New conversation entries pushed via SSE */
export interface ConversationDelta {
  session: string;
  entries: ConversationEntry[];
  session_id: string;
}

// -- Notification history -----------------------------------------------------

/** Notification types emitted by the daemon */
export type NotificationType =
  | "session_start" | "session_stop" | "session_error"
  | "battery_low" | "memory_pressure"
  | "daemon_start" | "daemon_stop";

/** A single notification record */
export interface NotificationRecord {
  id: string;
  timestamp: string;
  type: NotificationType;
  title: string;
  content: string;
  session?: string;
}

// -- Git info -----------------------------------------------------------------

/** Git repository status for a session */
export interface GitInfo {
  branch: string;
  dirty_files: string[];
  recent_commits: Array<{ hash: string; message: string }>;
}

/** File entry in a directory listing */
export interface FileEntry {
  name: string;
  type: "file" | "directory";
  size?: number;
}

/** File content response */
export interface FileContentResponse {
  content: string;
  language: string;
  size: number;
  truncated: boolean;
}

// -- Dependency graph ---------------------------------------------------------

/** Batch of sessions that can start in parallel */
export interface DepBatch {
  /** Depth level in the dependency graph (0 = no deps) */
  depth: number;
  /** Session names in this batch */
  sessions: string[];
}
