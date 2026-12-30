/**
 * adb-devices.ts — which of the user's dedicated test devices are reachable
 * over adb right now.
 *
 * A device that drops off Wi-Fi does not show up in `adb devices` as
 * "offline": it disappears from the list. So "is my test phone down?" can only
 * be answered against a list of devices that are expected to be there — the
 * `[[adb.device]]` entries in the config. Each one is matched against what
 * every relevant adb server lists (test phones often live on a private server,
 * `adb -P 5038`, kept apart from the shared one), and a device no server lists
 * is probed over TCP to tell "phone up, adb not attached" from "host gone".
 *
 * Pure parsing/matching lives here so it is unit-testable; spawning adb and
 * probing sockets are thin wrappers at the bottom.
 */

import { spawnSync } from "node:child_process";
import { Socket } from "node:net";
import type { AdbDeviceIcon, AdbExpectedDevice } from "./types.js";

/** The port of the adb server every plain `adb` command talks to. */
export const DEFAULT_ADB_SERVER = 5037;

/** One line of `adb devices -l`. */
export interface AdbListedDevice {
  serial: string;
  /** device | offline | unauthorized | recovery | "no permissions (…)" … */
  state: string;
  model?: string;
  product?: string;
  device?: string;
  transportId?: string;
  /**
   * The phone's hardware serial (`ro.serialno`), read through the transport
   * when it is online (see adb-directory.ts). Unlike the transport serial
   * (ip:port) it survives a DHCP move. Unset when not read.
   */
  hwSerial?: string;
}

/** Everything one adb server lists. */
export interface AdbServerListing {
  server: number;
  devices: AdbListedDevice[];
}

/**
 * online       — listed with state "device": usable.
 * unauthorized — listed, but the phone has not accepted this host's key.
 * offline      — listed, but adb lost the transport (often after a Wi-Fi rejoin).
 * missing      — no server lists it: not connected at all.
 */
export type AdbExpectedStatus = "online" | "unauthorized" | "offline" | "missing";

/** A configured device and what adb says about it. */
export interface AdbExpectedDeviceStatus {
  name: string;
  /**
   * Where the device is: the host of the transport it is listed under, else
   * the last address it was verified at (learned by hardware serial), else
   * the configured host.
   */
  host: string;
  /** `host` from the config, which may be stale after a DHCP move. */
  configuredHost: string;
  /** Hardware serial: read from the device, else the configured `serial`. */
  hwSerial: string | null;
  port: number | null;
  /** Server reconnects go to. */
  server: number;
  status: AdbExpectedStatus;
  /** Raw adb state when listed (e.g. "no permissions (…)"), else null. */
  state: string | null;
  /** Serial it is listed under, null when missing. */
  serial: string | null;
  /**
   * Port in the listed serial (e.g. a rotating wireless-debugging port such
   * as 40063). null when missing or the serial has no port (emulator-5554).
   */
  listedPort: number | null;
  /** Servers that list it. */
  servers: number[];
  /**
   * Its state on its own (configured) server. Differs from `status` when it
   * is online only through another server — e.g. attached to the shared
   * 5037 but not to its private 5038, so tools using 5038 cannot reach it.
   */
  ownStatus: AdbExpectedStatus;
  model: string | null;
  icon: AdbDeviceIcon;
  /**
   * For a missing device with a known port: whether the port accepted a TCP
   * connection (phone up, adb just not attached). null = not probed.
   */
  reachable: boolean | null;
}

/**
 * The fixed port `adb tcpip` pins a device to. It is also the port adb uses
 * for `adb connect <host>` without one, so a device with no configured port
 * is reconnected on it.
 */
export const PINNED_ADB_PORT = 5555;

/**
 * Whether a device can be moved onto PINNED_ADB_PORT: it must be online
 * (`adb tcpip` goes through the live transport) and listed on another port.
 */
export function canPinPort(s: Pick<AdbExpectedDeviceStatus, "status" | "listedPort">): boolean {
  return s.status === "online" && s.listedPort !== null && s.listedPort !== PINNED_ADB_PORT;
}

/**
 * host:port a reconnect dials: `host` (the device's known address; defaults
 * to the configured one), on the configured port, else PINNED_ADB_PORT.
 */
export function reconnectTarget(dev: Pick<AdbExpectedDevice, "host" | "port">, host: string = dev.host): string {
  return `${host}:${dev.port ?? PINNED_ADB_PORT}`;
}

/** Every icon the dashboard can draw. Kept here so config validation and UI agree. */
export const ADB_DEVICE_ICONS: readonly AdbDeviceIcon[] = ["phone", "phone-stylus", "pixel", "tablet", "emulator"];

/** Parse `adb devices -l`. Banners ("* daemon started…") and the header are skipped. */
export function parseAdbDevicesLong(stdout: string): AdbListedDevice[] {
  const out: AdbListedDevice[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("*") || line.startsWith("List of devices")) continue;
    const tokens = line.split(/\s+/);
    const serial = tokens[0];
    // The state runs until the first key:value attribute; it can be several
    // words ("no permissions (user in plugdev)").
    const stateTokens: string[] = [];
    let i = 1;
    for (; i < tokens.length && !/^[a-z_]+:/.test(tokens[i]); i++) stateTokens.push(tokens[i]);
    if (stateTokens.length === 0) continue;
    const dev: AdbListedDevice = { serial, state: stateTokens.join(" ") };
    for (; i < tokens.length; i++) {
      const at = tokens[i].indexOf(":");
      const key = tokens[i].slice(0, at);
      const val = tokens[i].slice(at + 1);
      if (key === "model") dev.model = val;
      else if (key === "product") dev.product = val;
      else if (key === "device") dev.device = val;
      else if (key === "transport_id") dev.transportId = val;
    }
    out.push(dev);
  }
  return out;
}

/**
 * Pick a silhouette from the model adb reports. Samsung model numbers encode
 * the line: SM_N = Note and SM_S9x8 = S Ultra (both carry an S Pen), SM_P /
 * SM_T / SM_X = Galaxy Tab.
 */
export function inferDeviceIcon(model: string | undefined, serial?: string): AdbDeviceIcon {
  const m = (model ?? "").toUpperCase();
  if (m.startsWith("PIXEL")) return "pixel";
  if (/^SM_N/.test(m) || /^SM_S9\d8/.test(m)) return "phone-stylus";
  if (/^SM_[PTX]\d/.test(m) || m.includes("TABLET")) return "tablet";
  if (!m && serial?.startsWith("emulator-")) return "emulator";
  return "phone";
}

/** Host part of a serial ("192.168.0.5:5555" → "192.168.0.5"); serials without a port are returned whole. */
export function serialHost(serial: string): string {
  const m = /^(.*):(\d+)$/.exec(serial);
  return m ? m[1] : serial;
}

/** Port part of a serial, null when it has none. */
function serialPort(serial: string): number | null {
  const m = /:(\d+)$/.exec(serial);
  return m ? Number(m[1]) : null;
}

const STATUS_RANK: Record<AdbExpectedStatus, number> = { online: 3, unauthorized: 2, offline: 1, missing: 0 };

function statusOf(state: string): AdbExpectedStatus {
  if (state === "device") return "online";
  if (state === "unauthorized") return "unauthorized";
  return "offline";
}

/**
 * Match each configured device against every server's listing.
 *
 * A device matches a listed entry when the configured host equals the entry's
 * serial (host given as a full serial) or its host part — the port is ignored,
 * because Android's wireless-debugging port rotates. `model`, when set,
 * narrows the match (two devices behind one host). Across servers the best
 * state wins: online on the private server beats a stale entry on the shared one.
 */
export function matchExpectedDevices(
  expected: readonly AdbExpectedDevice[],
  listings: readonly AdbServerListing[],
  knownHosts: Readonly<Record<string, string>> = {},
): AdbExpectedDeviceStatus[] {
  return expected.map((cfg) => {
    const host = knownHosts[cfg.name] ?? cfg.host;
    const ownServer = cfg.server ?? DEFAULT_ADB_SERVER;
    let best: { dev: AdbListedDevice; status: AdbExpectedStatus } | null = null;
    let ownStatus: AdbExpectedStatus = "missing";
    const servers: number[] = [];
    for (const { server, devices } of listings) {
      let onThisServer = false;
      for (const dev of devices) {
        if (!listedIsDevice(cfg, host, dev)) continue;
        onThisServer = true;
        const status = statusOf(dev.state);
        if (!best || STATUS_RANK[status] > STATUS_RANK[best.status]) best = { dev, status };
        if (server === ownServer && STATUS_RANK[status] > STATUS_RANK[ownStatus]) ownStatus = status;
      }
      if (onThisServer) servers.push(server);
    }
    const model = best?.dev.model ?? cfg.model ?? null;
    return {
      name: cfg.name,
      host: best ? serialHost(best.dev.serial) : host,
      configuredHost: cfg.host,
      hwSerial: best?.dev.hwSerial ?? cfg.serial ?? null,
      port: cfg.port ?? null,
      server: ownServer,
      status: best?.status ?? "missing",
      ownStatus,
      state: best?.dev.state ?? null,
      serial: best?.dev.serial ?? null,
      listedPort: best ? serialPort(best.dev.serial) : null,
      servers,
      model,
      icon: cfg.icon ?? inferDeviceIcon(model ?? undefined, best?.dev.serial ?? cfg.host),
      reachable: null,
    };
  });
}

/**
 * Whether a listed entry is the configured device.
 *
 * With a configured `serial` and an entry whose hardware serial was read,
 * the serials decide, wherever the entry is: a phone that DHCP moved to
 * another address, or the other subnet, is still found, and a different
 * phone that took over its old address is not mistaken for it. Otherwise
 * (no serial configured, or an offline/unauthorized entry that cannot be
 * asked) the entry's host must equal the device's known host — any port,
 * because wireless-debugging ports rotate — and `model`, when set, must agree.
 */
function listedIsDevice(cfg: AdbExpectedDevice, host: string, dev: AdbListedDevice): boolean {
  if (cfg.serial && dev.hwSerial) return dev.hwSerial === cfg.serial;
  if (dev.serial !== host && serialHost(dev.serial) !== host) return false;
  return !(cfg.model && dev.model && dev.model !== cfg.model);
}

/** adb servers to list: the shared one plus every server a device is configured on. */
export function adbServerPorts(expected: readonly AdbExpectedDevice[]): number[] {
  const ports = new Set<number>([DEFAULT_ADB_SERVER]);
  for (const d of expected) if (d.server) ports.add(d.server);
  return [...ports].sort((a, b) => a - b);
}

/** Resolve true when host:port accepts a TCP connection within timeoutMs. */
export function probeTcp(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new Socket();
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
    sock.connect(port, host);
  });
}

/**
 * Run `adb -P <server> devices -l`. Listing a non-default server starts it if
 * it is not running (that is how adb works); a failed run yields no devices.
 */
export function listAdbServer(adbBin: string, server: number): AdbServerListing {
  const args = server === DEFAULT_ADB_SERVER ? ["devices", "-l"] : ["-P", String(server), "devices", "-l"];
  const r = spawnSync(adbBin, args, { encoding: "utf-8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0 || !r.stdout) return { server, devices: [] };
  return { server, devices: parseAdbDevicesLong(r.stdout) };
}

/** Probe every missing device that has a configured port, in parallel. */
export async function probeMissing(statuses: AdbExpectedDeviceStatus[], timeoutMs = 800): Promise<void> {
  await Promise.all(statuses.map(async (s) => {
    if (s.status !== "missing" || s.port === null) return;
    s.reachable = await probeTcp(s.host, s.port, timeoutMs);
  }));
}
