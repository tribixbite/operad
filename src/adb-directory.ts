/**
 * adb-directory.ts — find `[[adb.device]]` test devices wherever they are.
 *
 * The LAN has two subnets and DHCP: a test phone shows up at a new address,
 * or on the other subnet, every few days (Note10+ .111 → .55, Tab .28 → .190,
 * Saga .83 → 192.168.1.243). Matching by configured IP then shows a phone
 * that is connected as down, and auto-reconnect dials an address nobody has.
 *
 * A device with a configured `serial` (its `ro.serialno`) is identified by
 * that instead:
 *
 *  - Every online transport's hardware serial is read once
 *    (`adb shell getprop ro.serialno`) and cached per server + transport id,
 *    so a listing costs one adb call per new connection, not per poll.
 *  - Where a device is found by serial, its address is remembered
 *    (state.json `adb_hosts`); reconnects and probes go there.
 *  - When it is on no server at all, `scanForMissing` searches the /24s of
 *    the configured and remembered addresses plus `adb.scan_subnets` for an
 *    open port 5555, connects to each candidate, and keeps the one with the
 *    right serial. A host that turned out to be some other device is
 *    disconnected again and skipped for FOREIGN_TTL_MS.
 */

import { execFile } from "node:child_process";
import {
  DEFAULT_ADB_SERVER,
  PINNED_ADB_PORT,
  adbServerPorts,
  listAdbServer,
  matchExpectedDevices,
  probeMissing,
  probeTcp,
  serialHost,
  type AdbExpectedDeviceStatus,
  type AdbServerListing,
} from "./adb-devices.js";
import type { AdbExpectedDevice } from "./types.js";
import { SHARING_FILE, parseSharingFile, type SharingStatus } from "./agent-sharing.js";

/** How long a host found to be some other device is left out of searches. */
export const FOREIGN_TTL_MS = 6 * 60 * 60_000;
/** Most candidates one search connects to (each costs an adb connect + shell). */
const MAX_SEARCH_CONNECTS = 24;
/** Parallel TCP probes during a search. */
const SEARCH_PROBE_CONCURRENCY = 64;
/** How long a read agent-sharing.md is reused before the device is asked again. */
export const SHARING_TTL_MS = 60_000;

/** Runs `adb [-P server] <args>`; resolves combined output (never rejects). */
export type AdbRunner = (server: number, args: string[], timeoutMs: number) => Promise<string>;

/** Default AdbRunner: execFile, so the daemon's event loop is never blocked. */
export function execAdb(adbBin: string): AdbRunner {
  return (server, args, timeoutMs) => {
    const full = server === DEFAULT_ADB_SERVER ? args : ["-P", String(server), ...args];
    return new Promise((resolve) => {
      execFile(adbBin, full, { encoding: "utf-8", timeout: timeoutMs, killSignal: "SIGKILL" }, (_err, stdout, stderr) => {
        resolve(`${stdout ?? ""}${stderr ?? ""}`.trim());
      });
    });
  };
}

/** Whether `adb connect` output reports success (adb exits 0 either way). */
export function connectSucceeded(output: string): boolean {
  const last = output.split("\n").pop() ?? "";
  return /connected to/.test(last) && !/failed|unable/i.test(last);
}

/** The /24 of an IPv4 address as "a.b.c.0/24", null for anything else. */
export function subnetOf(host: string): string | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(host);
  return m ? `${m[1]}.${m[2]}.${m[3]}.0/24` : null;
}

/** Every host address of a "a.b.c.0/24" network (.1–.254). */
export function subnetHosts(subnet: string): string[] {
  const base = subnet.replace(/\.0\/24$/, "");
  return Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`);
}

/** Dependencies, injectable for tests. */
export interface AdbDirectoryDeps {
  adbBin: string;
  /** Persisted name → last verified host. */
  hosts: { get(): Record<string, string>; set(name: string, host: string): void };
  /** Extra /24s to search (adb.scan_subnets). */
  subnets?: () => readonly string[];
  log?: { info(msg: string, extra?: Record<string, unknown>): void };
  now?: () => number;
  list?: (server: number) => AdbServerListing;
  adb?: AdbRunner;
  probe?: (host: string, port: number) => Promise<boolean>;
}

/** Shared by the REST routes and the auto-reconnect loop (one per daemon). */
export class AdbDirectory {
  /** `${server}|${transport serial}|${transport id}` → ro.serialno */
  private hwSerials = new Map<string, string>();
  /** host → when it was found to be a device we are not looking for */
  private foreign = new Map<string, number>();
  /** device name → last read of its agent-sharing.md */
  private sharingCache = new Map<string, { at: number; status: SharingStatus }>();
  readonly adb: AdbRunner;
  private readonly list: (server: number) => AdbServerListing;
  private readonly probe: (host: string, port: number) => Promise<boolean>;
  private readonly now: () => number;

  constructor(private readonly deps: AdbDirectoryDeps) {
    this.adb = deps.adb ?? execAdb(deps.adbBin);
    this.list = deps.list ?? ((server) => listAdbServer(deps.adbBin, server));
    this.probe = deps.probe ?? ((host, port) => probeTcp(host, port, 600));
    this.now = deps.now ?? Date.now;
  }

  /** Last verified address per device name. */
  knownHosts(): Record<string, string> {
    return this.deps.hosts.get();
  }

  /**
   * List every server any of `devices` could be on, with the hardware serial
   * of each online entry filled in (only when some device has a `serial`).
   */
  async listings(devices: readonly AdbExpectedDevice[]): Promise<AdbServerListing[]> {
    const listings = adbServerPorts(devices).map((port) => {
      try {
        return this.list(port);
      } catch {
        return { server: port, devices: [] };
      }
    });
    if (devices.some((d) => d.serial)) await this.fillHardwareSerials(listings);
    return listings;
  }

  /** Read ro.serialno for every online entry not yet cached. */
  private async fillHardwareSerials(listings: AdbServerListing[]): Promise<void> {
    const live = new Set<string>();
    await Promise.all(listings.flatMap(({ server, devices }) =>
      devices.map(async (dev) => {
        if (dev.state !== "device") return;
        const key = `${server}|${dev.serial}|${dev.transportId ?? ""}`;
        live.add(key);
        let hw = this.hwSerials.get(key);
        if (hw === undefined) {
          const out = await this.adb(server, ["-s", dev.serial, "shell", "getprop", "ro.serialno"], 5000);
          // An empty answer or an adb error is not cached: try again next time.
          if (!/^[A-Za-z0-9._-]+$/.test(out)) return;
          hw = out;
          this.hwSerials.set(key, hw);
        }
        dev.hwSerial = hw;
      }),
    ));
    // Transport ids are never reused, so entries of gone transports are dead weight.
    for (const key of this.hwSerials.keys()) if (!live.has(key)) this.hwSerials.delete(key);
  }

  /**
   * Status of each device across `listings`, matched by hardware serial when
   * configured. Remembers the address of each device found by serial.
   */
  match(devices: readonly AdbExpectedDevice[], listings: readonly AdbServerListing[]): AdbExpectedDeviceStatus[] {
    const statuses = matchExpectedDevices(devices, listings, this.knownHosts());
    for (const s of statuses) {
      const cfg = devices.find((d) => d.name === s.name);
      if (cfg?.serial && s.status === "online" && s.hwSerial === cfg.serial && s.serial && s.host !== this.knownHosts()[s.name]) {
        if (subnetOf(s.host) === null) continue; // emulator-5554 etc.: not an address
        this.deps.hosts.set(s.name, s.host);
      }
    }
    return statuses;
  }

  /** Listings + statuses + reachability probe of the missing ones. */
  async overview(devices: readonly AdbExpectedDevice[]): Promise<{ listings: AdbServerListing[]; statuses: AdbExpectedDeviceStatus[] }> {
    const listings = await this.listings(devices);
    const statuses = this.match(devices, listings);
    await probeMissing(statuses);
    return { listings, statuses };
  }

  /** /24s to search: configured hosts, remembered hosts, adb.scan_subnets. */
  searchSubnets(devices: readonly AdbExpectedDevice[]): string[] {
    const nets = new Set<string>();
    const known = this.knownHosts();
    for (const d of devices) {
      for (const h of [d.host, known[d.name]]) {
        const n = h ? subnetOf(h) : null;
        if (n) nets.add(n);
      }
    }
    for (const n of this.deps.subnets?.() ?? []) nets.add(n);
    return [...nets];
  }

  /**
   * Search the LAN for devices (with a `serial`) that no server lists, and
   * connect each one found on its configured server. Returns the names found.
   *
   * Only port 5555 is searched: a rotating wireless-debugging port is the
   * pin script's job (it needs nmap over 30000–49999), and a device on 5555
   * answers a plain `adb connect`.
   */
  async scanForMissing(devices: readonly AdbExpectedDevice[], listings: readonly AdbServerListing[]): Promise<string[]> {
    const statuses = this.match(devices, listings);
    const wanted = devices.filter((d) => d.serial && statuses.find((s) => s.name === d.name)?.status === "missing");
    if (wanted.length === 0) return [];

    const now = this.now();
    for (const [host, at] of this.foreign) if (now - at >= FOREIGN_TTL_MS) this.foreign.delete(host);
    // Anything already listed somewhere is either one of ours (matched) or
    // in use by someone else: never connect to it or disconnect it.
    const listed = new Set(listings.flatMap((l) => l.devices.map((d) => serialHost(d.serial))));
    const candidates = this.searchSubnets(devices)
      .flatMap(subnetHosts)
      .filter((h) => !listed.has(h) && !this.foreign.has(h));

    const open: string[] = [];
    for (let i = 0; i < candidates.length; i += SEARCH_PROBE_CONCURRENCY) {
      const batch = candidates.slice(i, i + SEARCH_PROBE_CONCURRENCY);
      const ok = await Promise.all(batch.map((h) => this.probe(h, PINNED_ADB_PORT)));
      batch.forEach((h, j) => { if (ok[j]) open.push(h); });
    }

    const found: string[] = [];
    let remaining = [...wanted];
    for (const host of open.slice(0, MAX_SEARCH_CONNECTS)) {
      if (remaining.length === 0) break;
      const server = remaining[0].server ?? DEFAULT_ADB_SERVER;
      const target = `${host}:${PINNED_ADB_PORT}`;
      if (!connectSucceeded(await this.adb(server, ["connect", target], 8000))) {
        this.foreign.set(host, now);
        continue;
      }
      const hw = (await this.adb(server, ["-s", target, "shell", "getprop", "ro.serialno"], 5000)).trim();
      const dev = remaining.find((d) => d.serial === hw);
      if (!dev) {
        await this.adb(server, ["disconnect", target], 5000);
        this.foreign.set(host, now);
        continue;
      }
      const own = dev.server ?? DEFAULT_ADB_SERVER;
      if (own !== server) {
        await this.adb(server, ["disconnect", target], 5000);
        await this.adb(own, ["connect", target], 8000);
      }
      this.deps.hosts.set(dev.name, host);
      this.deps.log?.info(`adb: found ${dev.name} (${hw}) at ${host}, connected on server ${own}`, { name: dev.name });
      found.push(dev.name);
      remaining = remaining.filter((d) => d !== dev);
    }
    return found;
  }

  /**
   * Who is using each online device, from its /sdcard/agent-sharing.md.
   * One `adb shell cat` per device, reused for SHARING_TTL_MS; a device
   * that cannot be read keeps its last answer (or has none). Offline and
   * missing devices are left out: the file cannot be read.
   */
  async sharing(statuses: readonly AdbExpectedDeviceStatus[]): Promise<Record<string, SharingStatus>> {
    const now = this.now();
    const out: Record<string, SharingStatus> = {};
    await Promise.all(statuses.map(async (s) => {
      const cached = this.sharingCache.get(s.name);
      if (s.status !== "online" || !s.serial) {
        if (cached) out[s.name] = cached.status;
        return;
      }
      if (cached && now - cached.at < SHARING_TTL_MS) {
        out[s.name] = cached.status;
        return;
      }
      // Through a server that lists it online: its own when it can.
      const via = s.ownStatus === "online" ? s.server : (s.servers.find((p) => p !== s.server) ?? s.server);
      // `|| echo` marks a missing file, so it is not mistaken for an adb error.
      const text = await this.adb(via, ["-s", s.serial, "shell", `cat ${SHARING_FILE} 2>/dev/null || echo @@nofile`], 6000);
      // No output at all is a timeout (the adb call was killed), not an empty file.
      if (text === "" || (/^error:|^adb: /m.test(text) && !text.includes("@@nofile"))) {
        if (cached) out[s.name] = cached.status;
        return;
      }
      const status = parseSharingFile(text.replace(/@@nofile\s*$/, ""), now);
      this.sharingCache.set(s.name, { at: now, status });
      out[s.name] = status;
    }));
    return out;
  }

  /**
   * Live details of an online device: identity, Android version, battery,
   * screen. One `adb shell` round trip.
   */
  async details(server: number, transportSerial: string): Promise<AdbDeviceDetails> {
    const out = await this.adb(server, ["-s", transportSerial, "shell", DETAILS_SCRIPT], 8000);
    return parseDeviceDetails(out);
  }
}

// -- Device details -----------------------------------------------------------

/** Battery as `dumpsys battery` reports it. */
export interface AdbBatteryInfo {
  /** Percent, null if not reported. */
  level: number | null;
  /** charging | discharging | not charging | full | unknown */
  status: string;
  /** Power sources plugged in: "AC", "USB", "Wireless", "Dock". Empty on battery. */
  plugged: string[];
  /** °C, null if not reported. */
  temperatureC: number | null;
}

/** What GET /api/adb/device/:name returns about an online device. */
export interface AdbDeviceDetails {
  hwSerial: string | null;
  manufacturer: string | null;
  model: string | null;
  android: string | null;
  sdk: number | null;
  /** "1080x2340", the override when one is set. */
  screenSize: string | null;
  battery: AdbBatteryInfo | null;
  /** Display on/off/doze, from `dumpsys power`. null if not reported. */
  screen: "on" | "off" | "doze" | null;
  /** Awake | Asleep | Dozing | Dreaming */
  wakefulness: string | null;
}

/**
 * One shell line for all details, sections delimited by markers. grep runs
 * on the device (toybox), not here.
 */
export const DETAILS_SCRIPT = [
  "echo @@serial; getprop ro.serialno",
  "echo @@manufacturer; getprop ro.product.manufacturer",
  "echo @@model; getprop ro.product.model",
  "echo @@android; getprop ro.build.version.release",
  "echo @@sdk; getprop ro.build.version.sdk",
  "echo @@wm; wm size",
  "echo @@battery; dumpsys battery",
  "echo @@power; dumpsys power | grep -E 'mWakefulness=|Display Power: state='",
].join("; ");

const BATTERY_STATUS: Record<string, string> = {
  "1": "unknown", "2": "charging", "3": "discharging", "4": "not charging", "5": "full",
};

/** Parse DETAILS_SCRIPT output. Missing sections yield nulls. */
export function parseDeviceDetails(out: string): AdbDeviceDetails {
  const sections = new Map<string, string[]>();
  let cur: string[] | null = null;
  for (const raw of out.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const m = /^@@(\w+)$/.exec(line.trim());
    if (m) {
      cur = [];
      sections.set(m[1], cur);
    } else if (cur) {
      cur.push(line);
    }
  }
  const first = (k: string): string | null => {
    const v = (sections.get(k) ?? []).map((l) => l.trim()).find((l) => l.length > 0);
    return v ?? null;
  };

  // `wm size`: "Physical size: 1080x2280" and, when overridden, "Override size: …".
  const wm = sections.get("wm") ?? [];
  const sizeOf = (label: string) => wm.map((l) => new RegExp(`${label} size:\\s*(\\d+x\\d+)`).exec(l)?.[1]).find(Boolean) ?? null;

  const batt = new Map<string, string>();
  for (const l of sections.get("battery") ?? []) {
    const m = /^\s*([A-Za-z ]+):\s*(.*)$/.exec(l);
    if (m) batt.set(m[1].trim(), m[2].trim());
  }
  let battery: AdbBatteryInfo | null = null;
  if (batt.size > 0) {
    const num = (k: string) => (batt.has(k) && /^-?\d+$/.test(batt.get(k)!) ? Number(batt.get(k)) : null);
    const level = num("level");
    const scale = num("scale");
    const temp = num("temperature");
    battery = {
      level: level === null ? null : scale && scale !== 100 ? Math.round((level * 100) / scale) : level,
      status: BATTERY_STATUS[batt.get("status") ?? ""] ?? "unknown",
      plugged: (["AC", "USB", "Wireless", "Dock"] as const).filter((src) => batt.get(`${src} powered`) === "true"),
      temperatureC: temp === null ? null : temp / 10,
    };
  }

  const power = (sections.get("power") ?? []).join("\n");
  const wakefulness = /mWakefulness=(\w+)/.exec(power)?.[1] ?? null;
  const display = /Display Power: state=(\w+)/.exec(power)?.[1]?.toUpperCase();
  const screen = display === "ON" ? "on" : display === "OFF" ? "off" : display === "DOZE" || display === "DOZE_SUSPEND" ? "doze"
    : wakefulness === "Awake" ? "on" : wakefulness === "Asleep" ? "off" : wakefulness === "Dozing" ? "doze" : null;

  const sdk = first("sdk");
  return {
    hwSerial: first("serial"),
    manufacturer: first("manufacturer"),
    model: first("model"),
    android: first("android"),
    sdk: sdk && /^\d+$/.test(sdk) ? Number(sdk) : null,
    screenSize: sizeOf("Override") ?? sizeOf("Physical"),
    battery,
    screen,
    wakefulness,
  };
}
