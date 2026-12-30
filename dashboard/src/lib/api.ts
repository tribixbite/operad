/**
 * api.ts — SSE client + REST helpers for the dashboard
 *
 * Connects to /api/events for real-time updates and provides
 * fetch wrappers for REST endpoints.
 */

import type {
  DaemonStatus, MemoryResponse, LogEntry, BridgeHealth, RecentProject,
  CustomizationResponse, ScriptEntry, ProjectTokenUsage, ConversationPage,
  TimelineEvent, McpServerInfo, PromptSearchResult, DailyCost,
  NotificationRecord, GitInfo, FileEntry, FileContentResponse,
  TelemetryResponse, TelemetryRecord, PromptLocation,
} from "./types";
import { noteResponse } from "./auth.svelte";

/** Callback type for state updates */
export type StateCallback = (data: DaemonStatus) => void;

/** SSE connection manager with auto-reconnect */
export class SseClient {
  private es: EventSource | null = null;
  private callbacks = new Map<string, Set<(data: unknown) => void>>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = 1000;
  private maxReconnectDelay = 30000;

  constructor() {
    this.connect();
    // Close SSE on page navigation to free the connection for the next page
    if (typeof window !== "undefined") {
      window.addEventListener("beforeunload", () => this.close());
      window.addEventListener("pagehide", () => this.close());
    }
  }

  /** Register a callback for an event type */
  on<T = unknown>(event: string, cb: (data: T) => void): () => void {
    if (!this.callbacks.has(event)) {
      this.callbacks.set(event, new Set());
    }
    const wrapped = cb as (data: unknown) => void;
    this.callbacks.get(event)!.add(wrapped);

    // Return unsubscribe function
    return () => {
      this.callbacks.get(event)?.delete(wrapped);
    };
  }

  /** Close the connection */
  close(): void {
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private connect(): void {
    this.es = new EventSource("/api/events");

    this.es.onopen = () => {
      this.reconnectDelay = 1000; // Reset backoff on successful connect
    };

    this.es.onerror = () => {
      this.es?.close();
      this.es = null;
      this.scheduleReconnect();
    };

    // Listen for known events
    for (const event of ["state", "memory", "log", "connected", "conversation", "notification", "telemetry"]) {
      this.es.addEventListener(event, (e: MessageEvent) => {
        try {
          const data = JSON.parse(e.data);
          this.emit(event, data);
        } catch {
          // Invalid JSON — ignore
        }
      });
    }
  }

  private scheduleReconnect(): void {
    this.reconnectTimer = setTimeout(() => {
      this.connect();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
  }

  private emit(event: string, data: unknown): void {
    const cbs = this.callbacks.get(event);
    if (cbs) {
      for (const cb of cbs) {
        try { cb(data); } catch { /* swallow errors in callbacks */ }
      }
    }
  }
}

// -- REST helpers -----------------------------------------------------------

/** Parse JSON response with HTTP status validation */
async function checkedJson<T>(res: Response): Promise<T> {
  noteResponse(res);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
  return res.json() as Promise<T>;
}

/** Fetch daemon status (all sessions) */
export async function fetchStatus(): Promise<DaemonStatus> {
  const res = await fetch("/api/status");
  return checkedJson(res);
}

/** Fetch memory stats */
export async function fetchMemory(): Promise<MemoryResponse> {
  const res = await fetch("/api/memory");
  return checkedJson(res);
}

/** Fetch log entries */
export async function fetchLogs(session?: string): Promise<LogEntry[]> {
  const url = session ? `/api/logs/${encodeURIComponent(session)}` : "/api/logs";
  const res = await fetch(url);
  return checkedJson(res);
}

/** Fetch CFC bridge health */
export async function fetchBridgeHealth(): Promise<BridgeHealth> {
  try {
    // Try direct bridge connection first (client-side)
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const res = await fetch("http://127.0.0.1:18963/health", {
      signal: controller.signal,
    });
    clearTimeout(timeout);
    return checkedJson(res);
  } catch {
    // Fallback to proxy endpoint. Off-Android the daemon now returns 501
    // with a useful "use the Claude for Chrome extension" explanation —
    // surface that to the user rather than the generic "Unreachable".
    try {
      const res = await fetch("/api/bridge");
      if (res.status === 501) {
        const body = (await res.json().catch(() => ({}))) as { explanation?: string; fix?: string };
        return {
          status: "unavailable",
          error: body.explanation ?? "CFC bridge is Termux/Android-only",
          fix: body.fix,
        };
      }
      return checkedJson(res);
    } catch {
      return { status: "offline", error: "Unreachable" };
    }
  }
}

/** POST with error checking — throws on non-2xx responses */
async function checkedPost(url: string, body?: string): Promise<void> {
  const opts: RequestInit = { method: "POST" };
  if (body) {
    opts.headers = { "Content-Type": "application/json" };
    opts.body = body;
  }
  const res = await fetch(url, opts);
  noteResponse(res);
  if (!res.ok) {
    const data = await res.json().catch(() => ({} as Record<string, unknown>));
    throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  }
}

/** Start a session */
export async function startSession(name: string): Promise<void> {
  await checkedPost(`/api/start/${encodeURIComponent(name)}`);
}

/** Stop a session */
export async function stopSession(name: string): Promise<void> {
  await checkedPost(`/api/stop/${encodeURIComponent(name)}`);
}

/** Restart a session */
export async function restartSession(name: string): Promise<void> {
  await checkedPost(`/api/restart/${encodeURIComponent(name)}`);
}

/** Pin or unpin a session for autostart (⭐). Persisted across restarts. */
export async function setSessionAutostart(name: string, enabled: boolean): Promise<void> {
  await checkedPost(`/api/autostart/${encodeURIComponent(name)}`, JSON.stringify({ enabled }));
}

/** Send "go" to a Claude session */
export async function goSession(name: string): Promise<void> {
  await checkedPost(`/api/go/${encodeURIComponent(name)}`);
}

/** Send text to a session */
export async function sendToSession(name: string, text: string): Promise<void> {
  await checkedPost(
    `/api/send/${encodeURIComponent(name)}`,
    JSON.stringify({ text }),
  );
}

/** Open a Termux tab attached to a session */
export async function openTab(name: string): Promise<void> {
  await checkedPost(`/api/tab/${encodeURIComponent(name)}`);
}

/** Run build-on-termux.sh in a session's tmux pane */
export async function runBuild(name: string): Promise<void> {
  await checkedPost(`/api/run-build/${encodeURIComponent(name)}`);
}

/** Fetch available scripts for a session */
export async function fetchScripts(name: string): Promise<ScriptEntry[]> {
  const res = await fetch(`/api/scripts/${encodeURIComponent(name)}`);
  const data = await checkedJson<{ scripts: ScriptEntry[] }>(res);
  return data.scripts;
}

/** Run a script or ad-hoc command in a session's Termux tab */
export async function runScript(
  name: string,
  opts: { command?: string; script?: string; source?: string },
): Promise<void> {
  await checkedPost(
    `/api/run-script/${encodeURIComponent(name)}`,
    JSON.stringify(opts),
  );
}

/** Save an ad-hoc command as a reusable script */
export async function saveScript(
  name: string,
  scriptName: string,
  command: string,
): Promise<ScriptEntry> {
  const res = await fetch(`/api/save-script/${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: scriptName, command }),
  });
  return checkedJson<ScriptEntry>(res);
}

/** Suspend (SIGSTOP) a session */
export async function suspendSession(name: string): Promise<void> {
  await checkedPost(`/api/suspend/${encodeURIComponent(name)}`);
}

/** Resume (SIGCONT) a session */
export async function resumeSession(name: string): Promise<void> {
  await checkedPost(`/api/resume/${encodeURIComponent(name)}`);
}

/**
 * Make a session that ignores keys take them again (continue stopped
 * processes, leave copy mode, re-enable pane input). Resolves with a
 * description of what was found and fixed.
 */
export async function unfreezeSession(name: string): Promise<string> {
  const res = await fetch(`/api/unfreeze/${encodeURIComponent(name)}`, { method: "POST" });
  return checkedJson<string>(res);
}

/** Fetch recent Claude projects from history */
export async function fetchRecent(): Promise<RecentProject[]> {
  const res = await fetch("/api/recent");
  return checkedJson<RecentProject[]>(res);
}

/**
 * Open/start a session by name or path (fuzzy matched).
 *
 * Default reuses any existing session registered for the path (no duplicate
 * `foo-2` is created). Pass `{ forceNew: true }` to opt into the multi-instance
 * flow — the daemon will register a fresh suffixed entry alongside any
 * existing one.
 */
export async function openSession(
  nameOrPath: string,
  opts?: { forceNew?: boolean },
): Promise<void> {
  const qs = opts?.forceNew ? "?new=1" : "";
  await checkedPost(`/api/open/${encodeURIComponent(nameOrPath)}${qs}`);
}

/** Close/remove a session from registry */
export async function closeSession(name: string): Promise<void> {
  await checkedPost(`/api/close/${encodeURIComponent(name)}`);
}

/**
 * Force-cleanup orphan processes for a session — "cleave broken stuff".
 * Used when a bare service crashed mid-flight (e.g. termux-x11 died but
 * BambuStudio kept consuming CPU). Wider than stop: pkill -9 -f for every
 * keyword pattern the session's command matches, so reparented orphans
 * get reaped too. Returns the kill count per pattern.
 */
export async function forceCleanupSession(name: string): Promise<{ session: string; sweep: Array<{ pattern: string; killed: number }>; total_killed: number }> {
  const res = await fetch(`/api/cleanup/${encodeURIComponent(name)}`, { method: "POST" });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
  }
  const body = await res.json() as { ok: boolean; data: { session: string; sweep: Array<{ pattern: string; killed: number }>; total_killed: number }; error?: string };
  if (!body.ok) throw new Error(body.error ?? "force-cleanup failed");
  return body.data;
}

/**
 * Launch an Android app's launcher activity by package name (or full
 * `pkg/activity` component spec). Used by the "Launch app" button on
 * session rows whose config declares a `launch_package`.
 */
export async function launchApp(target: string): Promise<void> {
  await checkedPost(`/api/launch/${encodeURIComponent(target)}`);
}

/**
 * Read/write the runtime overrides JSON overlay (sdk + quota knobs).
 * The TOML config stays the structural source of truth; this overlay
 * holds preferences the dashboard's Settings form is allowed to mutate.
 */
export interface ConfigOverrides {
  sdk?: {
    effort?: "low" | "medium" | "high" | "max";
    thinking?: "adaptive" | "enabled" | "disabled";
    max_budget_usd?: number;
    model?: string;
  };
  quota?: {
    warning_pct?: number;
    critical_pct?: number;
    weekly_tokens?: number;
  };
}

export async function fetchConfigOverrides(): Promise<ConfigOverrides> {
  const res = await fetch("/api/config-overrides");
  return checkedJson(res);
}

/**
 * Shallow-merge a patch into the overlay. Keys not present in `patch`
 * are preserved on disk. Returns the merged result + a hint about
 * when the new values take effect (`applies_on: "daemon_restart"`).
 */
export async function patchConfigOverrides(
  patch: ConfigOverrides,
): Promise<{ ok: boolean; overrides: ConfigOverrides; applies_on: string }> {
  const res = await fetch("/api/config-overrides", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
  }
  return res.json();
}

// -- Agent settings (Claude Code settings.json, Codex config.toml) -----------

/** One reported agent setting. `value` is null when unset. */
export interface AgentSettingRow {
  key: string;
  label: string;
  description: string;
  type: "int" | "bool" | "enum" | "string";
  options?: string[];
  min?: number;
  default: unknown;
  value: unknown;
  isSet: boolean;
  appliesOn: string;
  editable: boolean;
}

/** How cleanupPeriodDays applies to the transcripts on disk. */
export interface RetentionReport {
  sessions: number;
  projects: number;
  oldest: { path: string; modified: number; deletesAt: number } | null;
  /** Already past the period: deleted at the next Claude Code start. */
  overdue: number;
  periodDays: number;
}

export interface AgentSettings {
  claude: { path: string; parseError?: string; settings: AgentSettingRow[]; retention: RetentionReport };
  codex: { path: string; settings: AgentSettingRow[] };
}

export async function fetchAgentSettings(): Promise<AgentSettings> {
  const res = await fetch("/api/agent-settings");
  return checkedJson(res);
}

/** Set one allow-listed Claude Code setting; `value: null` removes it (default). */
export async function saveAgentSetting(key: string, value: unknown): Promise<{ ok: boolean; key: string; value: unknown }> {
  const res = await fetch("/api/agent-settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key, value }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null) as { error?: string } | null;
    throw new Error(data?.error ?? `HTTP ${res.status}`);
  }
  return res.json();
}

// -- Schedules / consolidation / leases / trust -------------------------------

/** List all persisted agent schedules (cron + interval). */
export async function fetchSchedules(): Promise<import("./types").ScheduleRecord[]> {
  const res = await fetch("/api/schedules");
  return checkedJson(res);
}

/** Create or upsert an agent schedule. Returns the new row id. */
export async function createSchedule(input: import("./types").ScheduleInput): Promise<number> {
  const res = await fetch("/api/schedules", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
  }
  const body = (await res.json()) as { id: number };
  return body.id;
}

/** Toggle a schedule on/off (PATCH /api/schedules/<id>). */
export async function setScheduleEnabled(id: number, enabled: boolean): Promise<void> {
  const res = await fetch(`/api/schedules/${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
}

/** Delete a schedule by name (within a given agent). */
export async function deleteSchedule(scheduleName: string, agent: string): Promise<void> {
  const url = `/api/schedules/${encodeURIComponent(scheduleName)}?agent=${encodeURIComponent(agent)}`;
  const res = await fetch(url, { method: "DELETE" });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
}

/** Recent consolidation runs + last-run timestamp. */
export async function fetchConsolidation(limit = 10): Promise<import("./types").ConsolidationSummary> {
  const res = await fetch(`/api/consolidation?limit=${limit}`);
  return checkedJson(res);
}

/** Trigger a consolidation pass NOW (POST /api/consolidation). */
export async function runConsolidation(): Promise<import("./types").ConsolidationResult> {
  const res = await fetch("/api/consolidation", { method: "POST" });
  return checkedJson(res);
}

/** Active tool leases for one agent. */
export async function fetchLeases(agent: string): Promise<import("./types").AgentLease[]> {
  const res = await fetch(`/api/leases/${encodeURIComponent(agent)}`);
  return checkedJson(res);
}

/** Revoke all leases for an agent (optionally scoped to a goal). */
export async function revokeLeases(agent: string, goalId?: number): Promise<number> {
  const qs = goalId !== undefined ? `?goal_id=${goalId}` : "";
  const res = await fetch(`/api/leases/${encodeURIComponent(agent)}${qs}`, { method: "DELETE" });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
  const body = (await res.json()) as { revoked: number };
  return body.revoked;
}

/** Trust scores + recommended autonomy for every agent. */
export async function fetchTrustSummary(): Promise<import("./types").TrustSummary[]> {
  const res = await fetch("/api/trust");
  return checkedJson(res);
}

/** Trust history for one agent (the score deltas + reasons). */
export async function fetchTrustDetail(agent: string): Promise<import("./types").TrustSummary> {
  const res = await fetch(`/api/trust/${encodeURIComponent(agent)}`);
  return checkedJson(res);
}

/**
 * Collapse duplicate registry entries that share a path.
 *
 * Pass `{ dryRun: true }` to fetch the plan without mutating state — the
 * dashboard's Dedupe button uses this for the preview step before asking the
 * user to apply.
 */
export async function dedupeSessions(
  opts?: { dryRun?: boolean },
): Promise<import("./types").DedupeResult> {
  const qs = opts?.dryRun ? "?dry=1" : "";
  const res = await fetch(`/api/dedupe${qs}`, { method: "POST" });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
  }
  return (await res.json()) as import("./types").DedupeResult;
}

/** Register projects by scanning a directory (default ~/git) */
export async function registerProjects(path?: string): Promise<{ registered: string[]; skipped: number; total: number }> {
  const res = await fetch("/api/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: path ? JSON.stringify({ path }) : "{}",
  });
  const data = await checkedJson<{ registered: string[]; skipped: number; total: number }>(res);
  return data;
}

/** Clone a git repo and register it */
export async function cloneRepo(url: string, name?: string): Promise<{ name: string; path: string }> {
  const res = await fetch("/api/clone", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, name }),
  });
  return checkedJson(res);
}

/** Create a new project directory and register it */
export async function createProject(name: string): Promise<{ name: string; path: string }> {
  const res = await fetch(`/api/create/${encodeURIComponent(name)}`, { method: "POST" });
  return checkedJson(res);
}

/** Android app info from the daemon */
export interface AppInfo {
  pkg: string;
  label: string;
  rss_mb: number;
  system: boolean;
  autostop: boolean;
}

/** Which ADB device the process list came from. */
export interface AdbTarget {
  serial: string | null;
  is_local: boolean;
  model: string | null;
}

/**
 * Fetch running Android apps sorted by RSS, plus the ADB device they came
 * from. The daemon returns an empty list when the target is not this machine
 * — with another phone attached over wireless debugging the list would
 * otherwise show that phone's processes as if they were local.
 */
export async function fetchApps(): Promise<{ apps: AppInfo[]; adb: AdbTarget }> {
  const res = await fetch("/api/processes");
  return checkedJson(res);
}

/** Force-stop an Android app by package name */
export async function forceStopApp(pkg: string): Promise<void> {
  await fetch(`/api/kill/${encodeURIComponent(pkg)}`, { method: "POST" });
}

/** Toggle auto-stop flag for an app (force-stops on memory pressure) */
export async function toggleAutoStop(pkg: string): Promise<{ pkg: string; autostop: boolean }> {
  const res = await fetch(`/api/autostop/${encodeURIComponent(pkg)}`, { method: "POST" });
  return checkedJson(res);
}

/** Fetch list of all auto-stop flagged packages */
export async function fetchAutoStopList(): Promise<{ packages: string[] }> {
  const res = await fetch("/api/autostop");
  return checkedJson(res);
}

/** Fetch ADB device list */
export async function fetchAdbDevices(): Promise<import("./types").AdbDevice[]> {
  try {
    const res = await fetch("/api/adb");
    const data = await checkedJson<{ devices?: import("./types").AdbDevice[] }>(res);
    return data.devices ?? [];
  } catch {
    return [];
  }
}

/** Initiate ADB wireless connection */
/** Shared-server devices plus the status of every configured [[adb.device]]. */
export async function fetchAdbOverview(): Promise<import("./types").AdbStatus> {
  const res = await fetch("/api/adb");
  const data = await checkedJson<import("./types").AdbStatus>(res);
  return { devices: data.devices ?? [], expected: data.expected ?? [] };
}

/** A configured device's status plus live details (null unless online). */
export async function fetchAdbDevice(name: string): Promise<{
  device: import("./types").AdbExpectedDevice;
  details: import("./types").AdbDeviceDetails | null;
}> {
  const res = await fetch(`/api/adb/device/${encodeURIComponent(name)}`);
  return checkedJson(res);
}

/** `adb connect` a configured device by its [[adb.device]] name. */
export async function adbReconnect(name: string): Promise<{ ok: boolean; message?: string }> {
  try {
    const res = await fetch(`/api/adb/reconnect/${encodeURIComponent(name)}`, { method: "POST" });
    noteResponse(res);
    // 4xx/5xx still carry { ok:false, message } — read the body rather than throw.
    return (await res.json()) as { ok: boolean; message?: string };
  } catch {
    return { ok: false, message: "Request failed" };
  }
}

/** Move an online configured device onto port 5555 (`adb tcpip 5555` + connect). */
/**
 * Set (or clear with null/"") the dashboard display name of a session or a
 * configured adb device. Only what the dashboard shows changes.
 */
export async function setDisplayLabel(kind: "session" | "adb", name: string, label: string | null): Promise<void> {
  await checkedPost(`/api/label/${kind}/${encodeURIComponent(name)}`, JSON.stringify({ label }));
}

export async function adbPinPort(name: string): Promise<{ ok: boolean; message?: string }> {
  try {
    const res = await fetch(`/api/adb/pin-port/${encodeURIComponent(name)}`, { method: "POST" });
    noteResponse(res);
    return (await res.json()) as { ok: boolean; message?: string };
  } catch {
    return { ok: false, message: "Request failed" };
  }
}

export async function adbConnect(): Promise<{ ok: boolean; message?: string }> {
  try {
    const res = await fetch("/api/adb/connect", { method: "POST" });
    return checkedJson(res);
  } catch {
    return { ok: false, message: "Request failed" };
  }
}

/** Disconnect all ADB devices */
export async function adbDisconnect(): Promise<void> {
  await fetch("/api/adb/disconnect", { method: "POST" });
}

/** Disconnect a specific ADB device by serial */
export async function adbDisconnectDevice(serial: string): Promise<{ ok: boolean; message?: string }> {
  try {
    const res = await fetch(`/api/adb/disconnect/${encodeURIComponent(serial)}`, { method: "POST" });
    return checkedJson(res);
  } catch {
    return { ok: false, message: "Request failed" };
  }
}

// -- Customization / Settings ------------------------------------------------

/** Fetch full customization data (MCP servers, plugins, skills, etc.) */
export async function fetchCustomization(project?: string): Promise<CustomizationResponse> {
  const url = project
    ? `/api/customization/${encodeURIComponent(project)}`
    : "/api/customization";
  const res = await fetch(url);
  return checkedJson(res);
}

/** Fetch aggregated hooks/skills/plans from all known projects + user level.
 * The rest-handler already unwraps the {ok, data} envelope before sending — see
 * rest-handler.ts:1592 — so the body is the raw {user, projects} payload. */
export async function fetchAllCustomization(): Promise<import("./types").AllProjectsCustomizationResponse> {
  const res = await fetch("/api/customization/all-projects");
  return checkedJson(res);
}

/** Fetch file content for expand/edit (skills, CLAUDE.md) */
export async function fetchFileContent(filePath: string): Promise<string> {
  // Encode each path segment individually to preserve slashes
  const encoded = filePath.split("/").map(s => encodeURIComponent(s)).join("/");
  const res = await fetch(`/api/customization-file/${encoded}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
  const data = await res.json() as { content: string };
  return data.content;
}

/**
 * Download a complete, re-importable customization bundle.
 *
 * Unlike the older per-section downloads (which emitted file *paths*), this
 * carries the actual document content plus plugin marketplace sources, so it
 * restores on a machine that has never seen these files.
 */
export async function exportCustomizationBundle(projectPath?: string): Promise<unknown> {
  const qs = projectPath ? `?project=${encodeURIComponent(projectPath)}` : "";
  const res = await fetch(`/api/customization/export${qs}`);
  return checkedJson(res);
}

/** Options accepted by the import endpoint. */
export interface ImportBundleOptions {
  dry_run?: boolean;
  overwrite?: boolean;
  include_plugins?: boolean;
  include_mcp?: boolean;
  project_path?: string;
  collections?: string[];
}

/** Per-item outcome of an import. */
export interface ImportBundleReport {
  written: string[];
  skipped: { path: string; reason: string }[];
  marketplaces_added: string[];
  plugins_enabled: string[];
  mcp_servers_added: string[];
  warnings: string[];
}

/** Apply a previously exported bundle to this machine. */
export async function importCustomizationBundle(
  bundle: unknown,
  options: ImportBundleOptions = {},
): Promise<ImportBundleReport> {
  const res = await fetch("/api/customization/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bundle, options }),
  });
  return checkedJson(res) as Promise<ImportBundleReport>;
}

/** Save file content (only .md files allowed) */
export async function saveFileContent(path: string, content: string): Promise<void> {
  await checkedPost("/api/customization-file", JSON.stringify({ path, content }));
}

// -- Token tracking -----------------------------------------------------------

/**
 * Fetch a range-scoped token summary (all time / this week / today).
 *
 * Backed by the Claude Code JSONL logs, so it reports real usage even when
 * the agent/SDK `costs` tables are empty — unlike /api/tokens-daily and
 * /api/quota, which return zeroes unless the agent features are in use.
 */
export async function fetchTokenUsage(
  range: import("./types").TokenRange,
  signal?: AbortSignal,
): Promise<import("./types").TokenRangeSummary> {
  const res = await fetch(`/api/token-usage?range=${encodeURIComponent(range)}`, { signal });
  return checkedJson(res);
}

/** Fetch token usage for a specific session */
export async function fetchSessionTokens(name: string): Promise<ProjectTokenUsage> {
  const res = await fetch(`/api/tokens/${encodeURIComponent(name)}`);
  return checkedJson(res);
}

// -- Conversation viewer ------------------------------------------------------

/** Fetch paginated conversation entries for a session */
export async function fetchConversation(
  name: string,
  opts?: {
    before?: string;
    limit?: number;
    session_id?: string;
    path?: string;
    /** Load the window containing this entry instead of the newest page. */
    around?: string;
  },
): Promise<ConversationPage> {
  const params = new URLSearchParams();
  if (opts?.before) params.set("before", opts.before);
  if (opts?.limit) params.set("limit", String(opts.limit));
  if (opts?.session_id) params.set("session_id", opts.session_id);
  if (opts?.around) params.set("around", opts.around);
  // When loading by explicit project path (history view for a project with
  // no live session), pass `path` and use a placeholder name segment — the
  // server resolves the path directly and ignores the name.
  if (opts?.path) params.set("path", opts.path);
  const seg = name || "_";
  const qs = params.toString();
  const res = await fetch(`/api/conversation/${encodeURIComponent(seg)}${qs ? `?${qs}` : ""}`);
  return checkedJson(res);
}

/**
 * Resolve the conversation and entry a library prompt came from.
 *
 * The prompt library's source (`~/.claude/history.jsonl`) carries a session id
 * only on newer entries, and that id can name a transcript the retention
 * sweep has deleted. Asking the daemon which transcript actually holds the
 * prompt is what makes "open" land on the right conversation at the right
 * position instead of on whatever session is newest.
 */
export async function locatePrompt(opts: {
  path: string;
  ts?: number;
  text?: string;
  session_id?: string;
}): Promise<PromptLocation> {
  const params = new URLSearchParams({ path: opts.path });
  if (opts.ts) params.set("ts", String(opts.ts));
  if (opts.text) params.set("text", opts.text.slice(0, 2000));
  if (opts.session_id) params.set("session_id", opts.session_id);
  const res = await fetch(`/api/prompt-locate?${params.toString()}`);
  return checkedJson(res);
}

// -- Session timeline ---------------------------------------------------------

/** Fetch timeline events for a session */
export async function fetchTimeline(
  name: string,
  opts?: { since?: string; limit?: number },
): Promise<TimelineEvent[]> {
  const params = new URLSearchParams();
  if (opts?.since) params.set("since", opts.since);
  if (opts?.limit) params.set("limit", String(opts.limit));
  const qs = params.toString();
  const res = await fetch(`/api/timeline/${encodeURIComponent(name)}${qs ? `?${qs}` : ""}`);
  return checkedJson(res);
}

// -- MCP CRUD -----------------------------------------------------------------

/** Add a new MCP server */
export async function addMcpServer(
  name: string, command: string, args?: string[], env?: Record<string, string>,
): Promise<void> {
  await checkedPost("/api/mcp", JSON.stringify({ name, command, args, env }));
}

/** Update an existing MCP server */
export async function updateMcpServer(
  name: string, config: { command?: string; args?: string[]; env?: Record<string, string> },
): Promise<void> {
  const res = await fetch(`/api/mcp/${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({} as Record<string, unknown>));
    throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  }
}

/** Delete an MCP server */
export async function deleteMcpServer(name: string): Promise<void> {
  const res = await fetch(`/api/mcp/${encodeURIComponent(name)}`, { method: "DELETE" });
  if (!res.ok) {
    const data = await res.json().catch(() => ({} as Record<string, unknown>));
    throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  }
}

/** Toggle MCP server enable/disable */
export async function toggleMcpServer(name: string): Promise<{ disabled: boolean }> {
  const res = await fetch(`/api/mcp/${encodeURIComponent(name)}/toggle`, { method: "POST" });
  return checkedJson(res);
}

// -- Prompt library -----------------------------------------------------------

/** Search/list prompts from history */
export async function fetchPrompts(opts?: {
  q?: string; starred?: boolean; project?: string; limit?: number; offset?: number;
}): Promise<PromptSearchResult> {
  const params = new URLSearchParams();
  if (opts?.q) params.set("q", opts.q);
  if (opts?.starred) params.set("starred", "true");
  if (opts?.project) params.set("project", opts.project);
  if (opts?.limit) params.set("limit", String(opts.limit));
  if (opts?.offset) params.set("offset", String(opts.offset));
  const qs = params.toString();
  const res = await fetch(`/api/prompts${qs ? `?${qs}` : ""}`);
  return checkedJson(res);
}

/** Fetch all unique project paths from prompt history */
export async function fetchPromptProjects(): Promise<string[]> {
  const res = await fetch("/api/prompts/projects");
  return checkedJson(res);
}

/** Star a prompt */
export async function starPrompt(id: string): Promise<void> {
  await checkedPost(`/api/prompts/${encodeURIComponent(id)}/star`);
}

/** Unstar a prompt */
export async function unstarPrompt(id: string): Promise<void> {
  const res = await fetch(`/api/prompts/${encodeURIComponent(id)}/star`, { method: "DELETE" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

// -- Cost timeline ------------------------------------------------------------

/** Fetch daily cost aggregation */
export async function fetchCostTimeline(days = 14): Promise<DailyCost[]> {
  const res = await fetch(`/api/cost-timeline?days=${days}`);
  return checkedJson(res);
}

// -- Token quota --------------------------------------------------------------

// -- Notification history -----------------------------------------------------

/** Fetch notification history */
export async function fetchNotifications(opts?: {
  limit?: number; since?: string;
}): Promise<NotificationRecord[]> {
  const params = new URLSearchParams();
  if (opts?.limit) params.set("limit", String(opts.limit));
  if (opts?.since) params.set("since", opts.since);
  const qs = params.toString();
  const res = await fetch(`/api/notifications${qs ? `?${qs}` : ""}`);
  return checkedJson(res);
}

// -- Git info -----------------------------------------------------------------

/** Fetch git info for a session */
export async function fetchGitInfo(name: string): Promise<GitInfo> {
  const res = await fetch(`/api/git/${encodeURIComponent(name)}`);
  return checkedJson(res);
}

/** Fetch file tree for a session */
export async function fetchFileTree(name: string, subPath?: string): Promise<FileEntry[]> {
  const params = subPath ? `?path=${encodeURIComponent(subPath)}` : "";
  const res = await fetch(`/api/files/${encodeURIComponent(name)}${params}`);
  return checkedJson(res);
}

/** Fetch file content for a session */
export async function fetchFileContentForSession(
  name: string, filePath: string,
): Promise<FileContentResponse> {
  const res = await fetch(`/api/file-content/${encodeURIComponent(name)}?path=${encodeURIComponent(filePath)}`);
  return checkedJson(res);
}

/** Create a branch (resume session) */
export async function branchSession(
  name: string, sessionId: string,
): Promise<{ ok: boolean; name?: string }> {
  const res = await fetch(`/api/branch/${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sessionId }),
  });
  return checkedJson(res);
}

// -- Telemetry sink -----------------------------------------------------------

/** Fetch telemetry records and stats from the sink */
export async function fetchTelemetry(opts?: {
  sdk?: string; limit?: number;
}): Promise<TelemetryResponse> {
  const params = new URLSearchParams();
  if (opts?.sdk) params.set("sdk", opts.sdk);
  if (opts?.limit) params.set("limit", String(opts.limit));
  const qs = params.toString();
  const res = await fetch(`/api/telemetry${qs ? `?${qs}` : ""}`);
  return checkedJson(res);
}

/** Client-side blob download for a file */
export function downloadFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/markdown" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// -- SDK bridge REST API ------------------------------------------------------

/** Get SDK bridge status */
export async function fetchSdkStatus(): Promise<import("./types").SdkBridgeStatus> {
  const res = await fetch("/api/sdk/status");
  return checkedJson(res);
}

/** Attach SDK bridge to a session */
export async function sdkAttach(
  name: string,
  opts: { sessionId?: string; cwd: string },
): Promise<{ sessionId: string }> {
  const res = await fetch(`/api/sdk/attach/${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(opts),
  });
  return checkedJson(res);
}

/** Detach SDK bridge from a session */
export async function sdkDetach(name: string): Promise<void> {
  await checkedPost(`/api/sdk/detach/${encodeURIComponent(name)}`);
}

/** Send a prompt to the active SDK session */
export async function sdkPrompt(
  name: string,
  prompt: string,
  opts?: { effort?: string; thinking?: object },
): Promise<void> {
  await checkedPost(
    `/api/sdk/prompt/${encodeURIComponent(name)}`,
    JSON.stringify({ prompt, ...opts }),
  );
}

/** Interrupt the active SDK query */
export async function sdkInterrupt(name: string): Promise<void> {
  await checkedPost(`/api/sdk/interrupt/${encodeURIComponent(name)}`);
}

// -- Memory API ---------------------------------------------------------------

/** Fetch memories for a project */
export async function fetchMemories(
  projectPath: string,
): Promise<import("./types").MemoryRecord[]> {
  const res = await fetch(`/api/memories/${encodeURIComponent(projectPath)}`);
  return checkedJson(res);
}

/** Create a memory entry */
export async function createMemory(
  projectPath: string,
  category: string,
  content: string,
): Promise<{ id: number | null }> {
  const res = await fetch(`/api/memories/${encodeURIComponent(projectPath)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ category, content }),
  });
  return checkedJson(res);
}

/** Delete a memory entry */
export async function deleteMemory(id: number): Promise<void> {
  const res = await fetch(`/api/memories/${id}`, { method: "DELETE" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** Search memories for a project */
export async function searchMemories(
  projectPath: string,
  query: string,
): Promise<import("./types").MemoryRecord[]> {
  const res = await fetch(
    `/api/memories/${encodeURIComponent(projectPath)}/search?q=${encodeURIComponent(query)}`,
  );
  return checkedJson(res);
}

/** Trigger memory relevance decay */
export async function decayMemories(projectPath: string): Promise<{ decayed: number }> {
  const res = await fetch(`/api/memories/${encodeURIComponent(projectPath)}/decay`, {
    method: "POST",
  });
  return checkedJson(res);
}

// -- Agent system API ---------------------------------------------------------

/** Fetch all agent definitions */
export async function fetchAgents(): Promise<import("./types").AgentInfo[]> {
  const res = await fetch("/api/agents");
  return checkedJson(res);
}

/** Create a new user-level agent */
export async function createAgent(agent: Partial<import("./types").AgentInfo>): Promise<{ ok: boolean; name?: string }> {
  const res = await fetch("/api/agents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(agent),
  });
  return checkedJson(res);
}

/** Update an agent */
export async function updateAgent(name: string, updates: Partial<import("./types").AgentInfo>): Promise<void> {
  const res = await fetch(`/api/agents/${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({} as Record<string, unknown>));
    throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  }
}

/** Delete a user-level agent */
export async function deleteAgent(name: string): Promise<void> {
  const res = await fetch(`/api/agents/${encodeURIComponent(name)}`, { method: "DELETE" });
  if (!res.ok) {
    const data = await res.json().catch(() => ({} as Record<string, unknown>));
    throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  }
}

/** Toggle agent enabled/disabled */
export async function toggleAgent(name: string): Promise<{ enabled: boolean }> {
  const res = await fetch(`/api/agents/${encodeURIComponent(name)}/toggle`, { method: "POST" });
  return checkedJson(res);
}

/** Trigger a standalone agent run */
export async function runAgent(name: string, prompt?: string): Promise<{ ok: boolean }> {
  const res = await fetch(`/api/agents/${encodeURIComponent(name)}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt }),
  });
  return checkedJson(res);
}

/** Fetch agent run history (list view — response_preview only). */
export async function fetchAgentRuns(opts?: { agent?: string; limit?: number }): Promise<import("./types").AgentRunRecord[]> {
  const params = new URLSearchParams();
  if (opts?.agent) params.set("agent", opts.agent);
  if (opts?.limit) params.set("limit", String(opts.limit));
  const qs = params.toString();
  const res = await fetch(`/api/agents/runs${qs ? `?${qs}` : ""}`);
  return checkedJson(res);
}

/** Fetch one agent run by ID with full prompt / response_text / thinking_text. */
export async function fetchAgentRunDetail(id: number): Promise<import("./types").AgentRunDetail> {
  const res = await fetch(`/api/agents/runs/${id}`);
  return checkedJson(res);
}

/** Fetch per-agent cost summary */
export async function fetchAgentCosts(): Promise<import("./types").AgentCostSummary[]> {
  const res = await fetch("/api/agents/costs");
  return checkedJson(res);
}

// -- Cognitive API ------------------------------------------------------------

/** Fetch current OODA state */
export async function fetchCognitiveState(): Promise<Record<string, unknown>> {
  const res = await fetch("/api/cognitive/state");
  return checkedJson(res);
}

/** Manually trigger an OODA cycle */
export async function triggerOoda(): Promise<void> {
  await checkedPost("/api/cognitive/trigger");
}

/** Fetch goal tree */
export async function fetchGoals(): Promise<import("./types").GoalRecord[]> {
  const res = await fetch("/api/cognitive/goals");
  return checkedJson(res);
}

/** Create a goal */
export async function createGoal(title: string, opts?: { description?: string; priority?: number; parentId?: number }): Promise<{ id: number }> {
  const res = await fetch("/api/cognitive/goals", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, ...opts }),
  });
  return checkedJson(res);
}

/** Update a goal */
export async function updateGoal(id: number, updates: { status?: string; actualOutcome?: string; successScore?: number }): Promise<void> {
  const res = await fetch(`/api/cognitive/goals/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** Fetch decision journal */
export async function fetchDecisions(opts?: { agent?: string; limit?: number }): Promise<import("./types").DecisionRecord[]> {
  const params = new URLSearchParams();
  if (opts?.agent) params.set("agent", opts.agent);
  if (opts?.limit) params.set("limit", String(opts.limit));
  const qs = params.toString();
  const res = await fetch(`/api/cognitive/decisions${qs ? `?${qs}` : ""}`);
  return checkedJson(res);
}

// -- Profile (mind meld) API --------------------------------------------------

/** Fetch user profile entries */
export async function fetchProfile(category?: string): Promise<import("./types").ProfileEntry[]> {
  const params = category ? `?category=${encodeURIComponent(category)}` : "";
  const res = await fetch(`/api/profile${params}`);
  return checkedJson(res);
}

/** Add a note/idea */
export async function addProfileNote(content: string, opts?: { tags?: string[]; weight?: number }): Promise<{ id: number | null }> {
  const res = await fetch("/api/profile/note", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, ...opts }),
  });
  return checkedJson(res);
}

/** Add a personality trait */
export async function addProfileTrait(content: string, weight?: number): Promise<{ id: number | null }> {
  const res = await fetch("/api/profile/trait", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, weight }),
  });
  return checkedJson(res);
}

/** Ingest chat export text */
export async function addChatExport(content: string, source?: string): Promise<{ chunks: number; saved: number }> {
  const res = await fetch("/api/profile/chat-export", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, source }),
  });
  return checkedJson(res);
}

/** Get profile preview (assembled prompt) */
export async function fetchProfilePreview(): Promise<import("./types").ProfilePreview> {
  const res = await fetch("/api/profile/preview");
  return checkedJson(res);
}

/** Update a profile entry */
export async function updateProfileEntry(id: number, updates: { content?: string; weight?: number; tags?: string[] }): Promise<void> {
  const res = await fetch(`/api/profile/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** Delete a profile entry */
export async function deleteProfileEntry(id: number): Promise<void> {
  const res = await fetch(`/api/profile/${id}`, { method: "DELETE" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

// -- Switchboard API ----------------------------------------------------------

/** Fetch current switchboard state */
export async function fetchSwitchboard(): Promise<import("./types").Switchboard> {
  const res = await fetch("/api/switchboard");
  return checkedJson(res);
}

/** Update switchboard (partial patch) */
export async function updateSwitchboard(patch: Partial<import("./types").Switchboard>): Promise<import("./types").Switchboard> {
  const res = await fetch("/api/switchboard", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  return checkedJson(res);
}

// -- Agent chat API -----------------------------------------------------------

/** Fetch agent conversation history */
export async function fetchAgentChat(agentName: string, limit = 50): Promise<import("./types").AgentChatMessage[]> {
  const res = await fetch(`/api/agent-chat/${encodeURIComponent(agentName)}?limit=${limit}`);
  return checkedJson(res);
}

/** Clear agent conversation history */
export async function clearAgentChat(agentName: string): Promise<void> {
  const res = await fetch(`/api/agent-chat/${encodeURIComponent(agentName)}`, { method: "DELETE" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

// -- Agent messages API -------------------------------------------------------

/** Fetch recent inter-agent messages */
export async function fetchAgentMessages(limit = 50): Promise<import("./types").AgentMessage[]> {
  const res = await fetch(`/api/agent-messages?limit=${limit}`);
  return checkedJson(res);
}

/** Fetch conversation between two agents */
export async function fetchAgentConversation(agent1: string, agent2: string, limit = 50): Promise<import("./types").AgentMessage[]> {
  const res = await fetch(`/api/agent-messages/${encodeURIComponent(agent1)}/${encodeURIComponent(agent2)}?limit=${limit}`);
  return checkedJson(res);
}

/** Send a message into the agent bus (from user) */
export async function sendAgentMessage(from: string, to: string, content: string, type = "info"): Promise<{ id: number }> {
  const res = await fetch("/api/agent-messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from, to, content, type }),
  });
  return checkedJson(res);
}

/** Fetch agent conversation pairs */
export async function fetchAgentConversationPairs(): Promise<import("./types").ConversationPair[]> {
  const res = await fetch("/api/agent-messages/pairs");
  return checkedJson(res);
}

// -- Agent growth API ---------------------------------------------------------

/** Fetch agent learnings */
export async function fetchAgentLearnings(agentName: string, limit = 20): Promise<import("./types").AgentLearning[]> {
  const res = await fetch(`/api/agents/${encodeURIComponent(agentName)}/learnings?limit=${limit}`);
  return checkedJson(res);
}

/** Fetch agent personality snapshot */
export async function fetchAgentPersonality(agentName: string): Promise<import("./types").PersonalityTrait[]> {
  const res = await fetch(`/api/agents/${encodeURIComponent(agentName)}/personality`);
  return checkedJson(res);
}

/** One significant trait change, as returned by memory-db `getPersonalityDrift()`.
 * Only changes with |delta| > 0.05 are reported, so "stable" is rare in practice. */
export interface PersonalityDrift {
  trait_name: string;
  current_value: number;
  previous_value: number;
  delta: number;
  direction: "increased" | "decreased" | "stable";
}

/** Fetch agent personality drift */
export async function fetchAgentDrift(agentName: string): Promise<PersonalityDrift[]> {
  const res = await fetch(`/api/agents/${encodeURIComponent(agentName)}/personality/drift`);
  return checkedJson(res);
}

/** Strategy version record from the agent_strategies table */
export interface StrategyVersion {
  id: number;
  agent_name: string;
  strategy_text: string;
  version: number;
  rationale: string | null;
  performance_score: number | null;
  created_at: number;
}

/** Fetch strategy version history for an agent */
export async function fetchStrategyHistory(agentName: string, limit = 20): Promise<StrategyVersion[]> {
  const res = await fetch(`/api/agents/${encodeURIComponent(agentName)}/strategy-history?limit=${limit}`);
  return checkedJson(res);
}

/** Per-agent decision metrics, as returned by memory-db `getDecisionMetrics()`:
 * all-time totals, plus a trend over the agent's last 10 decisions. */
export interface DecisionMetric {
  agent_name: string;
  total_decisions: number;
  scored_decisions: number;
  avg_score: number | null;
  trend: "improving" | "declining" | "stable" | "insufficient_data";
}

/** Fetch decision quality metrics */
export async function fetchDecisionMetrics(): Promise<DecisionMetric[]> {
  const res = await fetch("/api/cognitive/metrics");
  return checkedJson(res);
}

// -- Specializations API ------------------------------------------------------

/** Fetch agent specializations (all or per-agent) */
export async function fetchSpecializations(agentName?: string): Promise<import("./types").AgentSpecialization[]> {
  const url = agentName
    ? `/api/specializations/${encodeURIComponent(agentName)}`
    : "/api/specializations";
  const res = await fetch(url);
  return checkedJson(res);
}

// -- Roundtable API -----------------------------------------------------------

/** Fetch recent roundtable discussions */
export async function fetchRoundtables(limit = 20): Promise<Record<string, unknown>[]> {
  const res = await fetch(`/api/roundtables?limit=${limit}`);
  return checkedJson(res);
}

/** Trigger a manual roundtable discussion */
export async function triggerRoundtable(
  topic: string, agents: string[], context?: string,
): Promise<{ transcript: string; contributions: Array<{ agent: string; response: string }> }> {
  const res = await fetch("/api/roundtables", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic, agents, context }),
  });
  return checkedJson(res);
}

// -- SDK cost tracking API ----------------------------------------------------

/** Fetch daily SDK costs */
export async function fetchSdkDailyCosts(
  days = 30,
): Promise<import("./types").SdkDailyCost[]> {
  const res = await fetch(`/api/costs/daily?days=${days}`);
  return checkedJson(res);
}

/** Fetch per-session SDK costs */
export async function fetchSdkSessionCosts(
  limit = 20,
): Promise<import("./types").SdkSessionCost[]> {
  const res = await fetch(`/api/costs/sessions?limit=${limit}`);
  return checkedJson(res);
}

// ── Skill marketplace (Phase A0-D, preview) ───────────────────────────────

/** Shape mirrored from src/skills/types.ts OperadSkill. Permissive
 *  because the dashboard only reads a handful of fields. */
export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  trust_tier: "trusted" | "community" | "escape";
  enabled: boolean;
  source: {
    provider: string;
    locator: string;
    version: string;
    fetched_url: string;
    fetched_at: number;
    fetched_commit_sha?: string;
  };
  tools?: Array<{ toml: { name: string; description?: string }; autonomy_cap: string }>;
  agents?: unknown[];
  workflows?: Array<{ name: string }>;
  mcps?: Array<{ name: string; lifecycle: string }>;
  skill_mds?: Array<{ name: string }>;
}

export interface ToolAutonomyCap {
  tool_id: string;
  max_bucket: string;
  current_bucket: string;
  set_by_provider: string | null;
}

export interface SkillEvent {
  id: number;
  skill_id: string;
  event_type: string;
  detail: string | null;
  occurred_at: number;
}

/** GET /api/skills. Returns 503 when --enable-skills-preview is off. */
export async function fetchSkills(provider?: string): Promise<SkillSummary[]> {
  const q = provider ? `?provider=${encodeURIComponent(provider)}` : "";
  const res = await fetch(`/api/skills${q}`);
  if (res.status === 503) return [];
  return checkedJson(res);
}

/** POST /api/skills/install. */
export async function installSkill(opts: {
  provider: string;
  locator: string;
  version?: string;
  force_take_ownership?: boolean;
  accept_cap_downgrade?: boolean;
}): Promise<{ skill: SkillSummary; warnings: string[] }> {
  const res = await fetch("/api/skills/install", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(opts),
  });
  return checkedJson(res);
}

/** POST /api/skills/<id>/uninstall. */
export async function uninstallSkill(
  id: string, opts: { force_revoke?: boolean } = {},
): Promise<{ id: string; ok: boolean }> {
  const res = await fetch(
    `/api/skills/${encodeURIComponent(id)}/uninstall`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(opts),
    },
  );
  return checkedJson(res);
}

/** GET /api/skills/events */
export async function fetchSkillEvents(limit = 30): Promise<SkillEvent[]> {
  const res = await fetch(`/api/skills/events?limit=${limit}`);
  if (res.status === 503) return [];
  return checkedJson(res);
}

/** GET /api/tool-autonomy */
export async function fetchToolAutonomy(): Promise<ToolAutonomyCap[]> {
  const res = await fetch("/api/tool-autonomy");
  if (res.status === 503) return [];
  return checkedJson(res);
}

/** POST /api/tool-autonomy — promote/demote a tool's current bucket. */
export async function setToolAutonomy(
  tool_id: string, bucket: string,
): Promise<{ tool_id: string; max_bucket: string; current_bucket: string }> {
  const res = await fetch("/api/tool-autonomy", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool_id, bucket }),
  });
  return checkedJson(res);
}
