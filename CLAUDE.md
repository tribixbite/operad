# operad — Claude Code Configuration

## Project Overview
Cross-platform tmux session orchestrator for managing Claude Code sessions. npm package: `operadic`, CLI: `operad`.

**Key value props:**
- Web dashboard for managing skills, memories, prompt history across all projects
- Auto-boot saved projects on startup with dependency ordering
- Full prompt history with search and starring/saving
- Session lifecycle: health checks, auto-restart, memory pressure response, battery awareness

## Architecture

### Source Structure
```
src/
  tmx.ts                  — CLI entry point (~1900 lines)
  daemon.ts               — Main daemon lifecycle (~1900 lines — boot, session start/stop, shutdown, dashboard server)
  agent-engine.ts         — OODA loop, agent dispatch, context builder, chat, executeOodaActions, reloadAgents, seedSpecializations, executeScheduledRun (~1300 lines)
  tool-engine.ts          — ToolContext builder for agent tool dispatch (~70 lines)
  persistence.ts          — Memory consolidation + daily snapshots (~120 lines)
  ws-handler.ts           — WebSocket message dispatch + switchboard payload builders (~280 lines)
  ipc-handler.ts          — IPC command routing (~250 lines)
  rest-handler.ts         — REST API handler — 103 routes + MCP/scripts/ADB helpers (~2210 lines)
  workflow.ts             — DAG task executor: nodes + edges, cycle detection, Kahn topo, persistent run history (~720 lines)
  session-controller.ts   — Session lifecycle state machine (unit-testable; future integration target)
  session-commands.ts     — cmd* handlers (status/start/stop/restart/go/send/tabs/open/close/etc.) (~1150 lines)
  session-resolver.ts     — Pure resolveSessionName/Path/OpenTarget + resolveBootSessions helpers (~235 lines)
  android-engine.ts       — ADB serial resolution, phantom-process fix, auto-stop list, Android apps (~940 lines)
  monitoring-engine.ts    — Memory polling + shedding, battery polling, SSE push, status notification (~610 lines)
  orchestrator-context.ts — Shared dependency interface for extracted engines (~280 lines)
  config.ts               — TOML config parser with env var expansion
  session.ts              — Session lifecycle, tmux interaction (~730 lines)
  http.ts                 — Dashboard HTTP server + SSE + REST API
  ipc.ts                  — Unix socket IPC (newline-delimited JSON)
  health.ts               — Health check engine (tmux/http/process/custom)
  memory.ts               — System memory monitoring via /proc or platform API
  activity.ts             — Per-session CPU tracking via /proc/PID/stat
  battery.ts              — Battery monitoring + radio control
  wake.ts                 — Wake lock management (acquire-only, never release)
  budget.ts               — Android phantom process budget tracking
  state.ts                — State persistence (~/.local/share/tmx/state.json)
  registry.ts             — Dynamic session registry
  log.ts                  — Structured logging + crash-safe trace log
  notifications.ts        — Claude session notification parsing
  claude-session.ts       — JSONL resolution, per-model token/cost scanning (incremental),
                            conversation + timeline parsing, readiness detection (~1490 lines)
  prompts.ts              — Prompt history extraction from Claude JSONL
  exit-record.ts          — POSIX-sh exit recorder for agent shells (exit vs OOM kill)
  conversation-pin.ts     — Records which agy/Codex conversation a running session is on
  title-cache.ts          — Persisted per-transcript `/rename` cache (append-only scans)
  jsonl-lines.ts          — Lazy forward/backward line readers shared by all scanners
  timezone.ts             — Sets TZ from the device at startup (bun on Termux is UTC)
  agent-settings.ts       — Allow-listed Claude Code settings.json editor + transcript
                            retention report; Codex config.toml values (read-only)
  adb-devices.ts          — `adb devices -l` parsing, [[adb.device]] matching across adb
                            servers, TCP reachability probe, device-icon inference
  adb-directory.ts        — Finds [[adb.device]]s by hardware serial (cached getprop per
                            transport), remembers addresses, /24 search, device details
  agent-sharing.ts        — Parses a test device's /sdcard/agent-sharing.md OUT/IN log
                            (table rows + log lines) into in-use / stale / free
  adb-reconnect.ts        — Periodic reattach of [[adb.device]]s missing/offline on
                            their configured server (probe first, per-device backoff)
  soft-restart.ts         — Detects an attached/orphaned session cgroup; framework soft
                            restart via `am hang --allow-restart` (Android)
  sqlite-readonly.ts      — Sync read-only SQLite for other tools' databases
  shell-quote.ts          — POSIX single-quoting
  bare-service.ts         — Bare-service process identity: adoption pattern, PID choice, boot reconcile
  process-group.ts        — SIGTERM→SIGKILL a whole process group
  bounded-exec.ts         — Subprocess with timeout/output cap/process-group kill
  runtimes/               — Agent adapters (claude, codex, opencode, agy), pane
                            runtime detection, agy/Codex conversation locators
  migrate.ts              — Legacy config migration
  types.ts                — Type definitions (~800 lines)
  deps.ts                 — Dependency graph (topological sort)
  git-info.ts             — Git repo metadata
  telemetry-sink.ts       — Token usage tracking
  display-types.ts        — Dashboard display types
  import-meta-shim.js     — esbuild CJS inject for import.meta
  platform/
    platform.ts       — Platform interface + detectPlatform() factory
    common.ts         — Shared /proc helpers (android + linux)
    android.ts        — Termux-specific implementations
    linux.ts          — Desktop Linux implementations
    darwin.ts         — macOS implementations
```

### Build System
- **Bundle**: esbuild → `dist/tmx.js` (~113KB CJS)
- **Build command**: `bun run build` (runs `node build.cjs` — NOT `bun build.cjs`)
- **Typecheck**: `bun run typecheck`
- **Format**: CJS (not ESM — TLA not supported, ws package breaks ESM output)
- **import.meta shim**: `import-meta-shim.js` injected by esbuild to provide `import.meta.url` in CJS
- **Runtime**: `bun` (shebang `#!/usr/bin/env node`, works with both bun and node)

### Dashboard
- **Stack**: SvelteKit 2 + Svelte 5 + Tailwind v4 (migrated from Astro 5; adapter-static, SPA mode)
- **Location**: `dashboard/`
- **Build**: `cd dashboard && bun install && node scripts/fix-android-binaries.mjs && bun run build`
- **Served by**: `http.ts` DashboardServer on port 18970
- **Pages**: Overview, Memory, Logs, Settings, Telemetry
- **Components**: `dashboard/src/lib/components/`; routes: `dashboard/src/routes/`
- **SSE client**: shared store in `store.svelte.ts` (Svelte 5 `$state` pattern)

### Landing Page
- **Stack**: Astro 5 + Tailwind v4
- **Location**: `site/`
- **Domain**: operad.stream (GitHub Pages)
- **Deploy**: `.github/workflows/deploy-site.yml` on push to main (paths: site/**)

### Config
- **File**: `~/.config/operad/operad.toml` (TOML with `$ENV_VAR` expansion)
- **TOML sections**: `[operad]` (also accepts `[orchestrator]` for backwards compat), `[[session]]`, `[battery]`
- **State**: `~/.local/share/tmx/state.json`
- **IPC socket**: platform-dependent (`$PREFIX/tmp/tmx.sock` on Android, `/tmp/operad.sock` on Linux)

## Build & Test

```sh
# Install deps
bun install

# Build CLI bundle
bun run build

# Typecheck
bun run typecheck

# Build dashboard
cd dashboard && bun install && bun run build && cd ..

# Build landing page
cd site && bun install && bun run build && cd ..

# Run locally (symlink approach)
ln -sf ~/git/operad/dist/tmx.js ~/.local/bin/tmx
chmod +x dist/tmx.js
tmx boot
```

## CI/CD

- **CI**: `.github/workflows/ci.yml` — ubuntu/macos/windows matrix (typecheck + build + bun test) plus dedicated `first-run`, `e2e`, and api-drift jobs
- **Publish**: `.github/workflows/publish.yml` — `npm publish --provenance` on GitHub release (`release: published` trigger)
- **Site deploy**: `.github/workflows/deploy-site.yml` — GitHub Pages on push to site/**
- **Trusted publishing**: Configured on npmjs.com (repo: tribixbite/operad, workflow: `.github/workflows/publish.yml`). User: `willstone`.

### npm publish requirements (HARD-WON):
- **Workflow MUST use node ≥ 24** — node 22 ships npm 10.x which silently falls back to token auth instead of OIDC. Node 24 ships npm 11.5.1+ which honours trusted publishing.
- **Workflow MUST NOT set `NODE_AUTH_TOKEN`** — `setup-node@v4` writes `_authToken=${value}` to `.npmrc`. When the secret is unset, it writes `_authToken=` (empty), and npm reports ENEEDAUTH because it thinks auth is configured but invalid. With trusted publishing, OIDC handles auth automatically; the env var must be absent entirely.
- `permissions: id-token: write` is required at workflow level for OIDC.
- `package.json` `files` array MUST include `README.md`, `CHANGELOG.md`, `LICENSE` explicitly — npm only auto-includes them outside the allowlist; if `files` is set, only those entries are included (npmjs.com page shows "no README" otherwise).
- Tag pushes do NOT trigger publish — only `gh release create v0.X.Y` (or GitHub UI release publish) fires `release: published`.

## Code Conventions

- TypeScript for all source, strict mode
- ES module syntax in source (esbuild bundles to CJS)
- `async/await` over Promise chains
- Platform-specific code goes in `src/platform/`, never in consumer modules
- Config uses snake_case (TOML convention)
- Types in `types.ts`, display-only types in `display-types.ts`
- Crash-safe trace log: `appendFileSync` (no open FD), HH:MM:SS.mmm timestamps
- Session state machine: pending → waiting → starting → running ⇄ degraded → failed / stopping → stopped

## Critical Rules

- **Wake lock**: Acquire-only, NEVER release. `termux-wake-unlock` causes Android to kill processes.
- **IPC isRunning() timeout**: Returns `true` (busy), NOT `false` (dead). Only ECONNREFUSED/ENOENT delete socket.
- **Watchdog**: Must NOT delete socket before boot. Let `isRunning()` handle stale detection.
- **LD_PRELOAD on Termux**: Bun's glibc runner strips it. `cleanEnv()` re-injects, `ensureTmuxLdPreload()` sets via tmux.
- **esbuild android binary**: `node build.cjs` (not `bun build.cjs`). Bun's platform detection rejects the android binary.
- **tmux spawnSync**: Use array args, not string concatenation. No shell quoting needed.
- **tmux exact-match sigil**: `=name` works ONLY for target-session subcommands (has-session, kill-session, list-clients, switch-client, `list-panes -s`). Pane/window targets (send-keys, capture-pane, list-panes, select-window) need `=name:` (trailing colon → target-window → resolves to current pane). Bare `=name` on those errors with "can't find pane". **`set-option` and `set-hook` also need `=name:` on tmux 3.5a — even for session options** (`=name` fails "no such window"/"no such session"). `tmux()` swallows errors, so a wrong target fails silently: that is how remain-on-exit went unset.
- **Tests that need tmux use a private server**: set `OPERAD_TMUX_SOCKET` (→ `tmux -L`) before the first call, assert `tmuxServerArgs()`, and in afterAll SIGKILL the server pid and unlink its socket — `kill-server` is a no-op when the server inherited the agent shell's blocked signal mask. See `session-tmux.test.ts`.
- **Bare services are identified by the program they run, never by a name anywhere in a cmdline.** Heuristic patterns in `bare-service.ts` are anchored (`^…/bambu-studio`, `^sh run_gui.sh`); an unanchored one adopted — and on restart killed the process group of — a shell whose awk script mentioned the name. Output of bare services is in `<log_dir>/bare-<name>.log`.
- **Never mutate `$HOME` in tests**: claude-session.ts has `_setClaudeHome()`, agents.ts `_setUserAgentsHome()`; bun caches `os.homedir()` process-wide.
- **Symlink resolution**: Use `realpathSync(__filename)` to resolve repo root from symlinked `~/.local/bin/tmx`.
- **Nested CC detection**: Daemon strips `CLAUDECODE`, `CLAUDE_CODE_*`, `ENABLE_CLAUDE_CODE_*`, `CLAUDE_TMPDIR` from env.
- **SSE connection limit**: Close EventSource on `beforeunload`/`pagehide` to avoid exhausting 6-per-origin limit.
- **Subagent transcripts are opt-in**: `resolveJsonlFiles(path, { includeSubagents })` — only `getProjectTokenUsage` passes it. Session identity, conversation listing and `resolveActiveJsonl` must stay top-level-only, or a subagent file wins "most recently modified". Don't make the walk unconditional.
- **Token totals come from `daily` buckets**, not session scalars: `summariseTokenRange` folds `session.daily` only, so anything without a usable timestamp is invisible to `/api/token-usage` while still counting in `/api/tokens`.

## Commit Style

- Conventional commits (feat/fix/chore/ci/docs)
- Sign with emdash + model version, no "Co-Authored-By: Claude"
- **Pushing to `origin` is pre-approved** (user, 2026-12-29: "you can always push"): push after committing,
  then verify CI (`gh run list` / poll `gh run view <id> --json status,conclusion`). Releases — tag, version bump,
  `gh release create` (which publishes to npm) — still need an explicit request.
