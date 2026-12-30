/**
 * adb-reconnect.ts — reattach `[[adb.device]]` test devices that dropped off.
 *
 * A LAN test phone falls off adb whenever it, or this host, rejoins Wi-Fi,
 * reboots, or has its adbd restarted (`adb tcpip` from another tool). It then
 * stays off until someone runs `adb connect` again: adb does not retry a TCP
 * transport by itself. The dashboard tile shows it red or yellow, but every
 * agent using the device meanwhile gets "device not found".
 *
 * Every `adb.device_reconnect_s` the daemon checks each configured device on
 * the server it is configured on and, when it is not online THERE, dials
 * `host:port` (host:5555 when no port is set) — but only after a TCP probe of
 * that port answers. An unreachable phone (off, out of range, on another
 * port) is skipped, so adb never blocks on a dead address. Online on some
 * other server does not count: agents use `adb -P <server>`, and a phone the
 * shared server re-attached (e.g. a cron re-pin) is still missing from the
 * private one.
 *
 * Failed attempts back off per device (interval × 2ⁿ, capped), so a phone
 * that is reachable but refuses (unauthorized key, wireless debugging off)
 * is not hammered. `unauthorized` is never retried: it needs a tap on the
 * phone.
 */

import {
  DEFAULT_ADB_SERVER,
  matchExpectedDevices,
  probeTcp,
  reconnectTarget,
  type AdbServerListing,
} from "./adb-devices.js";
import { connectSucceeded, type AdbDirectory } from "./adb-directory.js";
import type { AdbExpectedDevice } from "./types.js";

/** Longest wait between attempts for one device, however often it failed. */
export const MAX_RECONNECT_BACKOFF_MS = 30 * 60_000;

/** What to do for one device this round. */
export interface ReconnectStep {
  name: string;
  server: number;
  /** host:port to `adb connect`. */
  target: string;
  /** A stale serial for this device on `server` to `adb disconnect` first (offline transport). */
  dropSerial: string | null;
}

/** Per-device attempt bookkeeping kept between rounds. */
export interface ReconnectHistory {
  /** When the last attempt ran (ms). */
  lastAttempt: number;
  /** Consecutive failed attempts. */
  failures: number;
}

/** Delay before the next attempt after `failures` consecutive failures. */
export function backoffMs(intervalMs: number, failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(intervalMs * 2 ** (failures - 1), MAX_RECONNECT_BACKOFF_MS);
}

/**
 * Decide which devices to dial this round (pure; no adb, no network).
 *
 * A device is a candidate when, on its configured server, it is missing or
 * offline. Its backoff must also have run out.
 */
export function planReconnects(
  devices: readonly AdbExpectedDevice[],
  listings: readonly AdbServerListing[],
  history: ReadonlyMap<string, ReconnectHistory>,
  now: number,
  intervalMs: number,
  knownHosts: Readonly<Record<string, string>> = {},
): ReconnectStep[] {
  const steps: ReconnectStep[] = [];
  for (const dev of devices) {
    const server = dev.server ?? DEFAULT_ADB_SERVER;
    const own = listings.find((l) => l.server === server) ?? { server, devices: [] };
    const status = matchExpectedDevices([dev], [own], knownHosts)[0];
    if (status.status === "online" || status.status === "unauthorized") continue;
    const h = history.get(dev.name);
    if (h && now - h.lastAttempt < backoffMs(intervalMs, h.failures)) continue;
    steps.push({
      name: dev.name,
      server,
      target: reconnectTarget(dev, knownHosts[dev.name] ?? dev.host),
      dropSerial: status.status === "offline" ? status.serial : null,
    });
  }
  return steps;
}

/** Logger surface used here (the daemon's Logger satisfies it). */
interface ReconnectLog {
  info(msg: string, extra?: Record<string, unknown>): void;
  debug(msg: string, extra?: Record<string, unknown>): void;
}

/** Dependencies, injectable for tests. */
export interface AdbReconnectDeps {
  /** Lists servers (with hardware serials), remembers addresses, searches the LAN. */
  directory: AdbDirectory;
  devices: () => readonly AdbExpectedDevice[];
  intervalMs: () => number;
  /** Minimum time between LAN searches for devices on no server; 0 = never search. */
  scanIntervalMs?: () => number;
  log: ReconnectLog;
  /** Called after a device on the shared server reattached (the daemon's serial cache). */
  onSharedServerChange?: () => void;
  now?: () => number;
  probe?: (host: string, port: number) => Promise<boolean>;
}

/** Periodic reattach loop for configured test devices. */
export class AdbAutoReconnect {
  private history = new Map<string, ReconnectHistory>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private lastScan = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;
  private readonly probe: (host: string, port: number) => Promise<boolean>;

  constructor(private readonly deps: AdbReconnectDeps) {
    this.now = deps.now ?? Date.now;
    this.probe = deps.probe ?? ((host, port) => probeTcp(host, port, 1500));
  }

  /** Start the loop; the first round runs after one interval. No-op when the interval is 0. */
  start(): void {
    this.stop();
    const ms = this.deps.intervalMs();
    if (ms <= 0) return;
    this.timer = setTimeout(() => {
      void this.tick().finally(() => {
        if (this.timer !== null) this.start();
      });
    }, ms);
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * One round. Returns the steps attempted and whether each succeeded.
   * Overlapping rounds are skipped (a slow adb must not stack them).
   */
  async tick(): Promise<Array<{ step: ReconnectStep; ok: boolean; message: string }>> {
    if (this.running) return [];
    this.running = true;
    try {
      const devices = this.deps.devices();
      if (devices.length === 0) return [];
      const dir = this.deps.directory;
      // Also learns the current address of every device found by serial.
      const listings = await dir.listings(devices);
      dir.match(devices, listings);
      // Names no longer configured lose their history.
      for (const name of this.history.keys()) {
        if (!devices.some((d) => d.name === name)) this.history.delete(name);
      }
      // A device that is fine on its server needs no backoff any more.
      const now = this.now();
      const known = dir.knownHosts();
      const steps = planReconnects(devices, listings, this.history, now, this.deps.intervalMs(), known);
      const pending = new Set(steps.map((s) => s.name));
      for (const d of devices) {
        const own = listings.find((l) => l.server === (d.server ?? DEFAULT_ADB_SERVER));
        if (!pending.has(d.name) && own && matchExpectedDevices([d], [own], known)[0].status === "online") {
          this.history.delete(d.name);
        }
      }

      const results: Array<{ step: ReconnectStep; ok: boolean; message: string }> = [];
      for (const step of steps) {
        const [host, portStr] = splitTarget(step.target);
        if (!(await this.probe(host, Number(portStr)))) {
          // Not reachable: nothing adb can do. Not counted as a failure, so
          // a phone that comes back is picked up on the next round.
          this.deps.log.debug(`adb auto-reconnect: ${step.name} (${step.target}) not reachable`);
          continue;
        }
        if (step.dropSerial) await dir.adb(step.server, ["disconnect", step.dropSerial], 5000);
        const out = await dir.adb(step.server, ["connect", step.target], 10_000);
        const message = out.split("\n").pop() ?? "";
        const ok = connectSucceeded(out);
        const prev = this.history.get(step.name);
        this.history.set(step.name, { lastAttempt: now, failures: ok ? 0 : (prev?.failures ?? 0) + 1 });
        if (ok) {
          this.deps.log.info(`adb auto-reconnect: ${step.name} → ${step.target} on server ${step.server}`, { name: step.name });
          if (step.server === DEFAULT_ADB_SERVER) this.deps.onSharedServerChange?.();
        } else {
          this.deps.log.info(`adb auto-reconnect: ${step.name} (${step.target}) failed: ${message}`, { name: step.name });
        }
        results.push({ step, ok, message });
      }

      // Devices on no server and not at their known address: search the LAN
      // (throttled; it probes up to a few hundred addresses).
      const scanMs = this.deps.scanIntervalMs?.() ?? 0;
      if (scanMs > 0 && now - this.lastScan >= scanMs) {
        const reattached = new Set(results.filter((r) => r.ok).map((r) => r.step.name));
        const rest = devices.filter((d) => !reattached.has(d.name));
        const statuses = dir.match(rest, listings);
        if (rest.some((d) => d.serial && statuses.find((st) => st.name === d.name)?.status === "missing")) {
          this.lastScan = now;
          await dir.scanForMissing(rest, listings);
        }
      }
      return results;
    } finally {
      this.running = false;
    }
  }
}

/** "host:port" → [host, port]; the port is after the last colon. */
function splitTarget(target: string): [string, string] {
  const i = target.lastIndexOf(":");
  return [target.slice(0, i), target.slice(i + 1)];
}
