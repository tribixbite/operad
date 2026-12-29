/**
 * detect.ts — work out which agent is actually running in a pane.
 *
 * operad launches a session's agent by sending a command into a tmux pane
 * that is otherwise an ordinary shell. Nothing stops the person at the
 * keyboard from quitting that agent and starting a different one — running
 * `agy` or `codex` in a session operad opened for Claude Code is a normal
 * thing to do.
 *
 * Until the session is restarted that costs nothing, because operad only
 * supervises the pane. On a restart (or the next boot) it replays the
 * CONFIGURED runtime's startup command, so the session came back as Claude
 * Code and whatever the user had been using was gone. Recognising the
 * running tool is what lets the restore match what was there.
 *
 * Matching is on process command lines, which is the one place the answer is
 * unambiguous: pane titles lag, `pane_current_command` reports `node` for
 * anything node-based, and a TUI's own output is a moving target.
 *
 * One exception: an agent shipped as a bun single-file executable and started
 * through a bun runner. On Termux, Claude Code runs as
 * `…/.bun/bin/bun-termux --dangerously-skip-permissions` — no "claude" in
 * the command line at all; the real binary is only in the process's
 * BUN_BINARY_PATH. For bun launchers the snapshot therefore also records that
 * path (resolveEmbeddedBinaries), and detection reads the agent from its file
 * name. The variable is set by the agent's launcher for the agent itself; the
 * bun wrapper unsets it, so bun tools the agent spawns do not carry it.
 */

import { spawnSync } from "node:child_process";
import type { SessionType } from "../types.js";

/**
 * Signatures, most specific first.
 *
 * Order matters for substring collisions: the Antigravity launcher's path
 * (`.../claude-channel/dist/antigravity-cli.js` on the author's machine)
 * contains the word "claude", so it has to be tested before anything that
 * looks for Claude Code. The Claude pattern additionally requires the
 * binary name to end a path segment, which `claude-channel` does not.
 */
const RUNTIME_SIGNATURES: ReadonlyArray<{ runtime: SessionType; pattern: RegExp }> = [
  { runtime: "agy", pattern: /(?:^|[\s/])antigravity(?:-cli)?(?:\.js)?(?:\s|$)|(?:^|[\s/])agy(?:\s|$)/ },
  { runtime: "codex", pattern: /(?:^|[\s/])codex(?:\s|$)/ },
  { runtime: "opencode", pattern: /(?:^|[\s/])opencode(?:\s|$)/ },
  { runtime: "claude", pattern: /(?:^|[\s/])claude(?:\s|$)/ },
];

/** A single `ps` snapshot: command lines plus the parent→children graph. */
export interface ProcessSnapshot {
  argsByPid: Map<number, string>;
  childrenByPid: Map<number, number[]>;
  /**
   * For bun-launched processes: the single-file executable bun is running
   * (BUN_BINARY_PATH). Filled by resolveEmbeddedBinaries; absent otherwise.
   */
  binaryByPid?: Map<number, string>;
}

/** Reads one environment variable of a process; null when unknown. */
export type ProcessEnvReader = (pid: number, name: string) => string | null;

/** argv[0] of a bun runner (`bun`, `bun-termux`), with or without a directory. */
const BUN_LAUNCHER = /^(?:\S*\/)?bun(?:-termux)?(?:\s|$)/;

/** Whether a command line is a bun runner, judged by argv[0] alone. */
export function isBunLauncher(args: string): boolean {
  return BUN_LAUNCHER.test(args);
}

/**
 * Agent a single-file executable belongs to, from its file name:
 * `claude`, `claude-binary`, `claude-2.1.358`, `opencode-linux-arm64` …
 * The name must start with the agent's and then end or continue with
 * `-`, `.` or `_`, so `claudex` or a directory called `.claude` do not count.
 */
export function detectRuntimeFromBinaryPath(path: string): SessionType | null {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const m = /^(claude|codex|opencode|agy|antigravity)(?:[-._]|$)/.exec(base);
  if (!m) return null;
  return m[1] === "antigravity" ? "agy" : (m[1] as SessionType);
}

/**
 * Record BUN_BINARY_PATH for every bun launcher whose command line names no
 * agent. One environ read per bun process, not per process in the table.
 */
export function resolveEmbeddedBinaries(snapshot: ProcessSnapshot, readEnv: ProcessEnvReader): void {
  const binaries = snapshot.binaryByPid ?? new Map<number, string>();
  for (const [pid, args] of snapshot.argsByPid) {
    if (!isBunLauncher(args) || detectRuntimeFromArgs(args)) continue;
    const path = readEnv(pid, "BUN_BINARY_PATH");
    if (path) binaries.set(pid, path);
  }
  snapshot.binaryByPid = binaries;
}

/** How deep below the pane's shell to look for an agent process. */
const DETECT_MAX_DEPTH = 6;

/**
 * Identify the agent a single command line belongs to, or null if it is
 * not a recognised agent (a shell, a build, the daemon itself).
 */
export function detectRuntimeFromArgs(args: string): SessionType | null {
  if (!args) return null;
  for (const { runtime, pattern } of RUNTIME_SIGNATURES) {
    if (pattern.test(args)) return runtime;
  }
  return null;
}

/**
 * Parse `ps -eo pid,ppid,args` output into a snapshot.
 *
 * Separate from the spawn so it can be tested without a process table.
 */
export function parseProcessSnapshot(output: string): ProcessSnapshot {
  const argsByPid = new Map<number, string>();
  const childrenByPid = new Map<number, number[]>();

  for (const line of output.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue; // header row, or a line `ps` wrapped
    const pid = parseInt(match[1], 10);
    const ppid = parseInt(match[2], 10);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    argsByPid.set(pid, match[3].trim());
    const siblings = childrenByPid.get(ppid);
    if (siblings) siblings.push(pid);
    else childrenByPid.set(ppid, [pid]);
  }

  return { argsByPid, childrenByPid };
}

/**
 * Find the agent running under a pane's shell.
 *
 * Breadth-first from the pane PID so the agent the user launched is found
 * before anything IT spawned — an agent that shells out to another agent
 * (a subagent, a `claude -p` call inside a script) must not be mistaken for
 * the session's own runtime. The pane PID itself is skipped: operad's own
 * startup command is on the shell's command line in some shells, and would
 * answer with the runtime we are trying to re-derive.
 */
export function detectRuntimeForPane(
  panePid: number,
  snapshot: ProcessSnapshot,
): SessionType | null {
  let frontier = snapshot.childrenByPid.get(panePid) ?? [];
  const seen = new Set<number>([panePid]);

  for (let depth = 0; depth < DETECT_MAX_DEPTH && frontier.length > 0; depth++) {
    const next: number[] = [];
    for (const pid of frontier) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      const binary = snapshot.binaryByPid?.get(pid);
      const runtime = detectRuntimeFromArgs(snapshot.argsByPid.get(pid) ?? "")
        ?? (binary ? detectRuntimeFromBinaryPath(binary) : null);
      if (runtime) return runtime;
      next.push(...(snapshot.childrenByPid.get(pid) ?? []));
    }
    frontier = next;
  }

  return null;
}

/**
 * Snapshot the whole process table in one `ps` call.
 *
 * One spawn per poll for the entire machine, rather than per session or per
 * process: operad's monitor already walks each session's tree for RSS, and
 * this keeps runtime detection from multiplying that cost. Returns an empty
 * snapshot when `ps` is unavailable, which callers read as "don't know" and
 * leave the configured runtime alone.
 *
 * With `readEnv`, bun launchers also get their embedded binary resolved
 * (see resolveEmbeddedBinaries), so bun-packaged agents are recognised.
 */
export function snapshotProcesses(readEnv?: ProcessEnvReader): ProcessSnapshot {
  try {
    const result = spawnSync("ps", ["-eo", "pid,ppid,args"], {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.status !== 0 || !result.stdout) {
      return { argsByPid: new Map(), childrenByPid: new Map() };
    }
    const snapshot = parseProcessSnapshot(result.stdout);
    if (readEnv) resolveEmbeddedBinaries(snapshot, readEnv);
    return snapshot;
  } catch {
    return { argsByPid: new Map(), childrenByPid: new Map() };
  }
}
