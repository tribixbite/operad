# operad API Reference

> **Stability:** This API is frozen as of v0.3.x. Breaking changes require a major version bump.

## REST API

### Authentication

Every `/api/*` route requires the dashboard token. The daemon binds
`127.0.0.1` by default; `[operad] bind` opts into wider exposure and the token
is required either way.

```sh
operad token                       # prints the URL, the bare token, and the header form
curl -H "Authorization: Bearer $TOKEN" http://localhost:18970/api/status
```

Browsers use the one-time handshake instead: opening
`http://host:18970/?token=<token>` exchanges it for an `HttpOnly;
SameSite=Strict` cookie and redirects to a clean URL.

`EventSource` and browser `WebSocket` cannot set headers, so `?token=<token>`
is also accepted on `/api/*`. The WebSocket upgrade is gated identically; an
unauthenticated upgrade is refused with `401`.

A request may carry the token in more than one place (say a stale
`Authorization` header from a proxy alongside a good cookie). All of them are
tried; the request is authorised if any matches.

**Origin check.** `SameSite=Strict` is not sufficient on its own here, and
until 0.5.1 this document claimed otherwise. Cookies are not port-scoped, and
per RFC 6265bis the "site" for `localhost` or a bare IP excludes the port — so
a page on `http://localhost:3000`, i.e. any other dev server you happen to be
running, is same-site with the dashboard and the browser attaches the cookie.
Requests authenticated **by cookie** are therefore also checked against the
`Origin` header: it must match the authority the request arrived on (port
included) or appear in `[operad] allowed_origins`. Requests authenticated by
`Authorization: Bearer` or `?token=` are not origin-checked, because a
cross-origin page cannot read the token in the first place. A request with no
`Origin` at all — curl, the CLI — is allowed; it has no ambient cookie to
abuse.

If you serve the dashboard from a separate dev server (`bun run dev` in
`dashboard/`), add its origin to `allowed_origins` or the proxied API calls
will 401.

Unauthenticated requests get `401` with `WWW-Authenticate: Bearer`. Static
dashboard assets are served without auth — they are public code, and the
handshake requires the page to load first. Everything that exposes data or
performs an action is under `/api`.

The token lives in `<state_dir>/dashboard-token` (mode 0600), not in
`operad.toml` — configs get pasted into issues and committed to dotfile repos.
`OPERAD_DASHBOARD_TOKEN` overrides it for containers and CI. It is deliberately
not written to the log; use `operad token` to retrieve it.

CORS: no `Access-Control-Allow-Origin` header is emitted unless the request's
origin is in `[operad] allowed_origins`. Same-origin needs none.



Base URL: `http://localhost:18970` (port configurable via `dashboard_port` in `operad.toml`)

All requests and responses use `application/json`.
Body size limit: 1 MB. Request body timeout: 10 s. Request bodies are read for
`POST`, `PUT`, `PATCH` and `DELETE`.

### Conventions

**`?limit=`** — where a route accepts it, the value must be a positive
integer; it is floored and capped at 1000. Anything else (non-numeric,
negative, zero, infinite) falls back to the route's default rather than
silently returning the whole collection. `days`, `goal_id`, `from` and `to`
are validated the same way.

**Error responses** — `4xx` bodies carry a specific `{ "error": … }`. A `500`
returns a generic message; the detail, including any stack, goes to the daemon
log. Malformed percent-encoding in a path segment is a `400`, not a `500`.

---

### Sessions

#### `GET /api/status`
Returns status for all sessions (or a single named session).

Query: `?name=<sessionName>` (optional — omit for all sessions).

Response: `{ sessions: SessionState[], daemon_start, boot_complete, adb_fixed, memory, battery, switchboard }`

#### `POST /api/start/:name`
Start a stopped or failed session.

#### `POST /api/stop/:name`
Gracefully stop a running session.

#### `POST /api/restart/:name`
Restart a session (stop + start).

#### `POST /api/go/:name`
Send the literal text `go` to a session's tmux pane (triggers Claude to proceed).

#### `POST /api/send/:name`
Send arbitrary text to a session's tmux pane.

Body: `{ "text": "string" }`

#### `POST /api/suspend/:name`
Freeze a session with SIGSTOP (zero CPU, pages may be swapped).

#### `POST /api/resume/:name`
Unfreeze a SIGSTOP'd session.

#### `POST /api/unfreeze/:name`
Make a session that ignores keys take them again, whatever its `suspended`
flag says: SIGCONT every stopped (state `T`) process in its panes' trees,
take panes out of copy/view mode, re-enable disabled pane input, then clear
the suspended flags. The response names what was found; if nothing was, the
program itself is busy or waiting.

#### `POST /api/suspend-others/:name`
Suspend all sessions except `:name`.

#### `POST /api/suspend-all`
Suspend every running session.

#### `POST /api/resume-all`
Resume all suspended sessions.

#### `POST /api/tab/:name`
Open a Termux tab attached to the named session and bring Termux to the foreground (Android only).

#### `GET /api/recent`
Returns the 20 most recently accessed sessions (from the session registry).

#### `POST /api/open/:name`
Open a session from a filesystem path.

Body: `{ "path": "string", "auto_go": bool, "priority": number }` — body is optional; `:name` is the
path or alias used to look up the session.

#### `POST /api/close/:name`
Remove a dynamically opened session from the registry.

#### `POST /api/register`
Scan for git repos under a path and register them as sessions.

Body (optional): `{ "path": "string" }` — defaults to current directory or home.

#### `POST /api/clone`
Clone a git repo and open the resulting session.

Body: `{ "url": "string", "name": "string" (optional) }`

#### `POST /api/create/:name`
Create an empty project directory and register it as a new session.

---

### Scripts

#### `GET /api/scripts/:name`
List available scripts for a session (`.sh` files in root and `scripts/`, plus `package.json` scripts).

#### `POST /api/run-script/:name`
Run a script or ad-hoc command inside a session.

Body: `{ "command": "string" }` or `{ "script": "string", "source": "root|scripts|package.json|saved" }`

#### `POST /api/save-script/:name`
Save an ad-hoc command as a reusable script (stored in `.tmx-scripts/` inside the session path).

Body: `{ "name": "string", "command": "string" }`

#### `POST /api/run-build/:name`
Launch `build-on-termux.sh` from the session's project directory in a new Termux tab.

---

### Workflows

Workflows are DAGs of shell tasks with conditional edges. Each workflow has a unique name; runs are persisted with per-node status.

#### `GET /api/workflows`
List all workflows (config-defined + user-created). Returns `[{ id, name, spec, enabled, created_by }]`.

#### `GET /api/workflows/:name`
Fetch a single workflow by name. 404 if missing.

#### `POST /api/workflows`
Upsert a workflow.

Body: `{ "name": "string", "spec": { "nodes": [...], "edges": [...] } }`

Node shape: `{ "id": "string", "type": "task" | "noop", "command"?: "string", "cwd"?: "string", "env"?: { ... }, "timeout_s"?: 600 }`.
Edge shape: `{ "from": "id", "to": "id", "on"?: "success" | "error" | "always" }`. Default `on = "success"`.

Returns `{ id }`. 400 on cycle / dangling edge / duplicate node id.

#### `DELETE /api/workflows/:name`
Delete a workflow + cascade its run history. Returns `{ deleted: boolean }`.

#### `PATCH /api/workflows/:name`
Toggle the enabled flag.

Body: `{ "enabled": boolean }`

#### `POST /api/workflows/:name/run`
Execute a workflow synchronously. Returns the full `WorkflowRunResult`: `{ run_id, workflow_name, status, message, nodes: { <id>: { status, exit_code?, output?, error? } }, started_at, finished_at }`. `status` is `success` | `failed` | `cancelled`.

#### `GET /api/workflows/:name/runs`
Recent runs for a workflow, newest first (default limit 20). Returns `[{ id, workflow_id, workflow_name, status, started_at, finished_at, message }]`.

---

### System

#### `GET /api/status`
See Sessions above — also includes system-level fields (`memory`, `battery`, `switchboard`).

#### `GET /api/memory`
Returns a `SystemMemorySnapshot`: `{ total_mb, available_mb, swap_total_mb, swap_free_mb, pressure, used_pct }`.

#### `GET /api/health`
Returns the last health check result for all sessions.

Response: `HealthResult[]` where each entry has `{ session, healthy, message, duration_ms }`.

#### `GET /api/logs[/:sessionName]`
Return the last 100 structured log entries, optionally filtered to a session.

Response: `LogEntry[]` — each entry has `{ ts, level, msg, session?, ...meta }`.

#### `GET /api/telemetry`
Return recent telemetry sink records (requires `telemetry_sink.enabled = true`).

Query: `?sdk=<sdk>` (filter by SDK), `?limit=100`.

Response: `{ records: TelemetryRecord[], stats: TelemetryStats }`.

#### `GET /api/config`
Returns IPC `config` response — the sanitized (no secrets) parsed config. TBD shape.

---

### Token Quota

> **Two sources, and they disagree by design.** `/api/quota`,
> `/api/tokens-daily` and `/api/tokens-window` read the `costs` SQLite table,
> which **only the agent/SDK path writes** — on an install that runs no agents
> they legitimately return zeros. `/api/token-usage` and `/api/tokens` derive
> from the Claude Code JSONL transcripts instead, so they report real usage on
> any install. The dashboard's Tokens panel uses `/api/token-usage` for that
> reason.

> **Costs are estimates, not bills.** Every `cost_usd` is list API pricing for
> the model that produced the tokens, including the cache multipliers
> (0.1x input for a read, 1.25x for a 5-minute write, 2x for a 1-hour write).
> Tokens from a model with no published rate are excluded from `cost_usd` and
> reported in `unpriced_tokens` / `unpriced_models` — a non-zero
> `unpriced_tokens` means the cost shown is incomplete.

#### `GET /api/token-usage`
Range-scoped token summary derived from the Claude Code JSONL transcripts.
Backs the dashboard's Tokens panel.

Query:
- `?range=all|week|day` — default `all`; anything else falls back to `all`.
- `?scope=all|live` — which projects to include. Default `all`: **every**
  project directory under `~/.claude/projects`, whether or not it has a running
  session. `live` restricts it to projects with a non-stopped session, which is
  what this endpoint used to do unconditionally — a range labelled "all time"
  that dropped a project the moment its session stopped did not mean that. An
  unrecognised value falls back to the default.

Each project's real path is recovered from the `cwd` its transcripts record.
`manglePath` is lossy (`git/a-b` and `git/a/b` mangle identically), so a
directory whose path cannot be recovered is skipped rather than guessed at.

`sessions` includes the turns of any **subagents** a session dispatched, folded
into that session's row: subagent transcripts live under
`<session-id>/subagents/**` (workflow runs nest another level, under
`subagents/workflows/wf_<id>/`), are billed separately, and appear in no parent
transcript. A subagent gets its own row only when its parent transcript is gone,
so its tokens are still counted.

`daily` is **zero-filled** across the covered span — every calendar day between
the first and last day that recorded usage is present, with silent days
reporting zeros. Only days with activity used to produce a bucket, which made
the dashboard's chart compress its gaps and read as N consecutive days. Leading
and trailing silence is still trimmed, so the series never extends beyond what
was recorded.

Response (`TokenRangeSummary`):

```json
{
  "range": "week",
  "since": "2026-08-15T00:00:00.000Z",
  "totals": {
    "input_tokens": 0, "output_tokens": 0,
    "cache_read_tokens": 0, "cache_creation_tokens": 0,
    "total_tokens": 0, "turns": 0,
    "cost_usd": 0, "unpriced_tokens": 0, "unpriced_models": []
  },
  "projects": [{ "name": "...", "path": "...", "totals": {}, "sessions": [] }],
  "daily": [{ "date": "2026-08-21", "total_tokens": 0, "cost_usd": 0 }],
  "generated_at": "2026-08-22T00:00:00.000Z",
  "scan_ms": 2
}
```

`since` is null for `range=all`. `scan_ms` is the wall-clock cost of the scan;
it is ~0 on a cache hit, because the scanner reads only bytes appended since
the previous call.

#### `GET /api/quota`
Returns current quota status including weekly token usage, velocity, and projected total.

Requires `quota_weekly_tokens` to be configured; otherwise returns zeros.

Response: `{ weekly_pct, weekly_tokens, weekly_limit, velocity, projected_total, top_sessions[] }`

#### `GET /api/tokens-daily`
Per-day token breakdown.

Query: `?days=14` (default 14).

Response: `Array<{ date: string, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens }>`

#### `GET /api/tokens-window`
Tokens consumed in the current rolling window (size = `quota_window_hours`).

Response: Same shape as tokens-daily, single entry for the window.

#### `GET /api/tokens[/:name]`
Token usage from Claude JSONL files.

- `GET /api/tokens` — aggregate over all running Claude sessions.
- `GET /api/tokens/:name` — single session.

Response: `ProjectTokenUsage` or `ProjectTokenUsage[]`. Per-session totals
carry `cost_usd`, `unpriced_tokens` and `unpriced_models` as described above.

The aggregate is **one entry per project directory, not per session**. The
scan reads a directory's whole JSONL corpus, and several sessions routinely
share one directory, so a per-session list repeated identical transcripts and
inflated the totals. `name` is therefore the directory's own name; `path` is
unique across the array, which is what `/api/token-usage` and the dashboard's
keyed lists rely on. `GET /api/tokens/:name` is an explicit lookup and still
reports the session name it was asked about.

Query: `?scope=all|live` — as on `/api/token-usage`, but defaulting to `live`,
since this endpoint is defined as the aggregate over running sessions. Subagent
turns are included either way.

#### `GET /api/costs`
Aggregate costs (legacy compatibility endpoint, now token-centric).

Variants: `/api/costs/daily?days=30`, `/api/costs/per-session`, `/api/costs/:sessionName`.

#### `GET /api/cost-timeline`
Daily token/cost timeline across all sessions.

Query: `?days=14`.

---

### Conversations & History

#### `GET /api/conversation/:name`
Paginated Claude JSONL conversation viewer.

Query: `?before=<uuid>`, `?limit=20` (clamped to 1–200), `?session_id=<uuid>`,
`?around=<uuid>`, `?path=<project>`.

`around` returns the window of entries containing that uuid instead of the
newest page — used to open a historical prompt at its own position. `path`
addresses a project directly, so history is readable without a live session.

Response: `ConversationPage` with `entries`, `oldest_uuid`, `has_more`,
`session_id`, `session_list`. Plus, when relevant:
`requested_session_missing` (the asked-for `session_id` is not on disk, so the
newest conversation is being served instead), `anchor_uuid` (the page is the
window around this entry) and `anchor_missing` (`around` was not found in the
file).

#### `GET /api/prompt-locate`
Resolve which conversation — and which entry in it — a prompt from the library
came from. `~/.claude/history.jsonl` records a `sessionId` only on newer
entries, and the transcript it names may since have been deleted by Claude
Code's retention sweep, so the answer is derived from what is on disk.

Query: `?path=<project>` (required), `?ts=<epoch-ms>`, `?text=<prompt>`,
`?session_id=<uuid>`. One of `ts` or `session_id` is required.

Response: `{ located: true, session_id, uuid, timestamp }`, or
`{ located: false, reason: "no-transcripts" | "not-found" }`.

#### `GET /api/timeline/:name`
Session event timeline merging trace log and Claude JSONL events.

Query: `?since=<iso>`, `?limit=100`.

#### `GET /api/prompts`
Search/list prompt history extracted from Claude JSONL files.

Query: `?q=`, `?starred=true`, `?project=`, `?limit=50`, `?offset=0`.

#### `GET /api/prompts/projects`
Unique project paths for the prompt filter dropdown.

#### `POST /api/prompts/:id/star`
Star a prompt by its UUID.

#### `DELETE /api/prompts/:id/star`
Unstar a prompt.

#### `GET /api/notifications`
Recent Claude session notifications (tool approvals, permission requests, etc.).

Query: `?limit=50`, `?since=<iso>`.

---

### Customization

Aggregates all user- and project-level customization a user has installed
across the Claude Code / Codex / OpenCode ecosystem — hooks, skills, plans,
slash commands, subagent markdown, memories, `CLAUDE.md`, `AGENTS.md`, MCP
servers, plugins, and marketplace data.

#### `GET /api/customization[/:projectPath]`

Returns user-level + optionally project-scoped customization for a single
project. When `projectPath` is supplied (URL-encoded), project-level sources
from `<projectPath>/.claude/…` and `<projectPath>/{CLAUDE,AGENTS}.md` are
merged in.

Response body (shape):

```json
{
  "ok": true,
  "data": {
    "mcpServers": [...],
    "plugins": [...],
    "skills":       [ { "name", "path", "scope": "user"|"project"|"builtin",
                        "source", "agents": ["Claude Code"|"Codex"|"agy", ...] } ],
    "plans":        [ { "name", "path", "scope" } ],
    "commands":     [ { "name", "path", "scope" } ],   // .claude/commands/*.md
    "agentsMd":     [ { "name", "path", "scope" } ],   // .claude/agents/*.md
    "memories":     [ { "name", "path", "scope" } ],   // .claude/memories/*.md
    "claudeMds":    [ { "label", "path", "scope" } ],  // CLAUDE.md everywhere
    "agentsMdFiles":[ { "label", "path", "scope",
                        "consumers": ["Claude Code","Codex","OpenCode"] } ],
    "hooks":        [ { "event", "matcher", "type", "command", "timeout?",
                        "scope": "user"|"project" } ],
    "marketplace": { "sources": [...], "available": [...] },
    "projectPath": "string?"
  }
}
```

Scopes are `"user"` (from `~/.claude/…` or `$HOME/AGENTS.md`) or
`"project"` (from `<projectPath>/.claude/…` or `<projectPath>/AGENTS.md`).

#### `GET /api/customization/all-projects`

Returns customization across **every** known project — enumerated from
`~/.claude/history.jsonl`. Projects are included only if they contribute at
least one entry.

Response shape:

```json
{
  "ok": true,
  "data": {
    "user": {
      "hooks": [...], "skills": [...], "plans": [...],
      "commands": [...], "agentsMd": [...], "memories": [...],
      "claudeMds": [...], "agentsMdFiles": [...]
    },
    "projects": [
      {
        "path": "/abs/project",
        "name": "project-basename",
        "hooks": [...], "skills": [...], "plans": [...],
        "commands": [...], "agentsMd": [...], "memories": [...],
        "claudeMd":     { "path": "..." }?,        // optional, single file
        "agentsMdFile": { "path": "...", "consumers": [...] }?
      }
    ]
  }
}
```

#### `GET /api/customization-file/:path`
Read any allowed customization file by its filesystem path (URL-encoded). Allowed paths:
- Anything under `~/.claude/`
- `<project>/CLAUDE.md`, `<project>/AGENTS.md`, `<project>/.claude/**` for known projects
- `$HOME/AGENTS.md`

#### `POST /api/customization-file`
Write a file.

Body: `{ "path": "string", "content": "string" }`

Paths must satisfy the same allowlist as the GET variant.

#### `GET /api/env`

Host facts the dashboard needs for display: `home`, `platform`, `path_sep`.
Exists because several panels shorten absolute paths to `~/…` and previously
hardcoded the Termux home, so every path rendered in full on other platforms.

#### `POST /api/agents/<name>/restore`

Restore an agent from a snapshot. Body: `{ file?, options? }` — `file` defaults
to the newest and must be one of `GET /api/agents/<name>/snapshots`, which is
what prevents a traversal. The import is pinned to the agent in the URL.

#### `GET /api/skills/search?q=&provider=&limit=`

Discover installable skills across providers. Only `mcp-official` and
`operad-curated` have an index; `git+url` and `claude-marketplace` return
nothing. A provider that fails contributes to `errors[]` rather than failing
the whole search.

#### `GET /api/customization/export[?project=<path>]`

Build a complete, **re-importable** environment bundle for migrating a machine.

Unlike the dashboard's per-section `⤓` downloads (which emit file *paths* and
metadata only), this payload carries actual document **content** plus plugin
marketplace **sources**, so it restores on a machine that has never seen these
files.

Collected: `skills`, `commands`, `agents`, `plans`, `memories` (both the flat
`foo.md` and directory `foo/SKILL.md` layouts, following symlinks), plus
`known_marketplaces.json` sources, installed plugins, and MCP server entries.

```json
{
  "kind": "operad-customization-bundle",
  "format_version": 1,
  "meta": { "exported_at": "ISO", "exported_from": "hostname", "operad_version": "0.4.8" },
  "documents":   [ { "collection": "skills", "scope": "user", "rel_path": "foo/SKILL.md", "content": "..." } ],
  "marketplaces":[ { "name": "claude-plugins-official", "source": { "source": "github", "repo": "anthropics/..." } } ],
  "plugins":     [ { "id": "sp@official", "name", "marketplace", "version", "enabled", "scope" } ],
  "mcp_servers": [ { "name", "scope", "command", "args", "env", "disabled" } ]
}
```

#### `POST /api/customization/import`

Apply a previously exported bundle to this machine.

Body: `{ "bundle": <bundle>, "options": { ... } }` (a bare bundle body is also
accepted).

| Option | Default | Meaning |
|---|---|---|
| `dry_run` | `false` | Report what would happen; touch no files |
| `overwrite` | `false` | Replace existing files instead of skipping them |
| `collections` | all | Restrict to e.g. `["skills","commands"]` |
| `include_plugins` | `true` | Register marketplaces + `enabledPlugins` |
| `include_mcp` | `false` | Merge MCP servers into `~/.claude.json` |
| `project_path` | — | Target for `scope: "project"` documents |

Response is a per-item report — individual rejects never fail the request:

```json
{
  "written": ["/home/u/.claude/skills/foo/SKILL.md"],
  "skipped": [ { "path": "../../evil.md", "reason": "unsafe path (traversal or absolute path rejected)" } ],
  "marketplaces_added": ["claude-plugins-official"],
  "plugins_enabled": ["superpowers@claude-plugins-official"],
  "mcp_servers_added": [],
  "warnings": ["..."]
}
```

Only documents are imported, mirroring what export emits: a `rel_path` whose
file name is not `.md` / `.markdown` / `.txt`, or that has any dot-prefixed
segment (`.git/…`, `.env`, `.hidden.md`), is skipped with reason
`not a document (…)`.

**What import does not do:** it never clones plugin repositories or runs an
installer. It registers the marketplace source and marks the plugin enabled;
Claude Code materialises the plugin on next launch. Fabricating
`installed_plugins.json` entries pointing at install paths that don't exist on
the target machine would leave Claude Code with a broken plugin table.

**Secrets:** exports redact secret-looking MCP env values to `"***"`. Import
drops any value equal to `"***"` (with a warning) rather than writing a
plausible-looking but broken credential. Re-enter those by hand.

**Path safety:** every `rel_path` is validated before use — traversal (`..`),
absolute paths, Windows drive prefixes, control characters and trailing
dot/space components are refused. Bundles are untrusted input.

#### AGENTS.md cross-tool compat

`AGENTS.md` is the emerging cross-tool standard ([agents.md](https://agents.md)) read by Claude Code, Codex, OpenCode, and others. operad surfaces it as a distinct `agentsMdFiles[]` array rather than lumping it with `CLAUDE.md`, and each entry carries a `consumers` list so the UI can indicate which tools will pick it up.

#### `GET /api/agent-settings` · `POST /api/agent-settings`

Agent settings worth seeing at a glance. `GET` returns:

```json
{
  "claude": {
    "path": "~/.claude/settings.json",
    "parseError": "only when the file does not parse",
    "settings": [ { "key": "cleanupPeriodDays", "label", "description", "type": "int",
                    "default": 30, "value": 365, "isSet": true, "appliesOn", "editable": true }, ... ],
    "retention": { "sessions", "projects", "periodDays", "overdue",
                   "oldest": { "path", "modified", "deletesAt" } }
  },
  "codex": { "path": "~/.codex/config.toml", "settings": [ ... "editable": false ] }
}
```

`retention` applies `cleanupPeriodDays` (default 30) to the top-level session
transcripts under `~/.claude/projects/`: `overdue` counts the ones Claude Code
deletes at its next start.

`POST` takes `{ "key", "value" }` and writes one Claude Code key; `value: null`
removes it so the default applies. Only these keys are accepted:
`cleanupPeriodDays` (whole number ≥ 1), `permissions.defaultMode`,
`effortLevel`, `alwaysThinkingEnabled`, `model`. Every other key in the file is
kept, and a file that does not parse is left alone (400). Codex values are
read-only.

---

### Git & Files

#### `GET /api/git/:name`
Git repo metadata for a session (branch, commit hash, remote, dirty status).

#### `GET /api/files/:name`
File tree for a session's project directory.

Query: `?path=<subdir>` (optional sub-directory).

#### `GET /api/file-content/:name`
Read a file from a session's project directory.

Query: `?path=<relative-path>` (required).

#### `POST /api/branch/:name`
Create a branched (resumed) session from an existing session ID.

Body: `{ "session_id": "string" }`

---

### MCP Servers

#### `GET /api/mcp`
List all MCP servers from `~/.claude.json` (`mcpServers`), with `enabled`
derived from `disabledMcpServers` in `~/.claude/settings.json`.

Response: `{ servers: [{ name, command, args, env, enabled, source }] }`.
Missing files read as empty. When either file exists but is unreadable, not
valid JSON, not a JSON object, or holds a wrong-shaped `mcpServers` /
`disabledMcpServers`, the response is `409` with
`{ "error": string, "file": "<absolute path of the broken file>" }`, so a
broken config is never shown as "no servers configured".

#### `POST /api/mcp`
Add a new MCP server.

Body: `{ "name": "string", "command": "string", "args": [], "env": {} }`

#### `PUT /api/mcp/:name`
Update an MCP server.

Body: `{ "command"?: string, "args"?: [], "env"?: {} }`

#### `DELETE /api/mcp/:name`
Remove an MCP server.

#### `POST /api/mcp/:name/toggle`
Enable or disable an MCP server.

All four write routes are read-modify-write of `~/.claude.json` (toggle:
`~/.claude/settings.json`) and write atomically (temp file + rename). When the
existing file is unreadable, not valid JSON, or not a JSON object, they answer
`409` with `{ error, file }` (same shape as `GET /api/mcp`) and leave the file
untouched rather than replacing it.

---

### Switchboard

The switchboard controls which autonomous subsystems are active. Persisted across daemon restarts.

#### `GET /api/switchboard`
Returns current `Switchboard` state: `{ all, sdkBridge, cognitive, oodaAutoTrigger, memoryInjection, mindMeld, agents: Record<string,bool> }`

#### `PUT /api/switchboard`
Partial patch — only specified fields are updated.

Body: a JSON object holding any subset of `Switchboard` fields. The boolean
fields must be real booleans (`"false"` is rejected), and `agents` must be an
object of booleans. A body that is not an object, or holds any unknown key or
wrong-typed value, is refused whole with `400` and nothing is applied. (The WS
`switchboard_update` message uses the same whitelist but applies the valid
fields and drops the rest.)

---

### Agents (opt-in)

Agentic features require `cognitive = true` or individual agent `enabled = true` on the switchboard.

#### `GET /api/agents`
List all agent definitions (builtin + user-defined).

#### `POST /api/agents`
Create a user-level agent.

Body: `AgentConfig` fields (see `docs/config.md`).

#### `GET /api/agents/:name`
Get a single agent by name.

#### `PUT /api/agents/:name`
Update agent fields.

#### `DELETE /api/agents/:name`
Delete a user-level agent (403 for builtins).

#### `POST /api/agents/:name/toggle`
Enable or disable an agent.

#### `POST /api/agents/:name/run`
Trigger a standalone agent run (non-blocking — result streamed via WebSocket).

Body (optional): `{ "prompt": "string" }`

Returns `202 Accepted`.

#### `GET /api/agents/:name/learnings`
Accumulated knowledge for an agent.

Query: `?category=<string>`, `?limit=20`.

#### `GET /api/agents/:name/personality`
Current personality snapshot.

Sub-routes: `/personality/history?trait=X`, `/personality/drift`.

#### `GET /api/agents/:name/strategy-history`
Strategy version history.

Query: `?limit=20`.

#### `GET /api/agents/runs`
Agent run history.

Query: `?agent=<name>`, `?limit=50`.

#### `GET /api/agents/costs`
Per-agent cost summary.

#### `GET /api/agents/:name/export`
Export agent state bundle (learnings, personality, strategy).

Query: `?template=1` for a template with placeholders.

#### `POST /api/agents/:name/import`
Import a state bundle.

Body: `{ "bundle": AgentStateBundle, "options"?: ImportOptions }`

#### `GET /api/agents/:name/snapshots`
List available daily snapshots.

#### `POST /api/agents/:name/snapshot`
Create a snapshot immediately.

---

### Agent Chat

#### `GET /api/agent-chat/:agentName`
Conversation history for an agent.

Query: `?limit=50`.

#### `DELETE /api/agent-chat/:agentName`
Clear conversation history.

Note: To send a message use the WebSocket `agent_chat` message (see WebSocket section).

---

### Agent Messages (inter-agent bus)

#### `GET /api/agent-messages`
Recent messages on the agent message bus.

Query: `?limit=50`.

#### `GET /api/agent-messages/:agent1/:agent2`
Direct conversation history between two agents.

Query: `?limit=50`.

#### `POST /api/agent-messages`
Inject a message into the agent bus.

Body: `{ "from": "string", "to": "string", "content": "string", "type"?: string }`

#### `GET /api/agent-messages/pairs`
List pairs of agents that have exchanged messages.

---

### Cognitive (OODA)

#### `GET /api/cognitive/state`
Current OODA context — assembled from sessions, memory, and goal tree.

#### `POST /api/cognitive/trigger`
Manually trigger an OODA cycle (non-blocking, 202 Accepted).

#### `GET /api/cognitive/goals`
Goal tree for the master controller.

#### `POST /api/cognitive/goals`
Create a goal manually.

Body: `{ "title": "string", "description"?: string, "priority"?: number, "parentId"?: number }`

#### `PUT /api/cognitive/goals/:id`
Update a goal's status or outcome.

Body: `{ "status"?: string, "actualOutcome"?: string, "successScore"?: number }`

#### `GET /api/cognitive/decisions`
Decision journal entries.

Query: `?limit=20`, `?agent=<name>`.

#### `GET /api/cognitive/strategy/:agent`
Current active strategy for an agent.

#### `GET /api/cognitive/messages`
Unread messages for an agent.

Query: `?agent=master-controller` (default).

#### `GET /api/cognitive/metrics`
Per-agent decision quality metrics.

Response: `[{ agent_name, total_decisions, scored_decisions, avg_score, trend }]` — `trend` (`improving` | `declining` | `stable` | `insufficient_data`) covers the agent's last 10 decisions.

---

### User Profile (Mind Meld)

#### `GET /api/profile`
List profile entries.

Query: `?category=<trait|note|style|chat_export>`, `?limit=100`.

#### `POST /api/profile/note`
Add a note or idea.

Body: `{ "content": "string", "tags"?: string[], "weight"?: number }`

#### `POST /api/profile/trait`
Add a personality trait.

Body: `{ "content": "string", "weight"?: number }`

#### `POST /api/profile/chat-export`
Ingest a chat export text (chunked and stored).

Body: `{ "content": "string", "source"?: string }`

#### `GET /api/profile/preview`
Preview the assembled profile prompt (used for mind meld injection).

#### `PUT /api/profile/:id`
Update a profile entry.

Body: `{ "content"?: string, "weight"?: number, "tags"?: string[] }`

#### `DELETE /api/profile/:id`
Delete a profile entry.

---

### Memories

#### `GET /api/memories/:projectPath`
List memories for a project.

Query: `?limit=20`.

#### `GET /api/memories/:projectPath/search`
Full-text search within a project's memories.

Query: `?q=<query>`, `?limit=10`.

#### `POST /api/memories/:projectPath`
Create a memory.

Body: `{ "category": "string", "content": "string", "sessionId"?: string }`

#### `DELETE /api/memories/:projectPath/:id`
Delete a memory by ID.

#### `POST /api/memories/decay`
Trigger memory decay across all projects (reduces weight of stale memories).

---

### Tools

#### `GET /api/tools`
List all registered tools.

Query: `?source=builtin|user|toml`, `?category=observe|analyze|mutate|communicate|orchestrate`.

#### `GET /api/tools/stats`
Per-tool execution aggregates:
`[{ tool_name, tool_category, total_calls, success_count, avg_duration_ms }]`.
`503` when the memory database is not initialized.

#### `GET /api/tools/:name`
Get a single tool definition. (`stats` is reserved for the route above.)

#### `GET /api/tools/:name/history`
Execution history for a tool.

Query: `?limit=50`.

---

### Trust & Leases

#### `GET /api/trust`
Trust scores and autonomy recommendations for all agents.

#### `GET /api/trust/:agentName`
Trust score + history + autonomy recommendation for a single agent.

#### `GET /api/leases/:agentName`
Active tool leases for an agent.

#### `POST /api/leases/:agentName`
Grant a tool lease — a temporary, optionally goal-scoped, execution-capped
permission to call one tool.

A lease **widens** what an agent may do: it lets a call through that the
agent's standing `autonomy_level` would otherwise send for approval. It never
narrows anything, and it cannot override `protected_tools` — that list is an
explicit "never without a human", and a lease is not a human. A lease's
execution budget is charged only when the lease is what allowed the call; if
the agent's own autonomy level already permitted it, nothing is spent.

```json
{ "tool": "git-commit", "max_executions": 5, "ttl_seconds": 3600, "goal_id": 12 }
```

`tool` is required. At least one of `max_executions` or `ttl_seconds` must be
given — an unbounded grant is what `autonomy_level` is for, so a lease with
neither bound is rejected with `400`.

Returns `{ "id": <leaseId>, "agent": …, "tool": … }`.

#### `DELETE /api/leases/:agentName`
Revoke all leases for an agent.

Query: `?goal_id=<number>` (optional — revoke only leases tied to a goal).

---

### Memory Consolidation

#### `GET /api/consolidation`
History of consolidation runs and timestamp of last run.

#### `POST /api/consolidation`
Trigger manual consolidation for all enabled agents.

---

### Specializations & Roundtables

#### `GET /api/specializations[/:agent]`
All agent specializations, or those for a specific agent.

#### `GET /api/roundtables`
Recent roundtable discussion messages.

Query: `?limit=20`.

#### `POST /api/roundtables`
Trigger a roundtable discussion.

Body: `{ "topic": "string", "agents": string[], "context"?: string }`

---

### Scheduling (opt-in)

Persistent schedules execute agents on a cron expression or fixed interval.

#### `GET /api/schedules[/:agent]`
List all schedules, optionally filtered by agent name.

Also accepts `?agent=<name>` query parameter.

#### `POST /api/schedules`
Create or update a schedule.

Body:
```json
{
  "agent_name": "string",
  "schedule_name": "string",
  "prompt": "string",
  "cron_expr": "string (optional)",
  "interval_minutes": "number (optional)",
  "max_budget_usd": "number (optional)"
}
```
Either `cron_expr` or `interval_minutes` is required.

`cron_expr` is a standard 5-field expression (`min hour dom month dow`)
supporting `*`, `N`, `N-M`, lists, and `/step` on `*`, a range, or a start
value (`5/10` = minutes 5, 15, …, 55). Fields are matched in the daemon's
**local time zone**, as crontab does — the runtime resolves it from `TZ`,
else the system zone. Bun on Termux does not read Android's zone setting and
falls back to UTC unless `TZ` is exported to the daemon. Out-of-range values
and malformed fields make the expression invalid.

Daylight-saving transitions follow Vixie cron / cronie. For **fixed-time**
expressions — neither the minute nor the hour field starts with `*`, e.g.
`30 2 * * *`:

- **Spring-forward:** a time skipped by the gap (02:30 when 02:00 jumps to
  03:00) fires **once, at the first valid minute after the gap** (03:00).
  Skipping it instead would silently drop a whole daily or weekly run.
- **Fall-back:** a time that occurs twice (01:30 when 02:00 falls back to
  01:00) fires **once, on its first occurrence**.

**Wildcard** expressions (`*/15 * * * *`, `*/30 2 * * *`) follow elapsed real
time: they keep their cadence through the repeated hour, and minutes that do
not exist during a spring-forward gap are skipped rather than run in a burst.

A run deferred for a transient reason (SDK busy, quota) is retried after
about 60 s, never later than the schedule's next regular slot. A pending
`next_run_at` survives daemon restarts.

#### `DELETE /api/schedules/:scheduleName`
Delete a schedule.

Query: `?agent=<agentName>` (default: `master-controller`).

#### `PATCH /api/schedules/:id`
Enable or disable a schedule by numeric ID. Enabling a disabled schedule
(including one auto-disabled after 3 consecutive failures) re-arms its next
run from now and resets its failure count.

Body: `{ "enabled": true|false }`

---

### Skill Marketplace

Enabled by default. Set `enabled = false` under `[skills]` in `operad.toml`
to hide the surface, or override per-run with `--enable-skills-preview` /
`--disable-skills-preview` on `operad daemon` / `operad stream`. When
disabled, every route below returns **503**.

#### `GET /api/skills[?provider=<id>]`
Installed skills. Providers: `git+url`, `claude-marketplace`, `mcp-official`,
`operad-curated`.

#### `GET /api/skills/events?limit=N`
Recent install/uninstall/GC events, newest first.

#### `GET /api/skills/:id`
Full manifest for one skill. `404` if unknown.

#### `POST /api/skills/install`
Body: `{ provider, locator, version?, force_take_ownership?, accept_cap_downgrade? }`
→ `201`. `409` for ownership/autonomy conflicts, `400` otherwise.

Locators are validated: only `https://`, `http://`, `ssh://`, `git://`,
`file://`, `git@host:path` and local filesystem paths are accepted. The `ext::`
transport and `-`-prefixed locators are refused — both are git argument
injection vectors. `version` is validated as a single path component before it
is used as a cache directory name.

#### `POST /api/skills/:id/uninstall`
Body: `{ force_revoke? }`. `409` on `TOOL_HAS_ACTIVE_CONSUMERS`.

#### `GET /api/tool-autonomy` · `POST /api/tool-autonomy`
Read/set per-tool autonomy buckets (`observe` → `autonomous`). POST body:
`{ tool_id, bucket }`; `409` on `AUTONOMY_CAP_VIOLATION`.

---

### Bridge (Android / CFC)

These endpoints are Android-specific and proxy to the `claude-chrome-android` bridge process.

#### `GET /api/bridge`
Check bridge health. Returns `{ status: "online"|"offline" }`.

#### `POST /api/bridge/start`
Spawn the bridge process (detached).

#### `POST /api/bridge/termux-service`
Launch the bridge via a Termux TermuxService intent (survives Termux background kill).

#### `POST /api/bridge/memory-pressure`
Simulate a Chrome memory pressure notification via CDP.

---

### SDK (Claude Code API bridge)

These endpoints control a long-lived Claude Code SDK session attached to the daemon.

#### `GET /api/sdk/status`
Returns `{ attached: bool, activeSession: string|null, busy: bool }`.

#### `POST /api/sdk/attach/:sessionName`
Attach the SDK bridge to a Claude Code session.

Body (optional): `{ "sessionId"?: string, "cwd"?: string }`

`403` when the switchboard has `all` or `sdkBridge` off — the same gate as the
WS `attach` message.

#### `POST /api/sdk/detach`
Detach the active SDK session.

#### `POST /api/sdk/prompt`
Send a prompt to the attached session (non-blocking — stream via WebSocket).

Body: `{ "prompt": "string", "effort"?: string, "thinking"?: object }`

Returns `202 Accepted`. `403` when the switchboard has `all` or `sdkBridge`
off (also enforced for the WS `prompt` message), even if a session is still
attached.

#### `POST /api/sdk/interrupt`
Interrupt the currently active SDK prompt.

#### `GET /api/sdk/sessions`
List available Claude Code JSONL sessions.

Query: `?dir=<path>`, `?limit=50`.

#### `GET /api/sdk/sessions/:id/messages`
Get messages for a specific session ID.

---

### Android / ADB

These endpoints are Android-specific.

#### `GET /api/processes`
List Android apps sorted by RSS (via ADB).

#### `POST /api/kill/:pkg`
Force-stop an Android app by package name.

#### `GET /api/autostop`
List packages registered for auto-stop on memory pressure.

#### `POST /api/autostop/:pkg`
Toggle auto-stop for a package.

#### `GET /api/adb`
`{ devices, expected }`. `devices`: what the shared adb server (5037) lists,
from `adb devices -l` — `{ serial, state, model?, product?, device?, transportId? }`.
`expected`: one entry per configured `[[adb.device]]`, matched across every
server a device is configured on — `{ name, host, configuredHost, hwSerial,
port, server, status, ownStatus, state, serial, listedPort, servers, model,
icon, reachable, label, sharing }`. `host` is where the device is now (the matched transport's host,
else its last address verified by serial, else `configuredHost`); `hwSerial`
is its `ro.serialno` as read from the device (else the configured `serial`);
`listedPort` is the port in the matched serial (null when missing or
portless); `status` is `online`, `unauthorized`, `offline` or `missing`; and
`reachable` is the TCP probe result for a missing device with a port (`null`
when not probed). `ownStatus` is the device's state on its own `server`: it
differs from `status` when the device is online only through another server
(e.g. the shared 5037 but not its 5038). `label` is the dashboard display name
(`null` when none). `sharing` is who is using the device, from its
`/sdcard/agent-sharing.md` (read with `adb shell cat` at most once a minute per
device; `null` until read): `{ state, holds, last, header, events }`, `state`
being `in-use`, `stale` (only checkouts past their `until`, or 12 h old without
one, are open), `free`, or `none` (no OUT/IN lines); `holds` are the open
checkouts `{ holder, since, until, note, stale }`.

#### `GET /api/adb/device/:name`
`{ ok, device, details }`: the device's `expected` entry, plus live
`details` when it is online (else `null`), read with one `adb shell`:
`{ hwSerial, manufacturer, model, android, sdk, screenSize, battery, screen,
wakefulness }`. `battery` is `{ level, status, plugged, temperatureC }` from
`dumpsys battery` (`status`: charging, discharging, not charging, full,
unknown; `plugged`: any of AC, USB, Wireless, Dock); `screen` is `on`, `off`
or `doze` from `dumpsys power`. 404 for an unknown name. The dashboard reads it
while a device tile is open.

#### `POST /api/adb/reconnect/:name`
`adb [-P server] connect host:port` for the `[[adb.device]]` with that name,
at its last address verified by serial (else its configured `host`); a device
without a `port` is dialled on 5555. Returns `{ ok, message, target }`:
404 for an unknown name, 502 when adb reports a failed connect. Only
configured devices can be targeted.

#### `POST /api/adb/pin-port/:name`
Move an online `[[adb.device]]` from its rotating port to 5555:
`adb -s <serial> tcpip 5555`, then `adb connect host:5555` (up to 8 tries, 1 s
apart), then `adb disconnect <old serial>`. Returns `{ ok, message, target }`:
404 for an unknown name, 409 when the device is not online or is already on
5555, 502 when `tcpip` or the connect fails. The pin lasts until the device
reboots.

#### `POST /api/label/:kind/:name`
Body `{ label: string | null }`. Set the dashboard display name of a session
(`kind` = `session`) or a configured `[[adb.device]]` (`kind` = `adb`); `null`,
`""` or the real name clears it. Kept in `state.json` `display_labels`; tmux,
IPC, the CLI and the config keep the real name. Returns `{ ok, kind, name,
label }`: 400 for another kind, a non-string label, invalid JSON or more than
40 characters; 404 for an unknown name. `GET /api/status` sessions carry it as
`label`.

#### `POST /api/adb/connect`
Initiate wireless ADB connection (runs `connect_script`).

#### `POST /api/adb/disconnect[/:serial]`
Disconnect a specific ADB device (or all if no serial given).

---

### Misc

#### `POST /api/fix-socket`
Re-bind the IPC socket. Called by the CLI when the socket is missing but the HTTP server is alive.

---

## SSE Events

Connect to `GET /api/events` for a persistent Server-Sent Events stream.

On connect, the server immediately sends:
```
event: connected
data: { "id": <clientId> }
```

Close the `EventSource` on `beforeunload`/`pagehide` to avoid exhausting the browser's 6-per-origin
connection limit.

| Event type | Payload | Description |
|---|---|---|
| `connected` | `{ id: number }` | Initial handshake after connect |
| `state` | Full `IpcResponse` of `cmdStatus()` | Session states changed (on health sweep) |
| `conversation` | `{ name, activity, claudeStatus, lastOutput }` | Claude session activity update |
| `notification` | `{ type, title, content }` | System notification (e.g., battery_low) |
| `telemetry` | `TelemetryRecord` | Captured telemetry request (if sink enabled) |

---

## WebSocket

Connect to `ws://localhost:18970/ws` for bidirectional streaming (SDK prompts, agent chat, run updates).

### Client → Server messages

| `type` | Fields | Description |
|---|---|---|
| `ping` | — | Keepalive; server responds with `{ type: "pong" }` |
| `subscribe` | `sessionName` | Join a room — a session's name, or an agent's name for its standalone runs. Any `permission_request` still outstanding in the room is sent right after `subscribed`, so a client that joins late can still answer it |
| `unsubscribe` | `sessionName` | Unsubscribe from a session room |
| `prompt` | `sessionName`, `text`, `effort?`, `thinking?` | Send a prompt to the attached SDK session |
| `permission_response` | `id`, `behavior` (`"allow"` \| `"deny"`) | Answer a `permission_request` |
| `abort` | — | Abort an in-progress SDK prompt |
| `attach` | `sessionName`, `sessionId?`, `cwd?` | Attach SDK bridge to a session |
| `detach` | — | Detach SDK bridge |
| `agent_run` | `agentName`, `prompt?` | Trigger a standalone agent run |
| `switchboard_get` | — | Request current switchboard state |
| `switchboard_update` | Partial `Switchboard` | Patch switchboard |
| `agent_chat` | `agentName`, `prompt` | Send a chat message to an agent |
| `agent_chat_history` | `agentName` | Request conversation history |
| `agent_chat_clear` | `agentName` | Clear conversation history |

### Server → Client messages

| `type` | Fields | Description |
|---|---|---|
| `connected` | `timestamp` | Initial connection confirmation |
| `pong` | — | Response to ping |
| `subscribed` | `sessionName` | Confirms room subscription |
| `unsubscribed` | `sessionName` | Confirms room unsubscription |
| `attach_result` | SDK attach result | Result of `attach` |
| `agent_run_started` | `agentName` | Agent run has started |
| `agent_run_update` | `agentName`, `runId`, `status`, `cost?`, `error?` | Agent run status changed |
| `agent_chat_start` | `agentName` | Agent chat response started |
| `agent_chat_stream` | `agentName`, `text`, `thinking?` | Streaming text chunk |
| `agent_chat_complete` | `agentName`, full response | Agent chat response complete |
| `agent_chat_error` | `agentName`, `message` | Agent chat error |
| `agent_chat_history` | `agentName`, `messages` | History response |
| `agent_chat_cleared` | `agentName`, `cleared` | History cleared |
| `switchboard_update` | Switchboard fields | Current switchboard state |
| `agent_message` | `id`, `from_agent`, `to_agent`, `message_type`, `content`, `created_at` | Inter-agent bus message |
| `tool_result` | `toolName`, `result`, `agentName` | Tool execution result |
| `consolidation` | Consolidation result | Memory consolidation completed |
| `roundtable_status` | `running`, `topic`, `agents`, `result?` | Roundtable started or finished |
| `permission_request` | `id`, `room`, `kind` (`"session"` \| `"agent"`), `tool`, `input`, `timeout_ms` | An SDK run needs approval for a tool call. Sent to the room's subscribers; `kind` says whether `room` is an attached session or a standalone agent run (the two are bare names and can collide). `timeout_ms` is the time LEFT — on a replay to a late subscriber it is less than the original. Unanswered requests are denied at timeout |
| `permission_resolved` | `id`, `resolved` | Permission request resolved |
| `error` | `message` | Error from the server |

---

## IPC Commands

Unix socket: `$PREFIX/tmp/tmx.sock` (Android/Termux) or `/tmp/operad.sock` (Linux/macOS).

Protocol: newline-delimited JSON — send `{ "cmd": "...", ...args }\n`, receive `{ "ok": bool, "data"?: any, "error"?: string }\n`.

Max buffer: 1 MB. Default client timeout: 30 s.

| Command | Required Args | Optional Args | Description |
|---|---|---|---|
| `status` | — | `name` | Session status (all or named) |
| `start` | — | `name` | Start a session |
| `stop` | — | `name` | Stop a session |
| `restart` | — | `name` | Restart a session |
| `health` | — | — | Health check results |
| `stream` | — | — | (Internal) stream daemon state |
| `boot` | — | — | Alias for `stream` (backwards compat) |
| `shutdown` | — | `kill: bool` | Graceful daemon shutdown (or kill if `kill=true`) |
| `go` | `name` | — | Send "go" to a session's tmux pane |
| `send` | `name`, `text` | — | Send text to a session's tmux pane |
| `tabs` | — | `names: string[]` | Open Termux tabs for sessions |
| `config` | — | — | Return sanitized daemon config |
| `memory` | — | — | System memory snapshot |
| `open` | `path` | `name`, `auto_go`, `priority` | Open a new session |
| `close` | `name` | — | Close / unregister a session |
| `recent` | — | `count` | Recent session list |
| `suspend` | `name` | — | SIGSTOP a session |
| `resume` | `name` | — | SIGCONT a session |
| `unfreeze` | `name` | — | Continue stopped processes, leave copy mode, re-enable input |
| `suspend-others` | `name` | — | Suspend all except named session |
| `suspend-all` | — | — | Suspend all sessions |
| `resume-all` | — | — | Resume all sessions |
| `register` | — | `path` | Scan and register projects |
| `clone` | `url` | `name` | Clone a repo and open it |
| `create` | `name` | — | Create a new project |

---

## Error Handling

All REST endpoints return:
- `200` on success
- `201` on resource creation
- `202` on accepted (non-blocking operations)
- `400` for bad request (missing params, invalid JSON, or a malformed
  percent-escape such as a bare `%` in any path segment — every segment is
  decoded once, up front, before routing)
- `403` for forbidden operations (e.g., deleting a builtin agent)
- `404` for not found
- `405` for wrong HTTP method
- `408` when the request body does not arrive within 10 s
- `409` when the target's current state prevents the change (e.g. an MCP write against an unparseable `~/.claude.json`)
- `413` for oversized request body (over 1 MB)

`408` and `413` are sent as normal JSON replies with `Connection: close`; the
connection is closed after the reply rather than reset.
- `503` when a required subsystem is not initialized (e.g., memory DB, SDK bridge)
- `500` for unexpected errors

Error body: `{ "error": "description string" }`

---

## Versioning Policy

- **Patch** (x.x.N) — bug fixes, no API changes
- **Minor** (x.N.0) — new endpoints or event types (backwards compatible)
- **Major** (N.0.0) — breaking changes to existing endpoints, removed fields, or changed types
