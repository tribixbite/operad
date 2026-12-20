/**
 * tmx.ts — CLI entry point and command router for operad
 *
 * Usage: operad [command] [args...]
 * See `operad --help` for available commands.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, openSync, closeSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join, sep } from "node:path";
import { IpcClient } from "./ipc.js";
import { Daemon } from "./daemon.js";
import { loadConfig, findConfigPath, validateConfigFile } from "./config.js";
import { Logger } from "./log.js";
import { parseReposConf, generateToml, findReposConf } from "./migrate.js";
import type { IpcCommand, HealthResult, SessionType } from "./types.js";
import type { DaemonStatusData, SessionDetailData, ConfigSessionRow, MemoryData } from "./display-types.js";
import { parseRecentProjects } from "./registry.js";
import type { RecentProject } from "./registry.js";
import { detectPlatform } from "./platform/platform.js";
import { applyLocalTimezone } from "./timezone.js";
import { listRuntimes } from "./runtimes/index.js";

/** Agent runtime ids accepted by `operad open --runtime`. */
const RUNTIME_IDS: SessionType[] = listRuntimes().map((r) => r.id);

// -- ANSI helpers -------------------------------------------------------------

/**
 * Emit ANSI escapes only when stdout is a real terminal and the user hasn't
 * opted out. Without this, redirecting or piping CLI output (`operad doctor >
 * out.txt`, `operad status | grep`) embeds raw escape codes, which breaks
 * scripted greps and makes log files unreadable.
 *
 * Honours the NO_COLOR convention (https://no-color.org) and FORCE_COLOR for
 * callers that want colour through a pipe anyway.
 */
const USE_COLOR = (() => {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return process.env.FORCE_COLOR !== "0";
  if (process.env.TERM === "dumb") return false;
  return Boolean(process.stdout.isTTY);
})();

/** ANSI code, or "" when colour is disabled. */
const c = (code: string): string => (USE_COLOR ? code : "");

const BOLD = c("\x1b[1m");
const DIM = c("\x1b[2m");
const RED = c("\x1b[31m");
const GREEN = c("\x1b[32m");
const YELLOW = c("\x1b[33m");
const CYAN = c("\x1b[36m");
const RESET = c("\x1b[0m");

/** Status → colored display string */
const STATUS_COLORS: Record<string, string> = {
  running:  `${GREEN}running${RESET}`,
  degraded: `${YELLOW}degraded${RESET}`,
  starting: `${CYAN}starting${RESET}`,
  waiting:  `${CYAN}waiting${RESET}`,
  stopping: `${YELLOW}stopping${RESET}`,
  stopped:  `${DIM}stopped${RESET}`,
  failed:   `${RED}failed${RESET}`,
  pending:  `${DIM}pending${RESET}`,
};

/**
 * Resolve the runtime wrapper path for spawning child processes.
 * Delegates to platform abstraction to handle Termux bun wrapper vs desktop paths.
 */
function resolveBunPath(): string {
  return detectPlatform().resolveRuntimePath();
}

// -- CLI router ---------------------------------------------------------------

const args = process.argv.slice(2);
// No args → help. (Previously defaulted to "status" which printed an
// unfriendly "Daemon not running" error to first-run users.)
const command = args[0] ?? "help";
const subArgs = args.slice(1);

main().catch((err) => {
  console.error(`${RED}Error: ${err.message}${RESET}`);
  process.exit(1);
});

async function main(): Promise<void> {
  // Before anything computes a date: "local time" (cron schedules, daily
  // token/cost buckets) must be the device's zone, not bun's UTC fallback
  // on Termux. See timezone.ts.
  applyLocalTimezone(process.env, () => detectPlatform().deviceTimeZone());

  switch (command) {
    case "daemon":
      return runDaemon();

    case "stream":
    case "boot": // backwards compat alias
      return runStream();

    case "config":
      return runConfig();

    case "migrate":
      return runMigrate();

    case "logs":
      return runLogs();

    case "recent":
      return runRecentOrIpc();

    case "--help":
    case "-h":
    case "help":
      return printHelp();

    case "--version":
    case "-v":
      return printVersion();

    case "upgrade":
      return runUpgrade();

    case "init":
      return runInit();

    case "token":
      return runToken();

    case "doctor":
      return runDoctor();

    case "install-tmux":
      return runInstallTmux();

    case "watch":
      return runWatch();

    case "switchboard":
      return runSwitchboard();

    case "skill":
      return runSkill();

    case "tool":
      return runTool();

    // Commands that proxy to daemon via IPC
    case "status":
    case "start":
    case "stop":
    case "restart":
    case "health":
    case "memory":
    case "shutdown":
    case "go":
    case "send":
    case "tabs":
    case "open":
    case "close":
    case "dedupe":
    case "suspend":
    case "resume":
    case "unfreeze":
    case "suspend-others":
    case "suspend-all":
    case "resume-all":
      return runIpcCommand();

    default:
      // Try as a fuzzy session name → status
      return runIpcCommand();
  }
}

// -- Command implementations -------------------------------------------------

/** Start the daemon in foreground mode */
async function runDaemon(): Promise<void> {
  const configPath = getConfigFlag();
  // Undefined means "no override" — the daemon then follows `[skills] enabled`
  // from the config. Passing `false` unconditionally (the old behaviour) made
  // the config setting unreachable.
  const enableSkillsPreview = resolveSkillsPreviewFlag(process.argv);
  const daemon = new Daemon(configPath, { enableSkillsPreview });
  await daemon.start();
}

/**
 * Resolve the skills-preview override from argv.
 * Returns undefined when neither flag is present, so config wins.
 * Exported for testing.
 */
export function resolveSkillsPreviewFlag(argv: string[]): boolean | undefined {
  if (argv.includes("--disable-skills-preview")) return false;
  if (argv.includes("--enable-skills-preview")) return true;
  return undefined;
}

/** Stream: start daemon if needed, then boot all sessions */
/**
 * Start the supervision watchdog if nothing is supervising already.
 *
 * The dependency only ran one way: the watchdog starts `operad stream`, but
 * nothing started the watchdog. So when it died — or, on this author's device,
 * when it had never been able to invoke the binary at all — an OOM-killed
 * daemon simply stayed dead, silently, until somebody noticed. `operad stream`
 * is the command whose job is "get everything running", so it is the right
 * place to close the loop.
 *
 * Refuses to act in four cases:
 *   - `OPERAD_WATCHDOG=1` in the environment. The watchdog exports this before
 *     running `operad stream`, so without it the two would spawn each other
 *     without end.
 *   - `--no-watchdog`, or `auto_watchdog = false` in config, for anyone who
 *     supervises with systemd, launchd or their own boot script.
 *   - Windows, where this shell script means nothing.
 *   - watchdog.sh not found next to the bundle.
 *
 * Whether one is ALREADY running is left to watchdog.sh's own single-instance
 * guard rather than duplicated here: it checks at startup and scans /proc, so
 * it cannot race with us, and one source of truth beats two that can disagree.
 * A redundant spawn therefore costs one short-lived process that prints why it
 * declined.
 */
async function ensureWatchdog(configPath: string | undefined): Promise<void> {
  if (process.env.OPERAD_WATCHDOG === "1") return;
  if (subArgs.includes("--no-watchdog")) return;
  if (process.platform === "win32") return;

  try {
    if (!loadConfig(configPath).orchestrator.auto_watchdog) return;
  } catch {
    // No readable config — a first run. Supervising is the safer default.
  }

  const bundlePath = realpathSync(__filename);
  const repoRoot = join(dirname(bundlePath), "..");
  const watchdogPath = join(repoRoot, "watchdog.sh");
  if (!existsSync(watchdogPath)) return;

  try {
    // setsid-equivalent: detached + unref so it survives this process exiting,
    // and stdio ignored so it never holds this terminal open. No tty means the
    // watchdog takes its headless path and polls instead of trying to attach.
    //
    // OPERAD_BIN names the exact bundle running right now. The script used to
    // hardcode `$HOME/.local/bin/tmx` — the author's dev symlink — so on any
    // other install it invoked a path that did not exist, got 127, and retried
    // that forever. It still falls back to a PATH lookup, but being told beats
    // guessing: it supervises the build that spawned it rather than whichever
    // copy wins a PATH lookup.
    //
    // OPERAD_LOG_DIR likewise, because the directory is platform-dependent
    // (Android keeps the legacy `tmx` name) and this side knows which one.
    const child = spawn("bash", [watchdogPath], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        OPERAD_WATCHDOG: "1",
        OPERAD_BIN: bundlePath,
        OPERAD_LOG_DIR: detectPlatform().defaultLogDir(),
      },
    });
    child.unref();
    console.log(
      `${DIM}Watchdog supervising (restarts the daemon if it is OOM-killed).${RESET}\n`
      + `${DIM}Disable with --no-watchdog or [operad] auto_watchdog = false.${RESET}`,
    );
  } catch (err) {
    console.log(`${YELLOW}Could not start the watchdog: ${err}${RESET}`);
  }
}

async function runStream(): Promise<void> {
  const configPath = getConfigFlag();
  const client = getClient(configPath);

  // Check if daemon is already running
  const running = await client.isRunning();
  if (!running) {
    // Before spawning the daemon, make sure tmux is available. If it's
    // missing AND we have a TTY, offer to install. Non-TTY invocations
    // (e.g., systemd units, background tabs) get printed instructions and
    // the daemon preflight will then fail with a clearer error.
    const { promptAndInstallTmux } = await import("./install-tmux.js");
    const tmuxCheck = await promptAndInstallTmux();
    if (!tmuxCheck.installed) {
      console.error(`${RED}Cannot start daemon without tmux.${RESET}`);
      console.error(`  Reason: ${tmuxCheck.reason}`);
      console.error(`  Retry interactively: ${CYAN}operad install-tmux${RESET}\n`);
      process.exit(1);
    }

    // Start daemon in background (fork), capturing stderr for diagnostics
    console.log(`${CYAN}Starting daemon...${RESET}`);
    const daemonArgs = ["daemon"];
    if (configPath) daemonArgs.push("--config", configPath);
    // Forward the skills-preview override to the spawned daemon. Without this
    // `operad stream --enable-skills-preview` silently dropped the flag, so
    // the marketplace could only ever be enabled by running the daemon in the
    // foreground by hand.
    const skillsOverride = resolveSkillsPreviewFlag(process.argv);
    if (skillsOverride === true) daemonArgs.push("--enable-skills-preview");
    if (skillsOverride === false) daemonArgs.push("--disable-skills-preview");

    // Resolve log dir for stderr capture
    let logDir: string;
    try {
      const config = loadConfig(configPath);
      logDir = config.orchestrator.log_dir;
    } catch {
      logDir = `${process.env.HOME}/.local/share/operad/logs`;
    }
    mkdirSync(logDir, { recursive: true });
    const stderrPath = `${logDir}/daemon-stderr.log`;
    const stderrFd = openSync(stderrPath, "a");

    // Spawn daemon using the bun wrapper (not process.argv[0] which may be the
    // raw buno binary under glibc-runner — spawning it directly bypasses grun
    // and causes "invalid ELF header" on Android/Termux).
    // Strip Claude Code env vars so the daemon doesn't inherit them.
    // This prevents performance overhead from Claude's env and avoids
    // nested-session detection when spawning tmux sessions.
    const daemonEnv = { ...process.env };
    delete daemonEnv.CLAUDECODE;
    for (const key of Object.keys(daemonEnv)) {
      if (key.startsWith("CLAUDE_CODE_") || key.startsWith("ENABLE_CLAUDE_CODE_") || key === "CLAUDE_TMPDIR") {
        delete daemonEnv[key];
      }
    }
    const bunPath = resolveBunPath();
    const child = spawn(bunPath, [process.argv[1], ...daemonArgs], {
      detached: true,
      stdio: ["ignore", "ignore", stderrFd],
      env: daemonEnv,
    });
    child.unref();
    closeSync(stderrFd);

    // Wait for daemon to be ready (30s max — registry merge of 100+ sessions is slow)
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (await client.isRunning()) break;
    }

    if (!(await client.isRunning())) {
      console.error(`${RED}Daemon failed to start${RESET}`);
      // Show diagnostic information
      printStartupDiagnostics(logDir, stderrPath);
      process.exit(1);
    }
    console.log(`${GREEN}Daemon started${RESET}`);
  }

  // Send stream command — use extended timeout because boot runs ADB connect
  // (spawnSync, up to 50s) which blocks the event loop before the response is flushed.
  const bootTimeoutMs = 90_000;
  const resp = await client.send({ cmd: "stream" }, bootTimeoutMs);
  if (resp.ok) {
    console.log(`${GREEN}Stream sequence initiated${RESET}`);
  } else {
    console.error(`${RED}Stream failed: ${resp.error}${RESET}`);
    process.exit(1);
  }

  // Close the supervision loop — see ensureWatchdog. Deliberately after the
  // daemon is confirmed up, so the watchdog's first poll finds it alive and
  // does not immediately try to boot a second one.
  await ensureWatchdog(configPath);

  // --attach: exec into tmux after stream so this terminal becomes a tmux client.
  // Used by watchdog.sh to make its Termux tab interactive after boot.
  // The daemon's auto-tabs create dedicated tabs via TermuxService; this flag
  // makes the watchdog's own tab usable as an additional tmux client.
  if (subArgs.includes("--attach")) {
    // Brief delay for daemon's auto-tabs setTimeout(3s) to fire
    await sleep(1000);
    // Replace this process with tmux attach (first non-headless session)
    const tmuxBin = detectPlatform().resolveBinaryPath("tmux");
    const { execSync: execSyncLocal } = await import("node:child_process");
    try {
      // exec replaces this process — doesn't return
      execSyncLocal(`exec "${tmuxBin}" attach`, { stdio: "inherit" });
    } catch {
      // tmux attach exited (user detached or daemon shut down) — normal exit
    }
  }
}

/**
 * How long `operad upgrade` waits for the watchdog to bring the daemon back.
 *
 * Must exceed watchdog.sh's headless poll interval (60s) plus daemon startup,
 * or an upgrade run at the wrong moment in that cycle reports a failure while
 * the restart is still pending. The SIGUSR1 nudge normally makes it a couple
 * of seconds; this is the ceiling for the case where the nudge cannot land.
 */
const WATCHDOG_RESTART_TIMEOUT_MS = 90_000;

/**
 * Command line of a pid, one entry per argument.
 *
 * /proc gives exact argument boundaries (NUL-delimited); macOS has no /proc,
 * so fall back to `ps`, where splitting on whitespace only approximates them —
 * enough to match a script basename.
 */
function processArgs(pid: number): string[] {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf-8").split("\0").filter(Boolean);
  } catch { /* no /proc, or the process is gone */ }
  const ps = spawnSync("ps", ["-o", "args=", "-p", String(pid)], {
    encoding: "utf-8",
    timeout: 3000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return (ps.stdout ?? "").trim().split(/\s+/).filter(Boolean);
}

/**
 * Is this pid actually a watchdog?
 *
 * Matches an argv ELEMENT whose basename is the script, not the pattern
 * anywhere in the command line: `pgrep -f watchdog.sh` also matches the shell
 * running that very pgrep, an editor with the file open, or this session's own
 * tool wrapper — all of which would be reported as a live watchdog and make
 * upgrade wait out a full poll interval for a restart nobody was going to do.
 * Mirrors `is_live_watchdog` in watchdog.sh.
 *
 * `startup.sh` counts too: Termux:Boot runs the script through a symlink of
 * that name, which is how it appears in argv.
 */
function isWatchdogProcess(pid: number): boolean {
  return processArgs(pid).some((arg) => {
    const base = arg.split(/[\\/]/).pop();
    return base === "watchdog.sh" || base === "startup.sh";
  });
}

/**
 * PIDs of the running watchdog(s).
 *
 * Prefers the pidfile watchdog.sh maintains, because it is exact. Falls back
 * to a process scan for a watchdog started before the pidfile existed, or one
 * whose $TMPDIR this process cannot see — bun's glibc runner strips TMPDIR and
 * PREFIX on Termux, so the pidfile path is not always resolvable from here.
 * Either way the pid is confirmed to be a watchdog before it is returned.
 */
function findWatchdogPids(): number[] {
  const tmp = process.env.TMPDIR
    || (process.env.PREFIX ? join(process.env.PREFIX, "tmp") : undefined);
  if (tmp) {
    try {
      const pid = Number.parseInt(readFileSync(join(tmp, "operad-watchdog.pid"), "utf-8").trim(), 10);
      // Signal 0 tests existence and permission without delivering anything.
      if (Number.isInteger(pid) && pid > 0) {
        process.kill(pid, 0);
        if (isWatchdogProcess(pid)) return [pid];
      }
    } catch { /* no pidfile, unreadable, or the pid is gone — fall through */ }
  }

  const scan = spawnSync("pgrep", ["-f", "watchdog\\.sh|startup\\.sh"], {
    encoding: "utf-8",
    timeout: 3000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const pids: number[] = [];
  for (const line of (scan.stdout ?? "").split("\n")) {
    const pid = Number.parseInt(line.trim(), 10);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    if (isWatchdogProcess(pid)) pids.push(pid);
  }
  return pids;
}

/**
 * Ask each watchdog to re-check the daemon now; returns how many were signalled.
 *
 * SIGWINCH is the wake signal because its default action is to be IGNORED, so
 * this is safe to send blind. A watchdog started before the handler existed
 * keeps running the script bash parsed at launch — an updated watchdog.sh on
 * disk proves nothing about a long-lived process — and any signal that
 * defaults to terminate would kill the very process relied on to restart the
 * daemon. See the matching comment in watchdog.sh.
 */
function signalWatchdogs(pids: number[]): number {
  let sent = 0;
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGWINCH");
      sent++;
    } catch { /* exited between the scan and now, or not ours to signal */ }
  }
  return sent;
}

/**
 * Upgrade: rebuild dist, shut down the running daemon, let watchdog auto-restart.
 * If no watchdog is running, restart the daemon directly.
 */
async function runUpgrade(): Promise<void> {
  const configPath = getConfigFlag();
  const client = getClient(configPath);

  // Safety: warn if running inside a daemon-managed tmux session
  const callerSession = process.env.TMUX
    ? spawnSync("tmux", ["display-message", "-p", "#{session_name}"], {
        encoding: "utf-8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
      }).stdout?.trim()
    : undefined;
  if (callerSession) {
    // Check if this session is managed by the daemon
    try {
      const running = await client.isRunning();
      if (running) {
        const resp = await client.send({ cmd: "status" } as IpcCommand, 5000);
        const sessions = (resp as { sessions?: Array<{ name: string }> })?.sessions ?? [];
        if (sessions.some((s: { name: string }) => s.name === callerSession)) {
          console.error(
            `${RED}Cannot upgrade from inside managed session '${callerSession}'.${RESET}\n` +
            `${DIM}Run from an unmanaged terminal tab or use: tmux new-session -d -s _upgrade 'operad upgrade'${RESET}`
          );
          process.exit(1);
        }
      }
    } catch {
      // Can't reach daemon — safe to proceed
    }
  }

  // Step 1a: Build orchestrator bundle
  // Resolve repo root from the running script (dist/tmx.js → repo root)
  const orcDir = join(dirname(realpathSync(__filename)), "..");
  // Refuse on npm-installed copies — they have no build.cjs.
  if (!existsSync(join(orcDir, "build.cjs"))) {
    // Detect the package manager from the install path so we can show ONE
    // matching command instead of a generic dump. bun's global root looks
    // like `…/.bun/install/global/node_modules/operadic`; npm's default is
    // `…/lib/node_modules/operadic` (both POSIX and `/usr/local/lib/...`).
    let recommended: string;
    if (orcDir.includes(`${sep}.bun${sep}install${sep}global${sep}`)) {
      recommended = `${CYAN}bun add -g operadic@latest${RESET}`;
    } else if (orcDir.includes(`${sep}lib${sep}node_modules${sep}`)) {
      recommended = `${CYAN}npm install -g operadic@latest${RESET}`;
    } else {
      recommended =
        `${CYAN}bun add -g operadic@latest${RESET}    ${DIM}# if installed via bun${RESET}\n` +
        `  ${CYAN}npm install -g operadic@latest${RESET}  ${DIM}# if installed via npm${RESET}`;
    }
    console.error(
      `${RED}'operad upgrade' is for git checkouts only.${RESET}\n` +
      `${DIM}Detected install at: ${orcDir}${RESET}\n\n` +
      `Run instead:\n` +
      `  ${recommended}\n\n` +
      `${DIM}Then either restart your shell or re-run the watchdog. The new${RESET}\n` +
      `${DIM}binary takes over on next daemon shutdown — running sessions${RESET}\n` +
      `${DIM}stay live in tmux throughout.${RESET}\n`
    );
    process.exit(1);
  }
  // Build children get the platform's clean env. On Termux that restores
  // LD_PRELOAD=libtermux-exec.so, which bun and Claude Code strip from the
  // processes they spawn. Without it every `#!/usr/bin/env node` script
  // (vite, svelte-kit) fails with "/usr/bin/env: bad interpreter", so an
  // upgrade run from an agent's shell never rebuilt the dashboard.
  const buildEnv = detectPlatform().cleanEnv();
  console.log(`${CYAN}Building orchestrator...${RESET}`);
  const buildResult = spawnSync("bun", ["run", "build"], {
    cwd: orcDir,
    env: buildEnv,
    encoding: "utf-8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (buildResult.status !== 0) {
    console.error(`${RED}Orchestrator build failed:${RESET}`);
    console.error(buildResult.stderr?.trim() || buildResult.stdout?.trim());
    process.exit(1);
  }
  console.log(`${GREEN}Orchestrator OK${RESET}`);

  // Step 1b: Build dashboard (static site)
  const dashDir = join(orcDir, "dashboard");
  console.log(`${CYAN}Building dashboard...${RESET}`);
  const dashResult = spawnSync("bun", ["run", "build"], {
    cwd: dashDir,
    env: buildEnv,
    encoding: "utf-8",
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (dashResult.status !== 0) {
    console.error(`${YELLOW}Dashboard build failed (non-fatal):${RESET}`);
    console.error(dashResult.stderr?.trim() || dashResult.stdout?.trim());
    // Non-fatal — old dashboard dist/ still works
  } else {
    console.log(`${GREEN}Dashboard OK${RESET}`);
  }

  // Step 2: Check if daemon is running
  const running = await client.isRunning();
  if (!running) {
    // "nothing to restart" was dimmed grey and the command still exited 0, so
    // an upgrade run against a daemon that had already died — Android's lmkd
    // kills it under memory pressure, which is the normal way it goes away on
    // this platform — looked like a clean success and left the user with no
    // daemon at all. Say so plainly and name the fix.
    //
    // Deliberately NOT auto-starting: `operad stream` also starts every
    // configured session, which is too large a side effect to infer from
    // "upgrade" when the user may have stopped things on purpose.
    console.log(`${GREEN}Build complete.${RESET}`);
    console.log(
      `${YELLOW}No daemon is running${RESET}${DIM} — nothing was restarted.${RESET}\n`
      + `${DIM}Start it with:${RESET}  ${CYAN}operad stream${RESET}\n`,
    );
    return;
  }

  // Step 3: Send shutdown — watchdog will auto-restart with new build
  console.log(`${CYAN}Shutting down daemon...${RESET}`);
  try {
    await client.send({ cmd: "shutdown" }, 10_000);
  } catch {
    // May timeout because daemon exits before responding — that's fine
  }

  // Step 4: Wait for daemon to die
  for (let i = 0; i < 10; i++) {
    await sleep(500);
    if (!(await client.isRunning())) break;
  }

  if (await client.isRunning()) {
    console.error(`${RED}Daemon didn't stop cleanly${RESET}`);
    process.exit(1);
  }
  console.log(`${GREEN}Daemon stopped${RESET}`);

  // Step 5: Check if watchdog is running — if so, it will auto-restart
  const watchdogPids = findWatchdogPids();
  if (watchdogPids.length > 0) {
    // Ask the watchdog to re-check now instead of at its next scheduled poll.
    //
    // Headless supervision polls once a minute, so without this the restart
    // began somewhere in the following 60s — and the old 20s wait below
    // usually expired first, reporting a failure for a restart that had not
    // been attempted yet.
    //
    // Best-effort: a watchdog predating the handler ignores the signal (that
    // is why it is SIGWINCH), and the wait below covers a full poll interval
    // either way, so it still succeeds — just slower.
    signalWatchdogs(watchdogPids);
    console.log(`${DIM}Watchdog detected — asked it to restart the daemon${RESET}`);

    // Cover a full headless poll interval (60s) plus the daemon's own startup,
    // so a watchdog that ignored the nudge is waited out rather than declared
    // broken.
    const started = Date.now();
    const deadline = started + WATCHDOG_RESTART_TIMEOUT_MS;
    let announced = false;
    while (Date.now() < deadline) {
      await sleep(500);
      if (await client.isRunning()) {
        console.log(`${GREEN}Daemon restarted by watchdog${RESET}`);
        return;
      }
      // Past the point where a nudged watchdog would have answered, so this is
      // one waiting out its poll interval. Say so rather than look hung.
      if (!announced && Date.now() - started > 15_000) {
        console.log(`${DIM}Still waiting for the watchdog's next poll (up to a minute)…${RESET}`);
        announced = true;
      }
    }
    console.error(
      `${YELLOW}Watchdog didn't restart the daemon within ${Math.round(WATCHDOG_RESTART_TIMEOUT_MS / 1000)}s — try 'operad stream'${RESET}`,
    );
    return;
  }

  // No watchdog — restart daemon directly
  console.log(`${CYAN}No watchdog — restarting daemon directly...${RESET}`);
  const streamArgs = ["stream"];
  if (configPath) streamArgs.push("--config", configPath);

  // Re-use runStream logic by running operad stream as a subprocess
  const bunPath = resolveBunPath();
  const bootResult = spawnSync(bunPath, [process.argv[1], ...streamArgs], {
    encoding: "utf-8",
    timeout: 120_000,
    stdio: "inherit",
  });
  process.exit(bootResult.status ?? 1);
}

/** Run diagnostic checks and report results */
/**
 * Init: generate a minimal config at ~/.config/operad/operad.toml.
 * No-op if a config already exists — prints instructions instead.
 */
async function runInit(): Promise<void> {
  const { existsSync: fsExists, mkdirSync: fsMkdir, writeFileSync: fsWrite } = await import("node:fs");
  const { join: pathJoin } = await import("node:path");

  // Windows: %APPDATA%\operad\operad.toml; everywhere else: ~/.config/operad/operad.toml
  const configDir = process.platform === "win32"
    ? pathJoin(process.env.APPDATA ?? pathJoin(process.env.USERPROFILE ?? "", "AppData", "Roaming"), "operad")
    : pathJoin(process.env.HOME ?? "/", ".config/operad");
  const configPath = pathJoin(configDir, "operad.toml");

  if (fsExists(configPath)) {
    console.log(`${YELLOW}Config already exists at ${configPath}${RESET}`);
    console.log(`Edit it directly or delete it and re-run 'operad init'.`);
    return;
  }

  fsMkdir(configDir, { recursive: true });

  // Example session path, shown commented-out. Backslashes are escaped for
  // TOML on Windows by normalising to forward slashes (TOML basic strings
  // treat `\` as an escape introducer, so a raw `C:\Users\...` would be
  // rejected or silently mangled).
  const examplePath = process.platform === "win32"
    ? pathJoin(process.env.USERPROFILE ?? "~", "git", "my-project").replace(/\\/g, "/")
    : `${process.env.HOME ?? "~"}/git/my-project`;

  // The generated config is intentionally session-free so a fresh install
  // boots successfully on the first try. A placeholder [[session]] pointing at
  // a directory that does not exist would either fail validation or spawn a
  // session in a bogus cwd — both worse than starting empty and adding real
  // projects from the dashboard.
  const template = `# operad configuration
# Full docs: http://localhost:18970/help (after first boot)

[operad]
dashboard_port = 18970

# -- Sessions ------------------------------------------------------------------
# Each [[session]] is a process operad manages. Add them here, or add projects
# from the dashboard at http://localhost:18970 after booting.
#
# Required keys: name (lowercase [a-z0-9-]) and, for agent/daemon types, path.
#   type  = "claude" | "opencode" | "codex" | "daemon" | "service"  (default "claude")
#   path  = project directory (required for claude/opencode/codex/daemon)
#   command = shell command (required for type = "service")
#
# [[session]]
# name = "my-project"
# type = "claude"
# path = "${examplePath}"
# auto_go = false
# priority = 5
# enabled = true
#
# [[session]]
# name = "api-server"
# type = "service"
# path = "${examplePath}"
# command = "bun run dev"
#
# [session.health]
# check = "http"
# url = "http://localhost:3000/health"
`;

  fsWrite(configPath, template, "utf8");
  console.log(`\n${GREEN}Created ${configPath}${RESET}`);

  // Opportunistically offer to install tmux while we have the user's attention.
  // If tmux is already present, this returns immediately.
  const { promptAndInstallTmux } = await import("./install-tmux.js");
  const result = await promptAndInstallTmux();
  if (!result.installed && result.attempted) {
    console.log(`${YELLOW}tmux install did not complete: ${result.reason}${RESET}`);
    console.log(`Run ${CYAN}operad install-tmux${RESET} to retry, or install manually.\n`);
  }

  console.log(`\nEdit ${configPath} to add your sessions, then run:\n`);
  console.log(`  ${CYAN}operad doctor${RESET}  # validate your setup`);
  console.log(`  ${CYAN}operad boot${RESET}    # start the daemon\n`);
}

/**
 * Print the dashboard URL including its access token.
 *
 * The dashboard API can start and kill processes and install skills, so it is
 * token-gated. Opening this URL once exchanges the token for a SameSite=Strict
 * cookie; after that the browser is authenticated and the token no longer
 * appears in the address bar.
 */
/**
 * Authorization header for CLI-initiated calls to the daemon's own /api.
 *
 * Every /api route is token-gated, so an internal caller that sends nothing
 * gets a silent 401 and its request simply never happens. Reads the same
 * token file the daemon uses; returns no header if it can't be read, which
 * degrades to the pre-existing 401 rather than throwing.
 */
async function dashboardAuthHeaders(): Promise<Record<string, string>> {
  try {
    const { loadOrCreateToken } = await import("./auth.js");
    const { dirname: pathDirname } = await import("node:path");
    let stateFile: string;
    try {
      stateFile = loadConfig(getConfigFlag()).orchestrator.state_file;
    } catch {
      stateFile = detectPlatform().defaultStatePath();
    }
    const token = loadOrCreateToken(pathDirname(stateFile));
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

async function runToken(): Promise<void> {
  const { loadOrCreateToken } = await import("./auth.js");
  const { dirname: pathDirname } = await import("node:path");

  let stateFile: string;
  let port = 18970;
  try {
    const config = loadConfig(getConfigFlag());
    stateFile = config.orchestrator.state_file;
    port = config.orchestrator.dashboard_port;
  } catch {
    const plat = detectPlatform();
    stateFile = plat.defaultStatePath();
  }

  const token = loadOrCreateToken(pathDirname(stateFile));
  const url = `http://localhost:${port}/?token=${token}`;

  if (subArgs.includes("--raw")) {
    console.log(token);
    return;
  }
  console.log(`\n${BOLD}Dashboard URL${RESET} (opens and authenticates in one step):\n`);
  console.log(`  ${CYAN}${url}${RESET}\n`);
  console.log(`${DIM}Token only:  ${token}${RESET}`);
  console.log(`${DIM}Header form: Authorization: Bearer ${token}${RESET}`);
  console.log(`${DIM}Script use:  operad token --raw${RESET}\n`);
}

/**
 * Install tmux via the platform's package manager. Prompts on TTY.
 */
async function runInstallTmux(): Promise<void> {
  const yes = subArgs.includes("-y") || subArgs.includes("--yes");
  const { promptAndInstallTmux } = await import("./install-tmux.js");
  const result = await promptAndInstallTmux({ yes });
  if (result.installed) {
    console.log(`${GREEN}tmux is available.${RESET}`);
    return;
  }
  if (result.attempted) {
    console.error(`${RED}Install failed: ${result.reason}${RESET}`);
    process.exit(1);
  }
  // Not attempted (user declined, non-interactive, or unsupported platform) — exit 0 so
  // it doesn't trip CI jobs that happen to hit this path.
  process.exit(0);
}

/**
 * Watch — render live session status in the terminal.
 *
 * Opens a one-shot status pull every 1s (simpler than SSE for a CLI) and
 * re-renders the table in place using an alternate screen buffer. Exits on
 * Ctrl+C; daemon is untouched.
 */
async function runWatch(): Promise<void> {
  const configPath = getConfigFlag();
  const client = getClient(configPath);

  if (!(await client.isRunning())) {
    console.error(`${RED}Daemon not running. Start with: operad stream${RESET}`);
    process.exit(1);
  }

  // Alternate screen buffer + hide cursor
  process.stdout.write("\x1b[?1049h\x1b[?25l");
  const restore = () => {
    process.stdout.write("\x1b[?1049l\x1b[?25h");
  };
  const onExit = () => { restore(); process.exit(0); };
  process.on("SIGINT", onExit);
  process.on("SIGTERM", onExit);

  try {
    while (true) {
      const resp = await client.send({ cmd: "status" } as IpcCommand, 5000).catch(() => null);
      process.stdout.write("\x1b[H\x1b[2J"); // home + clear

      const now = new Date().toTimeString().slice(0, 8);
      process.stdout.write(`${BOLD}operad watch${RESET}  ${DIM}${now} — Ctrl+C to exit${RESET}\n\n`);

      if (!resp || !(resp as { ok?: boolean }).ok) {
        process.stdout.write(`${RED}(daemon not responding)${RESET}\n`);
      } else {
        const data = (resp as { sessions?: Array<{
          name: string; status: string; uptime?: string | null;
          rss_mb?: number | null; restart_count?: number; activity?: string | null;
        }> }).sessions ?? [];
        if (data.length === 0) {
          process.stdout.write(`${DIM}No sessions configured.${RESET}\n`);
        } else {
          process.stdout.write(`${BOLD}${"NAME".padEnd(24)}${"STATUS".padEnd(14)}${"UPTIME".padEnd(12)}${"RSS".padEnd(8)}${"ACT".padEnd(8)}${"RST"}${RESET}\n`);
          for (const s of data) {
            const color =
              s.status === "running" ? GREEN :
              s.status === "degraded" ? YELLOW :
              s.status === "failed" ? RED :
              s.status === "starting" || s.status === "waiting" ? CYAN :
              DIM;
            const rss = typeof s.rss_mb === "number" ? `${Math.round(s.rss_mb)}M` : "-";
            const up = s.uptime ?? "-";
            const act = s.activity ?? "-";
            const rst = String(s.restart_count ?? 0);
            process.stdout.write(
              `${s.name.slice(0, 23).padEnd(24)}${color}${s.status.padEnd(14)}${RESET}${up.padEnd(12)}${rss.padEnd(8)}${act.padEnd(8)}${rst}\n`,
            );
          }
        }
      }

      await sleep(1000);
    }
  } finally {
    restore();
  }
}

async function runDoctor(): Promise<void> {
  const { runChecks } = await import("./doctor.js");
  console.log(`\n${CYAN}operad doctor${RESET}\n`);
  const results = await runChecks({ configPath: getConfigFlag() ?? undefined });

  let hasFailures = false;
  for (const r of results) {
    const icon = r.status === "ok"   ? `${GREEN}[OK]  ${RESET}` :
                 r.status === "warn" ? `${YELLOW}[WARN]${RESET}` :
                                      `${RED}[FAIL]${RESET}`;
    console.log(`${icon} ${r.name.padEnd(16)} ${r.message}`);
    if (r.fix) {
      console.log(`       ${DIM}Fix: ${r.fix}${RESET}`);
    }
    if (r.status === "fail") hasFailures = true;
  }

  console.log();
  if (hasFailures) {
    console.log(`${RED}Some checks failed. Fix the issues above and re-run: operad doctor${RESET}\n`);
    process.exit(1);
  } else {
    console.log(`${GREEN}All checks passed.${RESET}\n`);
  }
}

/**
 * Handle `operad switchboard <sub-command>`.
 * Currently supports: reset
 */
async function runSwitchboard(): Promise<void> {
  const sub = subArgs[0];
  const configPath = getConfigFlag();
  const client = getClient(configPath);

  if (sub === "reset") {
    const running = await client.isRunning();
    if (!running) {
      console.error(`${RED}Daemon not running. Start with: operad stream${RESET}`);
      process.exit(1);
    }
    const resp = await client.send({ cmd: "switchboard_reset" }, 10_000);
    if (resp.ok) {
      console.log(`${GREEN}Switchboard autonomous features reset to opt-in defaults.${RESET}`);
    } else {
      console.error(`${RED}Failed: ${resp.error}${RESET}`);
      process.exit(1);
    }
    return;
  }

  // No sub-command or unknown
  console.log(`${BOLD}operad switchboard${RESET} — Manage autonomous subsystem settings

${BOLD}SUB-COMMANDS${RESET}
  ${CYAN}reset${RESET}  Reset cognitive/OODA/mindMeld to opt-in defaults (keeps sdkBridge, memoryInjection)
`);
}

/**
 * `tmx skill ...` — manage installed skills via the marketplace IPC.
 * Phase A0; requires the daemon to be started with --enable-skills-preview.
 */
async function runSkill(): Promise<void> {
  const sub = subArgs[0];
  const configPath = getConfigFlag();
  const client = getClient(configPath);

  if (!sub || sub === "help" || sub === "--help") {
    console.log(`${BOLD}operad skill${RESET} — manage installed plugin/skill bundles (preview)

${BOLD}SUB-COMMANDS${RESET}
  ${CYAN}add <locator>${RESET}                    install a skill (e.g. https://github.com/owner/repo@v1.0)
                                 flags: ${DIM}--force-take-ownership${RESET}  ${DIM}--accept-cap-downgrade${RESET}
  ${CYAN}remove <id>${RESET}                      uninstall by skill id
                                 flags: ${DIM}--force-revoke${RESET}
  ${CYAN}search <query>${RESET}                   discover installable skills across providers
                                 flags: ${DIM}--provider=<p>${RESET}  ${DIM}--limit=<n>${RESET}
  ${CYAN}list [--provider=<p>]${RESET}            list installed skills
  ${CYAN}info <id>${RESET}                        show full manifest for a skill
  ${CYAN}events [--limit=<n>]${RESET}             recent install/update/uninstall events (default 30)

${BOLD}NOTES${RESET}
  Enabled by default; set [skills] enabled = false in operad.toml to disable.
  Providers: git+url, claude-marketplace, mcp-official, operad-curated.
  Only mcp-official and operad-curated support search — the others have no index.
  See docs/skills.md for the failure-mode + trust-tier matrix.
`);
    return;
  }

  const running = await client.isRunning();
  if (!running) {
    console.error(`${RED}Daemon not running. Start with: operad stream${RESET}`);
    process.exit(1);
  }

  if (sub === "add") {
    const locator = subArgs[1];
    if (!locator) {
      console.error(`${RED}Usage: tmx skill add <locator>${RESET}`);
      process.exit(1);
    }
    const force = subArgs.includes("--force-take-ownership");
    const acceptCapDowngrade = subArgs.includes("--accept-cap-downgrade");
    // Plain http(s) or ssh URL → git+url provider. Future providers
    // will use a `provider:locator` form (e.g. `mcp-official:exa`).
    const { provider, locator: parsedLocator, version } = parseSkillLocator(locator);
    const resp = await client.send(
      {
        cmd: "skill.install",
        provider,
        locator: parsedLocator,
        version,
        force_take_ownership: force,
        accept_cap_downgrade: acceptCapDowngrade,
      },
      300_000,
    );
    if (resp.ok) {
      const r = resp.data as { skill: { id: string }; warnings: string[] };
      console.log(`${GREEN}Installed:${RESET} ${r.skill.id}`);
      for (const w of r.warnings ?? []) console.log(`  ${YELLOW}warn:${RESET} ${w}`);
    } else {
      console.error(`${RED}${resp.error}${RESET}`);
      process.exit(1);
    }
    return;
  }

  if (sub === "remove" || sub === "uninstall") {
    const id = subArgs[1];
    if (!id) {
      console.error(`${RED}Usage: tmx skill remove <id> [--force-revoke]${RESET}`);
      process.exit(1);
    }
    const force_revoke = subArgs.includes("--force-revoke");
    const resp = await client.send({ cmd: "skill.uninstall", id, force_revoke }, 60_000);
    if (resp.ok) console.log(`${GREEN}Uninstalled${RESET} ${id}`);
    else {
      console.error(`${RED}${resp.error}${RESET}`);
      process.exit(1);
    }
    return;
  }

  if (sub === "list") {
    const providerArg = subArgs.find((a) => a.startsWith("--provider="));
    const provider = providerArg ? providerArg.slice("--provider=".length) : undefined;
    const resp = await client.send({ cmd: "skill.list", provider }, 15_000);
    if (!resp.ok) {
      console.error(`${RED}${resp.error}${RESET}`);
      process.exit(1);
    }
    const skills = (resp.data ?? []) as Array<{
      id: string; name: string; trust_tier: string; source: { provider: string };
    }>;
    if (skills.length === 0) {
      console.log(`${DIM}(no skills installed)${RESET}`);
      return;
    }
    for (const s of skills) {
      console.log(`${BOLD}${s.id}${RESET}  ${DIM}${s.trust_tier}${RESET}  ${s.name}`);
    }
    return;
  }

  if (sub === "info") {
    const id = subArgs[1];
    if (!id) {
      console.error(`${RED}Usage: tmx skill info <id>${RESET}`);
      process.exit(1);
    }
    const resp = await client.send({ cmd: "skill.info", id }, 15_000);
    if (!resp.ok) {
      console.error(`${RED}${resp.error}${RESET}`);
      process.exit(1);
    }
    console.log(JSON.stringify(resp.data, null, 2));
    return;
  }

  if (sub === "search" || sub === "find") {
    // `operad skill search <query> [--provider=<id>] [--limit=N]`
    const query = subArgs.slice(1).find((a) => !a.startsWith("--"));
    const provArg = subArgs.find((a) => a.startsWith("--provider="));
    const limitArg = subArgs.find((a) => a.startsWith("--limit="));
    const resp = await client.send({
      cmd: "skill.search",
      query,
      provider: provArg ? provArg.slice("--provider=".length) : undefined,
      limit: limitArg ? parseInt(limitArg.slice("--limit=".length), 10) : 25,
    }, 60_000);
    if (!resp.ok) {
      console.error(`${RED}${resp.error}${RESET}`);
      process.exit(1);
    }
    const r = resp.data as {
      items: Array<{
        provider: string; locator: string; name: string; description?: string;
        latest_version?: string; trust_tier: string; installed: boolean;
      }>;
      errors: Array<{ provider: string; error: string }>;
    };
    for (const e of r.errors ?? []) {
      console.error(`${YELLOW}${e.provider}: ${e.error}${RESET}`);
    }
    if (!r.items || r.items.length === 0) {
      console.log(`${DIM}(no matches)${RESET}`);
      return;
    }
    for (const it of r.items) {
      const mark = it.installed ? `${GREEN}✓${RESET} ` : "  ";
      const ver = it.latest_version ? ` ${DIM}${it.latest_version}${RESET}` : "";
      console.log(`${mark}${BOLD}${it.name}${RESET}${ver}  ${DIM}[${it.trust_tier}]${RESET}`);
      console.log(`    ${CYAN}${it.provider}${RESET}  ${it.locator}`);
      if (it.description) console.log(`    ${DIM}${it.description}${RESET}`);
    }
    console.log(`\n${DIM}Install with:${RESET} operad skill add <locator>`);
    return;
  }

  if (sub === "events") {
    const limitArg = subArgs.find((a) => a.startsWith("--limit="));
    const limit = limitArg ? parseInt(limitArg.slice("--limit=".length), 10) : 30;
    const resp = await client.send({ cmd: "skill.events", limit }, 15_000);
    if (!resp.ok) {
      console.error(`${RED}${resp.error}${RESET}`);
      process.exit(1);
    }
    const events = (resp.data ?? []) as Array<{
      id: number; skill_id: string | null; event_type: string;
      detail: string | null; occurred_at: number;
    }>;
    if (events.length === 0) {
      console.log(`${DIM}(no skill events)${RESET}`);
      return;
    }
    for (const e of events) {
      const ts = new Date(e.occurred_at).toISOString();
      const sid = e.skill_id ?? `${DIM}—${RESET}`;
      console.log(`${DIM}${ts}${RESET}  ${BOLD}${e.event_type}${RESET}  ${sid}`);
      if (e.detail) console.log(`  ${DIM}${e.detail}${RESET}`);
    }
    return;
  }

  console.error(`${RED}Unknown sub-command: ${sub}${RESET}`);
  process.exit(1);
}

/**
 * Parse a CLI locator into (provider, locator, version).
 * - Bare http(s):// or git@... URL  → provider = "git+url"
 * - `<provider>:<locator>[@version]` → split on first `:`
 */
/**
 * `tmx tool autonomy ...` — manage per-tool autonomy caps + current
 * buckets. Skill-installed tools have caps derived from their source
 * trust tier; the user can promote within the cap.
 */
async function runTool(): Promise<void> {
  const sub = subArgs[0];
  const sub2 = subArgs[1];
  const configPath = getConfigFlag();
  const client = getClient(configPath);

  if (!sub || sub === "help" || sub === "--help") {
    console.log(`${BOLD}operad tool${RESET} — manage tool autonomy

${BOLD}SUB-COMMANDS${RESET}
  ${CYAN}autonomy list${RESET}                       list per-tool autonomy caps
  ${CYAN}autonomy set <tool-id> <bucket>${RESET}     promote/demote a tool's bucket

${BOLD}BUCKETS${RESET} (low → high)
  observe < suggest < supervised < trusted < autonomous
`);
    return;
  }

  if (sub === "autonomy" && (!sub2 || sub2 === "help")) {
    console.log(`${BOLD}operad tool autonomy${RESET}

${BOLD}SUB-COMMANDS${RESET}
  ${CYAN}list${RESET}                                 list all caps + current buckets
  ${CYAN}set <tool-id> <bucket>${RESET}              attempt to promote (capped by source tier)
`);
    return;
  }

  const running = await client.isRunning();
  if (!running) {
    console.error(`${RED}Daemon not running. Start with: operad stream${RESET}`);
    process.exit(1);
  }

  if (sub === "autonomy" && sub2 === "list") {
    const resp = await client.send({ cmd: "tool.autonomy.list" }, 15_000);
    if (!resp.ok) { console.error(`${RED}${resp.error}${RESET}`); process.exit(1); }
    const rows = (resp.data ?? []) as Array<{
      tool_id: string; max_bucket: string; current_bucket: string;
      set_by_provider: string | null;
    }>;
    if (rows.length === 0) { console.log(`${DIM}(no per-tool caps recorded)${RESET}`); return; }
    for (const r of rows) {
      const src = r.set_by_provider ?? "manual";
      console.log(`${BOLD}${r.tool_id}${RESET}  current=${r.current_bucket} cap=${r.max_bucket} ${DIM}(${src})${RESET}`);
    }
    return;
  }

  if (sub === "autonomy" && sub2 === "set") {
    const toolId = subArgs[2];
    const bucket = subArgs[3];
    if (!toolId || !bucket) {
      console.error(`${RED}Usage: tmx tool autonomy set <tool-id> <bucket>${RESET}`);
      process.exit(1);
    }
    const resp = await client.send({ cmd: "tool.autonomy.set", tool_id: toolId, bucket }, 15_000);
    if (!resp.ok) {
      console.error(`${RED}${resp.error}${RESET}`);
      process.exit(1);
    }
    const r = resp.data as { tool_id: string; max_bucket: string; current_bucket: string };
    console.log(`${GREEN}${r.tool_id}${RESET}  current=${r.current_bucket} cap=${r.max_bucket}`);
    return;
  }

  console.error(`${RED}Unknown sub-command: ${sub}${sub2 ? " " + sub2 : ""}${RESET}`);
  process.exit(1);
}

function parseSkillLocator(
  raw: string,
): { provider: string; locator: string; version?: string } {
  // Any recognisable URL form (http(s)/git@/file/ssh) routes to git+url.
  // Local path arguments (anything starting with / or .) also route to
  // git+url since git happily clones a bare filesystem repo.
  if (
    raw.startsWith("http://") || raw.startsWith("https://") ||
    raw.startsWith("git@") || raw.startsWith("file://") ||
    raw.startsWith("ssh://") || raw.startsWith("/") || raw.startsWith("./")
  ) {
    // Split off @version if present (treat the LAST @ that isn't part of
    // an SSH user-host as the version separator). For local paths the
    // ssh-style user-host doesn't apply.
    const atIdx = raw.lastIndexOf("@");
    if (atIdx > "ssh://".length) {
      return { provider: "git+url", locator: raw.slice(0, atIdx), version: raw.slice(atIdx + 1) };
    }
    return { provider: "git+url", locator: raw };
  }
  const colonIdx = raw.indexOf(":");
  if (colonIdx < 0) {
    return { provider: "git+url", locator: raw };
  }
  const provider = raw.slice(0, colonIdx);
  const rest = raw.slice(colonIdx + 1);
  const atIdx = rest.lastIndexOf("@");
  if (atIdx > 0) {
    return { provider, locator: rest.slice(0, atIdx), version: rest.slice(atIdx + 1) };
  }
  return { provider, locator: rest };
}

/** Print diagnostic info when daemon fails to start */
function printStartupDiagnostics(logDir: string, stderrPath: string): void {
  console.error();

  // Show stderr output if available
  try {
    if (existsSync(stderrPath)) {
      const stderr = readFileSync(stderrPath, "utf-8").trim();
      if (stderr) {
        const lines = stderr.split("\n").slice(-20);
        console.error(`${YELLOW}Daemon stderr (last ${lines.length} lines):${RESET}`);
        for (const line of lines) {
          console.error(`  ${DIM}${line}${RESET}`);
        }
        console.error();
      }
    }
  } catch { /* ignore */ }

  // Show recent log entries if available
  try {
    const logFile = `${logDir}/tmx.jsonl`;
    if (existsSync(logFile)) {
      const content = readFileSync(logFile, "utf-8").trim();
      if (content) {
        const entries = content.split("\n").slice(-10);
        console.error(`${YELLOW}Recent log entries:${RESET}`);
        for (const raw of entries) {
          try {
            const entry = JSON.parse(raw) as { ts: string; level: string; msg: string };
            const time = entry.ts?.slice(11, 23) ?? "";
            const color = entry.level === "error" ? RED : entry.level === "warn" ? YELLOW : DIM;
            console.error(`  ${DIM}${time}${RESET} ${color}${entry.level}${RESET} ${entry.msg}`);
          } catch {
            console.error(`  ${DIM}${raw.slice(0, 120)}${RESET}`);
          }
        }
        console.error();
      }
    }
  } catch { /* ignore */ }

  console.error(`${CYAN}Suggestions:${RESET}`);
  console.error(`  ${DIM}1.${RESET} Check logs:    ${BOLD}operad logs${RESET}`);
  console.error(`  ${DIM}2.${RESET} Validate config: ${BOLD}operad config${RESET}`);
  console.error(`  ${DIM}3.${RESET} Run foreground: ${BOLD}operad daemon${RESET}`);
  console.error(`  ${DIM}4.${RESET} Check stderr:   ${BOLD}cat ${stderrPath}${RESET}`);
}

/** Validate and print resolved config */
function runConfig(): void {
  const configPath = getConfigFlag();
  const found = findConfigPath(configPath);
  if (!found) {
    console.error(`${RED}No config file found${RESET}`);
    console.error(`Copy operad.toml.example to ~/.config/operad/operad.toml (or ~/.config/tmx/tmx.toml)`);
    process.exit(1);
  }

  console.log(`${DIM}Config: ${found}${RESET}`);
  const errors = validateConfigFile(found);
  if (errors.length > 0) {
    console.error(`${RED}Validation errors:${RESET}`);
    for (const e of errors) {
      console.error(`  ${e}`);
    }
    process.exit(1);
  }

  const config = loadConfig(configPath);
  console.log(`${GREEN}Config valid${RESET}`);
  console.log();

  // Print summary table
  console.log(`${BOLD}Orchestrator${RESET}`);
  console.log(`  socket:           ${config.orchestrator.socket}`);
  console.log(`  state_file:       ${config.orchestrator.state_file}`);
  console.log(`  log_dir:          ${config.orchestrator.log_dir}`);
  console.log(`  health_interval:  ${config.orchestrator.health_interval_s}s`);
  console.log(`  process_budget:   ${config.orchestrator.process_budget}`);
  console.log(`  wake_lock_policy: ${config.orchestrator.wake_lock_policy}`);
  console.log(`  dashboard_port:   ${config.orchestrator.dashboard_port}`);
  console.log(`  memory_warn/crit: ${config.orchestrator.memory_warning_mb}/${config.orchestrator.memory_critical_mb}/${config.orchestrator.memory_emergency_mb} MB`);
  console.log();

  console.log(`${BOLD}ADB${RESET}`);
  console.log(`  enabled:     ${config.adb.enabled}`);
  console.log(`  phantom_fix: ${config.adb.phantom_fix}`);
  console.log(`  boot_delay:  ${config.adb.boot_delay_s}s`);
  console.log();

  console.log(`${BOLD}Battery${RESET}`);
  console.log(`  enabled:     ${config.battery.enabled}`);
  console.log(`  low_thresh:  ${config.battery.low_threshold_pct}%`);
  console.log(`  poll_every:  ${config.battery.poll_interval_s}s`);
  console.log();

  console.log(`${BOLD}Boot${RESET}`);
  console.log(`  auto_start:  ${config.boot.auto_start}`);
  console.log(`  visible:     ${config.boot.visible}`);
  console.log();

  console.log(`${BOLD}Sessions (${config.sessions.length})${RESET}`);
  printSessionTable(config.sessions.map((s) => ({
    name: s.name,
    type: s.type,
    enabled: s.enabled,
    priority: s.priority,
    auto_go: s.auto_go,
    headless: s.headless,
    depends_on: s.depends_on,
  })));
}

/** Migrate repos.conf to operad.toml */
function runMigrate(): void {
  const confPath = subArgs[0] ?? findReposConf();
  if (!confPath) {
    console.error(`${RED}repos.conf not found${RESET}`);
    console.error("Usage: operad migrate [path/to/repos.conf]");
    process.exit(1);
  }

  console.log(`${DIM}Parsing: ${confPath}${RESET}`);
  const entries = parseReposConf(confPath);
  console.log(`Found ${entries.length} entries`);

  const toml = generateToml(entries);

  const outPath = subArgs[1] ?? `${process.env.HOME}/.config/operad/operad.toml`;
  const outDir = outPath.substring(0, outPath.lastIndexOf("/"));
  if (!existsSync(outDir)) {
    mkdirSync(outDir, { recursive: true });
  }

  if (existsSync(outPath)) {
    console.log(`${YELLOW}${outPath} already exists — writing to ${outPath}.new${RESET}`);
    writeFileSync(`${outPath}.new`, toml);
    console.log(`${GREEN}Written to ${outPath}.new${RESET}`);
  } else {
    writeFileSync(outPath, toml);
    console.log(`${GREEN}Written to ${outPath}${RESET}`);
  }

  // Print entries for review
  console.log();
  for (const entry of entries) {
    const status = entry.enabled ? `${GREEN}enabled${RESET}` : `${DIM}disabled${RESET}`;
    const go = entry.auto_go ? ` ${CYAN}auto_go${RESET}` : "";
    console.log(`  ${entry.name}: ${status}${go}`);
  }
}

/** Tail structured logs */
function runLogs(): void {
  const configPath = getConfigFlag();
  try {
    const config = loadConfig(configPath);
    const log = new Logger(config.orchestrator.log_dir);
    const sessionFilter = subArgs[0];
    const entries = log.readTail(50, sessionFilter);

    if (entries.length === 0) {
      console.log(`${DIM}No log entries${sessionFilter ? ` for '${sessionFilter}'` : ""}${RESET}`);
      return;
    }

    for (const entry of entries) {
      const time = entry.ts.slice(11, 23);
      const level = entry.level.toUpperCase().padEnd(5);
      const color = STATUS_COLORS[entry.level] ? "" :
        entry.level === "error" ? RED :
        entry.level === "warn" ? YELLOW :
        entry.level === "info" ? CYAN : DIM;
      const session = entry.session ? ` ${DIM}[${entry.session}]${RESET}` : "";
      console.log(`${DIM}${time}${RESET} ${color}${level}${RESET}${session} ${entry.msg}`);
    }
  } catch (err) {
    console.error(`${RED}${(err as Error).message}${RESET}`);
    process.exit(1);
  }
}

/** Show recent projects — works with or without daemon */
async function runRecentOrIpc(): Promise<void> {
  const configPath = getConfigFlag();
  const client = getClient(configPath);
  const count = subArgs[0] ? parseInt(subArgs[0], 10) : 20;

  // Try daemon first (has enriched status info)
  if (await client.isRunning()) {
    const resp = await client.send({ cmd: "recent", count });
    if (resp.ok) {
      formatOutput("recent", resp.data);
      return;
    }
  }

  // Fallback: parse history.jsonl directly (no running/registered status)
  const home = process.env.HOME ?? "";
  const historyPath = join(home, ".claude", "history.jsonl");
  const projects = parseRecentProjects(historyPath, 1000);

  if (projects.length === 0) {
    console.log(`${DIM}No recent projects found${RESET}`);
    return;
  }

  console.log(`${BOLD}Recent projects${RESET} ${DIM}(daemon not running — status unavailable)${RESET}`);
  for (const p of projects.slice(0, count)) {
    const shortPath = p.path.startsWith(home) ? "~" + p.path.slice(home.length) : p.path;
    const ago = timeSince(p.last_active);
    console.log(`  ${p.name.padEnd(20)} ${shortPath.padEnd(40)} ${DIM}${ago} ago${RESET}`);
  }
}

/** Send a command to the daemon via IPC */
async function runIpcCommand(): Promise<void> {
  const configPath = getConfigFlag();
  const client = getClient(configPath);

  // Check daemon is running
  const running = await client.isRunning();
  if (!running) {
    console.error(`${RED}Daemon not running. Start with: operad stream${RESET}`);
    process.exit(1);
  }

  // If socket was cleaned (Termux crash) but daemon is alive via HTTP,
  // ask daemon to re-create socket immediately via HTTP, then wait briefly.
  const socketPath = client.socketPath;
  if (!existsSync(socketPath)) {
    console.log(`${DIM}Socket missing (Termux crash?) — requesting daemon re-create it...${RESET}`);
    try {
      // /api is token-gated; without the header this POST is a silent 401
      // and the socket is never re-created.
      await fetch("http://127.0.0.1:18970/api/fix-socket", {
        method: "POST",
        headers: await dashboardAuthHeaders(),
      });
    } catch { /* daemon will self-heal on next sweep anyway */ }
    // Brief wait for socket file to appear
    for (let i = 0; i < 5; i++) {
      await sleep(500);
      if (existsSync(socketPath)) break;
    }
    if (!existsSync(socketPath)) {
      console.error(`${RED}Socket not re-created. Try: operad shutdown && operad stream${RESET}`);
      process.exit(1);
    }
    console.log(`${GREEN}Socket re-created${RESET}`);
  }

  let cmd: IpcCommand;

  switch (command) {
    case "status":
      cmd = { cmd: "status", name: subArgs[0] };
      break;
    case "start":
      cmd = { cmd: "start", name: subArgs[0] };
      break;
    case "stop":
      cmd = { cmd: "stop", name: subArgs[0] };
      break;
    case "restart":
      cmd = { cmd: "restart", name: subArgs[0] };
      break;
    case "health":
      cmd = { cmd: "health" };
      break;
    case "shutdown":
      cmd = { cmd: "shutdown", kill: args.includes("--kill") };
      break;
    case "memory":
      cmd = { cmd: "memory" };
      break;
    case "go":
      if (!subArgs[0]) {
        console.error(`Usage: operad go <session-name>`);
        process.exit(1);
      }
      cmd = { cmd: "go", name: subArgs[0] };
      break;
    case "send":
      if (!subArgs[0] || !subArgs[1]) {
        console.error(`Usage: operad send <session-name> <text>`);
        process.exit(1);
      }
      cmd = { cmd: "send", name: subArgs[0], text: subArgs.slice(1).join(" ") };
      break;
    case "tabs":
      cmd = { cmd: "tabs", names: subArgs.length ? subArgs : undefined };
      break;
    case "open": {
      if (!subArgs[0]) {
        console.error(
          `Usage: operad open <path> [--name <n>] [--auto-go] [--priority N] [--new] ` +
          `[--runtime ${RUNTIME_IDS.join("|")}]`,
        );
        process.exit(1);
      }
      // --runtime picks the agent to launch (default Claude Code) and is
      // persisted with the session, so a restart brings back the same tool.
      const runtimeFlag = getFlag(subArgs, "--runtime");
      if (runtimeFlag && !RUNTIME_IDS.includes(runtimeFlag as SessionType)) {
        console.error(`Unknown runtime '${runtimeFlag}' — expected one of: ${RUNTIME_IDS.join(", ")}`);
        process.exit(1);
      }
      cmd = {
        cmd: "open",
        path: subArgs[0],
        name: getFlag(subArgs, "--name"),
        auto_go: subArgs.includes("--auto-go"),
        priority: getFlag(subArgs, "--priority") ? parseInt(getFlag(subArgs, "--priority")!, 10) : undefined,
        // Without --new, an existing session for the same path is reused/started
        // instead of creating a `<name>-2` duplicate. --new forces multi-instance.
        force_new: subArgs.includes("--new"),
        runtime: runtimeFlag ? (runtimeFlag as SessionType) : undefined,
      };
      break;
    }
    case "close":
      if (!subArgs[0]) {
        console.error(`Usage: operad close <name>`);
        process.exit(1);
      }
      cmd = { cmd: "close", name: subArgs[0] };
      break;
    case "autostart": {
      // operad autostart <name> [on|off]  — toggle the ⭐ pin (default on).
      if (!subArgs[0]) {
        console.error(`Usage: operad autostart <name> [on|off]`);
        process.exit(1);
      }
      const flag = (subArgs[1] ?? "on").toLowerCase();
      if (!["on", "off", "true", "false", "1", "0"].includes(flag)) {
        console.error(`Usage: operad autostart <name> [on|off]`);
        process.exit(1);
      }
      cmd = {
        cmd: "autostart",
        name: subArgs[0],
        enabled: flag === "on" || flag === "true" || flag === "1",
      };
      break;
    }
    case "dedupe":
      // Drop suffixed duplicate registry/config entries for paths where multiple
      // names map to the same project. Use --dry-run to preview.
      cmd = {
        cmd: "dedupe",
        dry_run: subArgs.includes("--dry-run") || subArgs.includes("-n"),
      };
      break;
    case "recent":
      cmd = { cmd: "recent", count: subArgs[0] ? parseInt(subArgs[0], 10) : undefined };
      break;
    case "suspend":
      if (!subArgs[0]) {
        console.error(`Usage: operad suspend <session-name>`);
        process.exit(1);
      }
      cmd = { cmd: "suspend", name: subArgs[0] };
      break;
    case "resume":
      if (!subArgs[0]) {
        console.error(`Usage: operad resume <session-name>`);
        process.exit(1);
      }
      cmd = { cmd: "resume", name: subArgs[0] };
      break;
    case "unfreeze":
      if (!subArgs[0]) {
        console.error(`Usage: operad unfreeze <session-name>`);
        process.exit(1);
      }
      cmd = { cmd: "unfreeze", name: subArgs[0] };
      break;
    case "suspend-others":
      if (!subArgs[0]) {
        console.error(`Usage: operad suspend-others <session-to-keep>`);
        process.exit(1);
      }
      cmd = { cmd: "suspend-others", name: subArgs[0] };
      break;
    case "suspend-all":
      cmd = { cmd: "suspend-all" };
      break;
    case "resume-all":
      cmd = { cmd: "resume-all" };
      break;
    case "register":
      cmd = { cmd: "register", path: subArgs[0] || undefined };
      break;
    case "clone":
      if (!subArgs[0]) {
        console.error(`Usage: operad clone <url> [--name <n>]`);
        process.exit(1);
      }
      cmd = { cmd: "clone", url: subArgs[0], name: getFlag(subArgs, "--name") };
      break;
    case "create":
      if (!subArgs[0]) {
        console.error(`Usage: operad create <name>`);
        process.exit(1);
      }
      cmd = { cmd: "create", name: subArgs[0] };
      break;
    default:
      // Try as fuzzy session name → status
      cmd = { cmd: "status", name: command };
      break;
  }

  const resp = await client.send(cmd);

  if (!resp.ok) {
    console.error(`${RED}${resp.error}${RESET}`);
    process.exit(1);
  }

  // Format output based on command
  formatOutput(command, resp.data);
}

// -- Output formatting --------------------------------------------------------

function formatOutput(cmd: string, data: unknown): void {
  if (!data) return;

  switch (cmd) {
    case "status": {
      const d = data as Record<string, unknown>;
      if (d.session) {
        // Single session detail
        const detail = data as SessionDetailData;
        formatSingleSession(detail.session, detail.config);
      } else {
        // All sessions overview
        formatDaemonStatus(data as DaemonStatusData);
      }
      break;
    }

    case "health": {
      if (Array.isArray(data)) {
        for (const r of data as HealthResult[]) {
          const icon = r.healthy ? `${GREEN}ok${RESET}` : `${RED}fail${RESET}`;
          console.log(`  ${icon}  ${r.session.padEnd(20)} ${r.message} ${DIM}(${r.duration_ms}ms)${RESET}`);
        }
        if (data.length === 0) {
          console.log(`${DIM}No sessions to check${RESET}`);
        }
      }
      break;
    }

    case "tabs": {
      const t = data as { restored: number; skipped: number };
      console.log(`${GREEN}Restored: ${t.restored}${RESET}  ${DIM}Skipped: ${t.skipped}${RESET}`);
      break;
    }

    case "memory": {
      formatMemory(data as MemoryData);
      break;
    }

    case "recent": {
      if (Array.isArray(data)) {
        const projects = data as RecentProject[];
        if (projects.length === 0) {
          console.log(`${DIM}No recent projects found${RESET}`);
          break;
        }
        console.log(`${BOLD}Recent projects${RESET}`);
        const home = process.env.HOME ?? "";
        for (const p of projects) {
          const shortPath = p.path.startsWith(home) ? "~" + p.path.slice(home.length) : p.path;
          const statusColor = p.status === "running" ? GREEN
            : p.status === "registered" ? CYAN
            : p.status === "config" ? DIM
            : YELLOW;
          const statusLabel = `${statusColor}${p.status}${RESET}`;
          const ago = timeSince(p.last_active);
          console.log(`  ${p.name.padEnd(20)} ${shortPath.padEnd(40)} [${statusLabel}] ${DIM}${ago} ago${RESET}`);
        }
      }
      break;
    }

    default:
      if (typeof data === "string") {
        console.log(data);
      } else {
        console.log(JSON.stringify(data, null, 2));
      }
  }
}

function formatDaemonStatus(data: DaemonStatusData): void {
  const uptimeMs = Date.now() - new Date(data.daemon_start).getTime();
  const uptime = formatDuration(uptimeMs);

  console.log(`${BOLD}operad daemon${RESET} ${DIM}uptime ${uptime}${RESET}`);
  console.log(`  boot: ${data.boot_complete ? `${GREEN}complete${RESET}` : `${YELLOW}pending${RESET}`}`);
  console.log(`  adb:  ${data.adb_fixed ? `${GREEN}fixed${RESET}` : `${YELLOW}not fixed${RESET}`}`);
  console.log(`  wake: ${data.wake_lock ? `${GREEN}held${RESET}` : `${DIM}released${RESET}`}`);

  console.log(`  procs: ${DIM}${data.procs.phantom_procs} phantom${RESET}`);

  // Show memory if available
  if (data.memory) {
    const m = data.memory;
    const pressureColor = m.pressure === "emergency" || m.pressure === "critical" ? RED
      : m.pressure === "warning" ? YELLOW : GREEN;
    console.log(`  mem:   ${pressureColor}${m.available_mb}MB free${RESET} / ${m.total_mb}MB (${m.pressure})`);
  }

  // Show battery if available
  if (data.battery) {
    const bat = data.battery;
    const batColor = bat.percentage <= 10 ? RED : bat.percentage <= 25 ? YELLOW : GREEN;
    const chargeIcon = bat.charging ? `${GREEN}charging${RESET}` : `${DIM}discharging${RESET}`;
    const radios = bat.radios_disabled ? ` ${RED}radios off${RESET}` : "";
    console.log(`  bat:   ${batColor}${bat.percentage}%${RESET} ${chargeIcon} ${DIM}${bat.temperature.toFixed(0)}°C${RESET}${radios}`);
  }
  console.log();

  // Session table
  if (data.sessions?.length > 0) {
    const header = `${"NAME".padEnd(22)} ${"STATUS".padEnd(18)} ${"ACT".padEnd(8)} ${"RSS".padEnd(8)} ${"UPTIME".padEnd(10)} HEALTH`;
    console.log(`${DIM}${header}${RESET}`);

    for (const s of data.sessions) {
      const status = STATUS_COLORS[s.status] ?? s.status;
      const uptime = s.uptime ?? "-";
      // Activity indicator — suspended overrides activity classification
      const actIcon = (s as { suspended?: boolean }).suspended ? `${CYAN}paused${RESET}`
        : s.activity === "active" ? `${GREEN}run${RESET}`
        : s.activity === "idle" ? `${YELLOW}idle${RESET}`
        : s.activity === "stopped" ? `${DIM}stop${RESET}`
        : `${DIM}-${RESET}`;
      // RSS display
      const rss = s.rss_mb != null ? `${s.rss_mb}MB` : "-";
      const health = s.last_health_check
        ? (s.consecutive_failures > 0
          ? `${RED}${s.consecutive_failures} fail${RESET}`
          : `${GREEN}ok${RESET}`)
        : `${DIM}-${RESET}`;
      console.log(`${s.name.padEnd(22)} ${padVisible(status, 18)} ${padVisible(actIcon, 8)} ${rss.padEnd(8)} ${uptime.padEnd(10)} ${health}`);
    }
  }
}

/** padEnd by visible width: color codes (absent when stdout is not a TTY)
 *  must not count, or the columns drift between colored and plain output. */
function padVisible(text: string, width: number): string {
  const visible = text.replace(/\x1b\[[0-9;]*m/g, "").length;
  return text + " ".repeat(Math.max(0, width - visible));
}

/** Format memory command output */
function formatMemory(data: MemoryData): void {
  const m = data.system;
  const pressureColor = m.pressure === "emergency" || m.pressure === "critical" ? RED
    : m.pressure === "warning" ? YELLOW : GREEN;

  console.log(`${BOLD}System Memory${RESET}`);
  console.log(`  total:     ${m.total_mb} MB`);
  console.log(`  available: ${pressureColor}${m.available_mb} MB${RESET}`);
  console.log(`  used:      ${m.used_pct}%`);
  console.log(`  pressure:  ${pressureColor}${m.pressure}${RESET}`);
  if (m.swap_total_mb > 0) {
    console.log(`  swap:      ${m.swap_free_mb}/${m.swap_total_mb} MB free`);
  }
  console.log();

  // Per-session RSS
  const sessionsWithRss = data.sessions.filter((s) => s.rss_mb !== null);
  if (sessionsWithRss.length > 0) {
    console.log(`${BOLD}Session Memory${RESET}`);
    const header = `${"NAME".padEnd(22)} ${"RSS".padEnd(10)} ACTIVITY`;
    console.log(`${DIM}${header}${RESET}`);

    // Sort by RSS descending
    sessionsWithRss.sort((a, b) => (b.rss_mb ?? 0) - (a.rss_mb ?? 0));

    let totalRss = 0;
    for (const s of sessionsWithRss) {
      const rss = `${s.rss_mb}MB`;
      const actIcon = s.activity === "active" ? `${GREEN}active${RESET}`
        : s.activity === "idle" ? `${YELLOW}idle${RESET}`
        : s.activity === "stopped" ? `${DIM}stopped${RESET}`
        : `${DIM}unknown${RESET}`;
      console.log(`  ${s.name.padEnd(20)} ${rss.padEnd(10)} ${actIcon}`);
      totalRss += s.rss_mb ?? 0;
    }
    console.log(`${DIM}${"".padEnd(22)} ${(totalRss + "MB").padEnd(10)} total${RESET}`);
  } else {
    console.log(`${DIM}No session memory data available${RESET}`);
  }
}

function formatSingleSession(session: SessionDetailData["session"], config: SessionDetailData["config"]): void {
  console.log(`${BOLD}${session.name}${RESET}`);
  console.log(`  status:     ${STATUS_COLORS[session.status] ?? session.status}`);
  console.log(`  type:       ${config?.type ?? "-"}`);
  console.log(`  uptime:     ${session.uptime_start ? formatDuration(Date.now() - new Date(session.uptime_start).getTime()) : "-"}`);
  console.log(`  restarts:   ${session.restart_count}`);
  console.log(`  health:     ${session.last_health_check ? `checked ${timeSince(session.last_health_check)} ago` : "never"}`);
  if (session.consecutive_failures > 0) {
    console.log(`  failures:   ${RED}${session.consecutive_failures}${RESET}`);
  }
  if (session.last_error) {
    console.log(`  last error: ${RED}${session.last_error}${RESET}`);
  }
  if (config?.depends_on && config.depends_on.length > 0) {
    console.log(`  depends_on: ${config.depends_on.join(", ")}`);
  }
  if (config?.path) {
    console.log(`  path:       ${DIM}${config.path}${RESET}`);
  }
}

/** Print a table of sessions (for config command) */
function printSessionTable(sessions: ConfigSessionRow[]): void {
  const header = `${"NAME".padEnd(22)} ${"TYPE".padEnd(10)} ${"PRI".padEnd(5)} ${"FLAGS".padEnd(20)} DEPS`;
  console.log(`${DIM}${header}${RESET}`);

  for (const s of sessions) {
    const flags: string[] = [];
    if (!s.enabled) flags.push(`${DIM}disabled${RESET}`);
    if (s.auto_go) flags.push(`${CYAN}auto_go${RESET}`);
    if (s.headless) flags.push(`${DIM}headless${RESET}`);
    const flagStr = flags.join(" ") || `${DIM}-${RESET}`;
    const deps = s.depends_on?.length > 0 ? s.depends_on.join(", ") : `${DIM}-${RESET}`;
    console.log(`${s.name.padEnd(22)} ${s.type.padEnd(10)} ${String(s.priority).padEnd(5)} ${flagStr.padEnd(29)} ${deps}`);
  }
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `${d}d ${h % 24}h`;
  if (h > 0) return `${h}h ${m % 60}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

function timeSince(iso: string): string {
  return formatDuration(Date.now() - new Date(iso).getTime());
}

// -- Helpers ------------------------------------------------------------------

/** Get an IPC client configured from the config file */
function getClient(configPath?: string): IpcClient {
  try {
    const config = loadConfig(configPath);
    return new IpcClient(config.orchestrator.socket);
  } catch {
    // Fallback: use platform default socket path
    return new IpcClient(detectPlatform().defaultSocketPath());
  }
}

/** Extract --config flag from args */
function getConfigFlag(): string | undefined {
  const idx = args.indexOf("--config");
  if (idx >= 0 && args[idx + 1]) return args[idx + 1];
  const shortIdx = args.indexOf("-c");
  if (shortIdx >= 0 && args[shortIdx + 1]) return args[shortIdx + 1];
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Extract a flag value from args (e.g., --name foo → "foo") */
function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1]) return args[idx + 1];
  return undefined;
}

function printHelp(): void {
  console.log(`${BOLD}operad${RESET} — Tmux session orchestrator for Termux

${BOLD}USAGE${RESET}
  operad [command] [args...]

${BOLD}COMMANDS${RESET}
  ${CYAN}status${RESET} [name]         Session table with status/uptime/health/restarts
  ${CYAN}start${RESET} [name]          Start all or one session (resolves dependencies)
  ${CYAN}stop${RESET} [name]           Graceful stop (reverse dependency order)
  ${CYAN}restart${RESET} [name]        Stop then start
  ${CYAN}stream${RESET}                Full sequence: daemon + ADB fix + start all + cron
  ${CYAN}health${RESET}                Run health sweep now
  ${CYAN}memory${RESET}                System memory + per-session RSS + pressure level
  ${CYAN}logs${RESET} [name]           Tail structured logs
  ${CYAN}tabs${RESET} [name...]        Restore Termux UI tabs for running sessions
  ${CYAN}config${RESET}                Validate and print resolved config
  ${CYAN}migrate${RESET} [path]        Convert repos.conf to operad.toml
  ${CYAN}open${RESET} <path> [opts]     Register and start a dynamic Claude session
  ${CYAN}close${RESET} <name>          Stop and unregister a dynamic session
  ${CYAN}recent${RESET} [count]        Show recently active Claude projects
  ${CYAN}suspend${RESET} <name>         Freeze a session (SIGSTOP — zero CPU, swappable RAM)
  ${CYAN}resume${RESET} <name>         Unfreeze a suspended session (SIGCONT)
  ${CYAN}unfreeze${RESET} <name>       Make an unresponsive session take keys: continue stopped
                         processes, leave copy mode, re-enable pane input
  ${CYAN}suspend-others${RESET} <name> Suspend all except named session (free RAM for builds)
  ${CYAN}suspend-all${RESET}           Suspend all running sessions
  ${CYAN}resume-all${RESET}            Resume all suspended sessions
  ${CYAN}go${RESET} <name>             Send "go" to a Claude session
  ${CYAN}send${RESET} <name> <text>    Send arbitrary text to a session
  ${CYAN}daemon${RESET}                Start daemon (foreground)
  ${CYAN}shutdown${RESET}              Exit daemon (sessions left for adoption by next daemon)
  ${CYAN}shutdown --kill${RESET}       Exit daemon + kill all tmux sessions
  ${CYAN}upgrade${RESET}               Rebuild, shutdown daemon, let watchdog auto-restart
  ${CYAN}doctor${RESET}                Diagnose install issues and report fix steps
  ${CYAN}init${RESET}                  Generate a minimal config at ~/.config/operad/operad.toml
  ${CYAN}token${RESET}                 Print the dashboard URL + access token (--raw for token only)
  ${CYAN}install-tmux${RESET}          Install tmux via the platform's package manager (prompts on TTY)
  ${CYAN}watch${RESET}                 Live-update session status in the terminal (Ctrl+C to exit)
  ${CYAN}switchboard reset${RESET}     Reset cognitive/OODA/mindMeld to opt-in defaults

${BOLD}OPTIONS${RESET}
  -c, --config <path>  Config file path (default: ~/.config/operad/operad.toml)
  -h, --help           Show this help
  -v, --version        Show version

${BOLD}STREAM OPTIONS${RESET}
  --attach             Attach this terminal to tmux once boot finishes
  --no-watchdog        Don't start the supervision watchdog for this run
                       (permanently: [operad] auto_watchdog = false)

${BOLD}EXAMPLES${RESET}
  operad stream            # Start everything (daemon + sessions + dashboard)
  operad status clev       # Fuzzy match → cleverkeys status
  operad go clev           # Send "go" to cleverkeys
  operad restart play      # Restart playwright
  operad tabs              # Restore UI tabs for all non-headless sessions
`);
}

function printVersion(): void {
  // Resolve package.json relative to the installed bundle location.
  // On Windows, URL.pathname returns "/D:/..." which readFileSync rejects —
  // use realpathSync + path.join to stay cross-platform and to follow the
  // /usr/local/bin/tmx symlink when installed globally.
  const candidates = [
    join(dirname(realpathSync(__filename)), "..", "package.json"),
    join(dirname(__filename), "..", "package.json"),
  ];
  for (const p of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(p, "utf-8")) as { version?: string };
      if (pkg.version) {
        console.log(`operad v${pkg.version}`);
        return;
      }
    } catch { /* try next candidate */ }
  }
  console.log("operad v?.?.? (package.json not found)");
}
