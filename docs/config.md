# operad Configuration Reference

Config file: `~/.config/operad/operad.toml`

Run `operad init` to generate a minimal starter config, or `operad doctor` to diagnose issues.

Environment variable expansion is supported in all string values using `$VAR` or `${VAR}` syntax.

---

## `[operad]` section

Also accepted as `[orchestrator]` for backwards compatibility.

| Field | Type | Default | Description |
|---|---|---|---|
| `socket` | string | platform default | Path to the IPC Unix socket. Android: `$PREFIX/tmp/tmx.sock`. Linux: `/tmp/operad.sock`. |
| `state_file` | string | platform default | Path to the JSON state file. Default: `~/.local/share/tmx/state.json`. |
| `log_dir` | string | platform default | Directory for structured log files. Default: `~/.local/share/tmx/logs/`. |
| `health_interval_s` | number | `120` | Seconds between health sweep cycles. |
| `boot_timeout_s` | number | `300` | Max seconds to wait for all sessions to reach `running` state on boot. |
| `process_budget` | number | `32` | Android 12+ phantom process limit. Must be ≥ enabled sessions + 5 overhead. |
| `wake_lock_policy` | enum | `active_sessions` | When to hold a wake lock. One of: `always`, `active_sessions`, `boot_only`, `never`. |
| `auto_watchdog` | bool | `true` | Start the supervision watchdog from `operad stream` when none is running. The watchdog restarts the daemon after an OOM kill — the usual way it dies on Android — and nothing else starts the watchdog itself, so a killed daemon otherwise stays dead. Set `false` if you supervise with systemd, launchd or your own boot script. `operad stream --no-watchdog` skips it for one run. |
| `dashboard_port` | number | `18970` | HTTP port for the web dashboard and REST API. `0` disables the dashboard. |
| `memory_warning_mb` | number | `2000` | MemAvailable threshold (MB) for "warning" memory pressure. |
| `memory_critical_mb` | number | `1200` | MemAvailable threshold (MB) for "critical" pressure — may trigger auto-suspend. |
| `memory_emergency_mb` | number | `800` | MemAvailable threshold (MB) for "emergency" pressure — aggressive action. |
| `quota_weekly_tokens` | number | `0` | Approximate weekly token budget. `0` = unlimited (quota tracking disabled). |
| `quota_warning_pct` | number | `75` | Warn when weekly usage reaches this percentage of the weekly budget. |
| `quota_critical_pct` | number | `90` | Critical alert when weekly usage reaches this percentage. |
| `quota_window_hours` | number | `5` | Rolling window size in hours for velocity calculation. Matches Anthropic's 5-hour window. |

### `[operad.checkpoints]`

Protected checkpoints always require human approval regardless of agent autonomy level.

| Field | Type | Default | Description |
|---|---|---|---|
| `protected_files` | string[] | `["*.toml","*.env","package.json","Dockerfile"]` | Glob patterns for files that always require write approval. |
| `protected_git` | string[] | `["push","merge","rebase"]` | Git operations that always require approval. |
| `protected_tools` | string[] | `["session-stop","session-send"]` | Tool names that always require approval. |

**Example:**
```toml
[operad]
dashboard_port = 18970
health_interval_s = 60
quota_weekly_tokens = 1000000
quota_warning_pct = 75
wake_lock_policy = "active_sessions"

[operad.checkpoints]
protected_files = ["*.toml", "*.env", "Dockerfile"]
protected_git = ["push", "merge"]
protected_tools = ["session-stop"]
```

---

## `[[session]]` sections

Each `[[session]]` block defines a managed session. At least `name` is always required.

| Field | Type | Default | Required | Description |
|---|---|---|---|---|
| `name` | string | — | yes | Kebab-case session identifier. Must match `[a-z0-9-]+`. Must be unique. |
| `type` | enum | `claude` | no | Session type. One of: `claude`, `daemon`, `service`. |
| `path` | string | — | for `claude`/`daemon` | Working directory. Required for `claude` and `daemon` types. Supports `$ENV_VAR`. |
| `command` | string | — | for `service` | Command to execute. Required for `service` type. |
| `enabled` | bool | `true` | no | Whether this session auto-starts on boot. |
| `auto_go` | bool | `false` | no | Send `go` automatically after startup (Claude sessions only). |
| `priority` | number | `10` | no | Start priority — lower numbers start first; used for topological tie-breaking. |
| `depends_on` | string[] | `[]` | no | Session names this session must wait for before starting. |
| `headless` | bool | `false` | no | Run without a UI tab (no tmux window). |
| `bare` | bool | `false` | no | Spawn as a detached process instead of a tmux session (for commands that crash in tmux PTY). |
| `max_restarts` | number | `3` | no | Maximum restart attempts before entering `failed` state. |
| `restart_backoff_s` | number | `5` | no | Base backoff in seconds before a restart attempt. |
| `session_id` | string | — | no | Claude session ID for `--resume` (multi-instance support). |

### `[session.env]`

Per-session environment variables. Values support `$ENV_VAR` expansion.

```toml
[[session]]
name = "my-project"
type = "claude"
path = "$HOME/git/my-project"

[session.env]
ANTHROPIC_API_KEY = "$ANTHROPIC_API_KEY"
NODE_ENV = "development"
```

### `[session.health]`

Per-session health check override. If omitted, the type default from `[health_defaults]` is used.

| Field | Type | Default | Description |
|---|---|---|---|
| `check` | enum | `tmux_alive` | Check method. One of: `tmux_alive`, `http`, `process`, `custom`. |
| `unhealthy_threshold` | number | `2` | Consecutive failures before marking the session as `degraded`. |
| `interval_s` | number | (global) | Override the global health check interval for this session. |
| `url` | string | — | HTTP endpoint to probe (required for `http` check). |
| `process_pattern` | string | — | Process name pattern to look for (required for `process` check). |
| `command` | string | — | Shell command to run (required for `custom` check). Exit 0 = healthy. |

**Example:**
```toml
[[session]]
name = "my-api"
type = "service"
command = "bun run server"
path = "$HOME/git/my-api"
priority = 5
depends_on = ["database"]
max_restarts = 5
restart_backoff_s = 10

[session.health]
check = "http"
url = "http://localhost:3000/health"
unhealthy_threshold = 3
interval_s = 30
```

---

## Session Types

| Type | `path` | `command` | tmux | Description |
|---|---|---|---|---|
| `claude` | required | — | yes | Claude Code: `claude --resume <session_id>` when that conversation still exists, else your `cc` shell alias. |
| `codex` | required | — | yes | OpenAI Codex: `codex resume <session_id>`, else `codex resume --last` (most recent for the directory; fresh when there is none). |
| `opencode` | required | — | yes | OpenCode: `opencode --session <session_id>`, else `opencode --continue`. |
| `agy` | required | — | yes | Antigravity: `agy --conversation <session_id>`, else `agy --continue`. |
| `daemon` | required | optional | yes | Runs a background daemon (e.g., a server) in tmux. |
| `service` | optional | required | yes | Runs an arbitrary command in tmux. |

For `bare = true` sessions, the command is spawned as a detached process instead of a tmux session.
Its stdout and stderr go to `<log_dir>/bare-<name>.log` (a header line per
start; rotated to `.1` past 1 MiB). operad finds and health-checks the
service's process by its health `process_pattern` when set, otherwise by what
the command is known to become (e.g. `run_gui.sh` → BambuStudio), preferring
the process-group leader it spawned over that process's own subshells. At
daemon start a bare service persisted as running is adopted if its process is
alive and started again if not.

Agent sessions (the first four types) keep their dead panes after the shell
exits and run that shell under a small exit recorder (records under
`<state_dir>/exits/`), so a deliberate `exit` retires the session while an
OOM kill restarts it — see `boot.respect_manual_exit`. The conversation an agy
or Codex session is on is recorded while it runs, so a restart resumes that
exact one: in the registry for sessions operad opened itself, in `state.json`
(`conversation_pins`) for a `[[session]]` declared here. A pin is used only
while the session runs the agent that issued it.

Quitting the agent in a session's pane and starting a different one (Codex →
Claude Code, say) is noticed from the pane's process tree after two polls
(~10 s); the dashboard shows the new agent and a restart or the next boot
brings it back. A registry-backed session records the switch in the registry.
A `[[session]]` declared here keeps its TOML untouched: the switch is stored in
`state.json` (`runtime_overrides`) against the declared `type` and applied at
boot, until the pane runs the declared agent again or you edit `type`.

**Reloading.** `kill -HUP <daemon pid>` re-reads this file without a restart.
Sessions operad opened itself (registry-backed) stay, with their current
autostart and conversation; ⭐ pins, recorded agent switches and conversation
pins are applied again, and `adb.device_reconnect_s` takes effect.

**Environment.** `OPERAD_TMUX_SOCKET=<name>` points every tmux call at a
separate server (`tmux -L <name>`) — for running a second instance, or tests,
without touching your sessions. `TZ`, when unset, is taken from the device on
Android (bun there otherwise runs in UTC), and governs cron schedules and the
daily token/cost buckets.

---

## `[battery]` section

Battery monitoring controls (Android primarily).

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | bool | `true` | Enable battery monitoring. |
| `low_threshold_pct` | number | `10` | Battery percentage below which low-battery actions are triggered (radio disable). |
| `poll_interval_s` | number | `60` | Battery poll interval in seconds. Battery changes slowly so 60 s is adequate. |

**Example:**
```toml
[battery]
enabled = true
low_threshold_pct = 15
poll_interval_s = 120
```

---

## `[boot]` section

Controls which Claude sessions are auto-started on daemon boot.

| Field | Type | Default | Description |
|---|---|---|---|
| `auto_start` | number | `6` | Auto-start the N most recently used Claude sessions. |
| `visible` | number | `10` | Show up to N recent sessions in the dashboard with a play button. |

**Example:**
```toml
[boot]
auto_start = 3
visible = 8
```

---

## `[adb]` section

ADB wireless debugging configuration (Android only).

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | bool | `true` | Enable ADB integration. |
| `connect_script` | string | `""` | Path to a shell script that establishes wireless ADB. |
| `connect_timeout_s` | number | `45` | Timeout for the connect script in seconds. |
| `retry_interval_s` | number | `300` | Seconds between reconnect attempts. |
| `phantom_fix` | bool | `true` | Apply the Android phantom process killer workaround. |
| `boot_delay_s` | number | `15` | Seconds to wait after fresh boot before initializing ADB. |
| `scan_subnets` | string[] | `[]` | Extra IPv4 /24s (`"192.168.1.0/24"`) searched on port 5555 for a `[[adb.device]]` with a `serial` that no adb server lists. The /24s of the configured and last-known addresses are always searched. |
| `scan_interval_s` | number | `600` | Minimum seconds between those searches. |
| `device_reconnect_s` | number | `120` | Seconds between checks that reattach a `[[adb.device]]` which is missing or offline on its configured `server` (see below). `0` turns it off. |
| `soft_restart` | bool | `false` | During `operad stream`, before agents start: if the tmux server is in the running com.termux's cgroup, run `am hang --allow-restart` to soft-restart the Android framework, which leaves the sessions in an orphaned cgroup that low-memory kills of the app cannot reach. Every app restarts, the phone freezes for up to about a minute, and Wi-Fi drops briefly. Skipped when the tree is already orphaned, and at most once per 30 min per boot. See [persistence.md](persistence.md#how-the-sessions-used-to-survive). |

**Example:**
```toml
[adb]
enabled = true
connect_script = "$HOME/bin/adb-connect.sh"
connect_timeout_s = 30
retry_interval_s = 600
```

### `[[adb.device]]` — dedicated test devices

A device that drops off Wi-Fi does not appear in `adb devices` as offline: it
vanishes from the list. List the devices you expect to be attached, and the
dashboard's ADB card shows a tile for each, with a device icon and its status,
so a dropped one shows as down instead of just disappearing.

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | string | the host | Label on the tile. |
| `host` | string | required | IP or hostname, matched against the host part of the adb serial (any port), or a full serial such as `emulator-5554`. |
| `port` | number | none | adb port. Reconnect dials `host:port` (`host:5555` when unset), and the TCP probe that tells "adb detached" (port answers) from "unreachable" runs only when it is set. Leave it out for a rotating wireless-debugging port. |
| `server` | number | `5037` | adb server the device is attached to (`adb -P <server>`). Listing a non-default server starts it if it is not running. |
| `serial` | string | none | Hardware serial (`adb shell getprop ro.serialno`). Identifies the device wherever DHCP puts it, on any adb server and either subnet; `host` is then only where to look first. Recommended for every LAN device. |
| `model` | string | none | adb model (e.g. `Pixel_8_Pro`). Narrows the match when two devices share a host. |
| `icon` | string | from the model | `phone`, `phone-stylus`, `pixel`, `tablet` or `emulator`. Inferred: `Pixel*` → pixel, Samsung `SM_N*`/`SM_S9x8` → phone-stylus, `SM_P*`/`SM_T*`/`SM_X*` → tablet. |

Tile states: **online** (green); **offline** or **unauthorized** (yellow: listed
but unusable — reconnect, or accept the key prompt); **adb detached**,
**unreachable** or **not connected** (red: no server lists it). The header
shows `up/total`. Yellow and red tiles have a ↻ reconnect button.

The daemon also reconnects them by itself every `device_reconnect_s`. A device
counts as down when it is not online on *its* `server`: one that another tool
re-attached on the shared server is still dialled on the private one, since
agents address it with `adb -P <server>`. Before dialling, the reconnect
target (`host:port`, or `host:5555`) is probed over TCP, so a phone that is off
or out of range costs a 1.5 s probe and never a blocked `adb connect`. An
offline transport is disconnected first. A connect that fails although the
port answers backs off per device (interval × 2ⁿ, at most 30 min).
`unauthorized` is left alone: it needs the key prompt accepted on the phone.

**Finding moved devices.** With `serial` set, the hardware serial of every
online transport is read once (`getprop ro.serialno`, cached per connection),
so a device is recognised at whatever address it now has, and a different
phone that took over its old address is not mistaken for it. The address it
was last verified at is kept in `state.json` (`adb_hosts`) and used by the
tile, reconnects and probes. A device that no server lists and that does not
answer at that address is searched for, at most every `scan_interval_s`:
port 5555 is probed across the /24s of its configured and last-known
addresses plus `scan_subnets`; each answering host is connected and asked for
its serial, the right one stays connected on the device's server, and any
other device is disconnected again and skipped for 6 hours. Hosts some adb
server already lists are never touched. A device on a rotating
wireless-debugging port is not found this way: it must be pinned to 5555
first (the tile's **5555** button, or a cron job such as termux-tools'
`adb-pin-5555.sh`).

**Details.** Tapping a tile opens a panel with the device's IP (and the
configured one if it differs), adb serial and servers, hardware serial, model,
Android version, display size, battery level with charging state and source,
and whether the screen is on, off or dozing. It is read live
(`GET /api/adb/device/:name`) every 10 s while open. The hardware serial is
masked until **show** is tapped. **rename** gives the tile a display name
(kept in `state.json`; the `name` in the config stays the key). Sessions have
the same **rename** button at the top of their expanded row.

**Who is using it.** Agents sharing the test devices check them OUT and back
IN by appending lines to `/sdcard/agent-sharing.md` on the device (table rows
`| OUT | holder | 2026-12-22 08:50 EST | note |` or log lines
`- 2026-12-18T12:17:43Z OUT holder until <ISO>: note`). operad reads the file
of each online device at most once a minute; a tile with an open checkout
shows **in use**, and the panel's *In use* row names the holder, since when
and the note. A checkout past its `until`, or 12 h old without one, is shown
as stale instead of in use.

**Amber tiles.** A device online only through another adb server — typically
attached to the shared 5037 but not to its own `server` (5038) — is amber
("shared only"): tools that use its server cannot reach it. ↻ connects it on
its own server; the auto-reconnect loop does the same.

A device that is online on a rotating wireless-debugging port (anything but
5555) shows a **5555** button instead. It runs `adb -s <serial> tcpip 5555`,
connects `host:5555` and drops the old serial, so later reconnects find it on
a fixed port. adb on that device drops for a few seconds while adbd restarts,
and the pin lasts until the device reboots (keeping it across reboots needs
root: `setprop persist.adb.tcp.port 5555`).

```toml
[adb]
scan_subnets = ["192.168.0.0/24", "192.168.1.0/24"]

[[adb.device]]
name = "Pixel 11 Pro"
serial = "0A1B2C3D4E5F6G"
host = "192.168.0.168"
port = 5555
server = 5038

[[adb.device]]
name = "Tab S6 Lite"      # wireless-debugging port rotates: no port
host = "192.168.0.28"
server = 5038
```

---

## `[telemetry_sink]` section

Optional telemetry interception server. Captures requests from embedded WebViews.

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | bool | `false` | Enable the telemetry sink. |
| `port` | number | `18971` | Port to listen on. |
| `max_body_bytes` | number | `4096` | Max request body bytes to read per capture. |
| `ring_buffer_size` | number | `500` | In-memory ring buffer size for recent records. |
| `rotate_at_bytes` | number | `10485760` | Rotate the JSONL log file at this size (default 10 MB). |

---

## `[health_defaults]` section

Default health check configs by session type. Each sub-section (`claude`, `daemon`, `service`) can
override the built-in defaults.

```toml
[health_defaults.claude]
check = "tmux_alive"
unhealthy_threshold = 2
interval_s = 60

[health_defaults.service]
check = "http"
url = "http://localhost:3000/health"
unhealthy_threshold = 3
```

---

## `[[agent]]` sections (opt-in)

Agent definitions for the agentic layer. All 4 built-in agents default to `enabled = false`.
User-defined agents can be added here or via the REST API / dashboard.

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | string | — | Kebab-case identifier (`[a-z0-9-]+`). Must be unique. |
| `description` | string | — | Natural language description used by the SDK to decide when to spawn. |
| `prompt` | string | — | System prompt text, or a path to a `.md` file. |
| `enabled` | bool | `true` | Whether this agent is active. |
| `model` | string | (default) | Model alias (`sonnet`, `opus`, `haiku`) or full model ID. |
| `max_turns` | number | — | Maximum API round-trips per run. |
| `background` | bool | — | Fire-and-forget mode (no response waited for). |
| `tools` | string[] | — | Allowed tools (inherits all if omitted). |
| `disallowed_tools` | string[] | — | Blocked tools. |
| `effort` | enum | — | Reasoning effort: `low`, `medium`, `high`, `max`. |
| `permission_mode` | enum | — | Tool permission mode: `auto`, `manual`. |
| `max_budget_usd` | number | — | Max USD spend per standalone run. |
| `autonomy_level` | enum | `observe` | Tool auto-approval scope. One of: `observe`, `suggest`, `supervised`, `trusted`, `autonomous`. |
| `allowed_tool_categories` | string[] | all | Tool categories: `observe`, `analyze`, `mutate`, `communicate`, `orchestrate`. |
| `max_tool_calls_per_run` | number | — | Budget guardrail on tool calls per run. |

**Example:**
```toml
[[agent]]
name = "code-reviewer"
description = "Reviews code changes and suggests improvements"
prompt = "You are a careful code reviewer..."
enabled = true
model = "sonnet"
max_turns = 20
autonomy_level = "observe"
allowed_tool_categories = ["observe", "analyze"]
```

---

## `[[tool]]` sections (opt-in)

User-defined shell tools available to agents. These supplement the built-in tool registry.

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Tool identifier. |
| `description` | string | yes | What the tool does (shown to agents). |
| `category` | enum | no (`analyze`) | Tool category: `observe`, `analyze`, `mutate`, `communicate`, `orchestrate`. |
| `command` | string | yes | Shell command to execute. Use `{param_name}` for parameter substitution. |
| `timeout_ms` | number | no | Execution timeout in milliseconds. |

### `[[tool.params]]`

Parameter definitions for the tool command.

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Parameter name (used in `{name}` substitution). |
| `type` | string | no | Parameter type hint (`string`, `number`, etc.). |
| `required` | bool | no | Whether the parameter is required. |
| `description` | string | no | Description of the parameter. |

**Example:**
```toml
[[tool]]
name = "git-log"
description = "Show recent git commits for a repository"
category = "observe"
command = "git -C {path} log --oneline -{count}"

[[tool.params]]
name = "path"
type = "string"
required = true
description = "Repository path"

[[tool.params]]
name = "count"
type = "number"
description = "Number of commits (default 10)"
```

---

## `[[workflow]]` sections (opt-in)

Define DAG task pipelines. Each workflow has a name and one or more `[[workflow.task]]` entries; each task can declare `needs` (upstream task ids) and `on` (gating semantics for ALL its incoming edges — `success` default, `error`, or `always`). The engine compiles this into a `{nodes, edges}` graph, rejects cycles, and executes via Kahn's topological order.

Boot-time upserts make config-defined workflows immediately runnable via `POST /api/workflows/<name>/run`. User-created workflows (POSTed at runtime) persist alongside.

```toml
[[workflow]]
name = "nightly-build"
enabled = true  # optional; default true

  [[workflow.task]]
  id = "pull"
  command = "git pull --ff-only"
  cwd = "$HOME/project"

  [[workflow.task]]
  id = "install"
  command = "bun install --frozen-lockfile"
  needs = ["pull"]
  timeout_s = 300

  [[workflow.task]]
  id = "build"
  command = "bun run build"
  needs = ["install"]

  [[workflow.task]]
  id = "alert"
  command = "echo 'build broken' | tee /tmp/alert"
  needs = ["build"]
  on = "error"   # runs only if `build` failed
```

Per-task fields:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Unique within the workflow. Referenced by other tasks' `needs`. |
| `command` | string | yes | Shell command (runs under `sh -c`). |
| `cwd` | string | no | Working directory. No `$VAR` expansion at runtime — pass absolute paths. |
| `timeout_s` | number | no | Hard-kill after this many seconds. Default 600. |
| `needs` | string[] | no | Upstream task ids — each becomes an incoming edge. |
| `on` | string | no | Edge gating: `success` (default), `error`, or `always`. |

Skip propagation: when a task fails and a downstream `on = "success"` edge is blocked, the dependent task is marked `skipped`. Subsequent edges that depend on the skipped task are also blocked unless `on = "always"` rescues them. A task runs as soon as **any** of its incoming edges fires (OR semantics across multiple `needs`).

---

## Config Validation

The daemon validates the config on startup:

- Session names must match `[a-z0-9-]+` and be unique.
- `path` is required for `claude` and `daemon` session types.
- `command` is required for `service` session types.
- `depends_on` entries must reference existing session names.
- `process_budget` must be ≥ enabled sessions + 5.

Validation errors print actionable fix instructions and exit with code 1.
Run `operad doctor` for a broader diagnostic beyond config validation.

---

## Full Example

```toml
[operad]
dashboard_port = 18970
health_interval_s = 60
wake_lock_policy = "active_sessions"
quota_weekly_tokens = 2000000
quota_warning_pct = 75

[battery]
enabled = true
low_threshold_pct = 10

[boot]
auto_start = 4
visible = 8

[[session]]
name = "main-project"
type = "claude"
path = "$HOME/git/my-project"
priority = 1
auto_go = false
enabled = true
max_restarts = 3

[session.env]
NODE_ENV = "development"

[[session]]
name = "api-server"
type = "service"
command = "bun run dev"
path = "$HOME/git/my-project"
priority = 2
depends_on = ["main-project"]

[session.health]
check = "http"
url = "http://localhost:3000/health"
unhealthy_threshold = 3
interval_s = 30
```
