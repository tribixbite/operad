/**
 * adb-routes.ts — ADB device management REST API route handlers.
 *
 * Handles GET /api/adb, GET /api/adb/device/:name, POST /api/adb/connect, POST /api/adb/reconnect/:name,
 * POST /api/adb/pin-port/:name, POST /api/adb/disconnect, and
 * POST /api/adb/disconnect/:serial.
 *
 * Extracted from RestHandler (rest-handler.ts) as part of domain split.
 */

import { spawnSync } from "node:child_process";
import type { OrchestratorContext } from "../orchestrator-context.js";
import { detectPlatform } from "../platform/platform.js";
import {
  DEFAULT_ADB_SERVER,
  PINNED_ADB_PORT,
  canPinPort,
  reconnectTarget,
  type AdbExpectedDeviceStatus,
  type AdbListedDevice,
  type AdbServerListing,
} from "../adb-devices.js";
import type { AdbExpectedDevice } from "../types.js";
import type { SharingStatus } from "../agent-sharing.js";

/** A configured device as GET /api/adb returns it. */
export interface AdbOverviewDevice extends AdbExpectedDeviceStatus {
  /** Name the user gave it in the dashboard, null when none. */
  label: string | null;
  /** Who is using it, from its /sdcard/agent-sharing.md; null when never read. */
  sharing: SharingStatus | null;
}

/** `adb [-P server] <args…>` — plain `adb` for the shared server. */
function adbArgs(server: number, args: string[]): string[] {
  return server === DEFAULT_ADB_SERVER ? args : ["-P", String(server), ...args];
}

/** Run adb with a timeout; returns its combined output, trimmed. */
function runAdb(server: number, args: string[], timeoutMs: number): string {
  const r = spawnSync(ADB_BIN, adbArgs(server, args), { encoding: "utf-8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
  return ((r.stdout ?? "") + (r.stderr ?? "")).trim();
}

/**
 * `adb connect host:port` on one server. adb exits 0 even on "failed to
 * connect", so success is read from the last output line.
 */
function adbConnectTo(server: number, target: string): { ok: boolean; message: string } {
  const message = runAdb(server, ["connect", target], 10_000).split("\n").pop() ?? "";
  const ok = /connected to/.test(message) && !/failed|unable/i.test(message);
  return { ok, message };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Resolve ADB binary path via platform abstraction */
const ADB_BIN = detectPlatform().resolveAdbPath() ?? "adb";

/**
 * AdbRoutes — handles ADB device listing, wireless connect, and disconnect.
 */
export class AdbRoutes {
  constructor(private readonly ctx: OrchestratorContext) {}

  /**
   * GET /api/adb: what the shared server lists (`devices`, with model
   * attributes) plus the status of every configured `[[adb.device]]`
   * (`expected`), probed over TCP when no server lists it.
   */
  async getAdbOverview(): Promise<{ devices: AdbListedDevice[]; expected: AdbOverviewDevice[] }> {
    const configured = this.ctx.config.adb.devices ?? [];
    const { listings, statuses } = await this.ctx.adbDirectory.overview(configured);
    const sharing = await this.ctx.adbDirectory.sharing(statuses);
    const labels = this.ctx.state.getDisplayLabels("adb");
    const shared = listings.find((l) => l.server === DEFAULT_ADB_SERVER)?.devices ?? [];
    return {
      devices: shared,
      expected: statuses.map((s) => ({ ...s, label: labels[s.name] ?? null, sharing: sharing[s.name] ?? null })),
    };
  }

  /** List every server a device could be on and match just that device. */
  private async statusOf(dev: AdbExpectedDevice): Promise<{ listings: AdbServerListing[]; status: AdbExpectedDeviceStatus }> {
    const dir = this.ctx.adbDirectory;
    const listings = await dir.listings([dev]);
    return { listings, status: dir.match([dev], listings)[0] };
  }

  /**
   * GET /api/adb/device/:name: the device's status plus, when it is online,
   * live details read over adb (Android version, battery and charging,
   * screen on/off). Read on demand — the dashboard asks while a tile is open.
   */
  async adbDeviceDetails(name: string): Promise<{ status: number; data: unknown }> {
    const dev = (this.ctx.config.adb.devices ?? []).find((d) => d.name === name);
    if (!dev) return { status: 404, data: { ok: false, message: `No [[adb.device]] named ${name}` } };
    const { listings, status } = await this.statusOf(dev);
    if (status.status !== "online" || !status.serial) {
      return { status: 200, data: { ok: true, device: status, details: null } };
    }
    const serial = status.serial;
    // Ask through a server whose transport for the serial is live.
    const via = listings.find((l) => l.devices.some((d) => d.serial === serial && d.state === "device"))?.server ?? status.server;
    const details = await this.ctx.adbDirectory.details(via, serial);
    return { status: 200, data: { ok: true, device: status, details } };
  }

  /**
   * POST /api/adb/reconnect/:name: `adb [-P server] connect host:port` for a
   * configured device. Only configured devices can be targeted, so the route
   * never passes a client-supplied address to adb. A device without a
   * configured port is tried on 5555 — where the pin-port action puts it, and
   * adb's own default for `adb connect <host>`.
   */
  adbReconnectDevice(name: string): { status: number; data: unknown } {
    const dev = (this.ctx.config.adb.devices ?? []).find((d) => d.name === name);
    if (!dev) return { status: 404, data: { ok: false, message: `No [[adb.device]] named ${name}` } };
    const server = dev.server ?? DEFAULT_ADB_SERVER;
    // Where it was last verified (by serial), not where the config says it was.
    const target = reconnectTarget(dev, this.ctx.adbDirectory.knownHosts()[dev.name] ?? dev.host);
    try {
      const { ok, message } = adbConnectTo(server, target);
      if (ok && server === DEFAULT_ADB_SERVER) this.ctx.invalidateAdbSerial();
      return { status: ok ? 200 : 502, data: { ok, message, target } };
    } catch (err) {
      return { status: 500, data: { ok: false, message: (err as Error).message, target } };
    }
  }

  /**
   * POST /api/adb/pin-port/:name: move an online device off its rotating
   * wireless-debugging port onto 5555 — `adb -s <serial> tcpip 5555` (adbd on
   * the device restarts listening on 5555, dropping the current transport),
   * then `adb connect host:5555` until it answers, then drop the stale serial.
   * The pin lasts until the device reboots; adbd's port is not persisted
   * without root (persist.adb.tcp.port).
   */
  async adbPinPort(name: string): Promise<{ status: number; data: unknown }> {
    const dev = (this.ctx.config.adb.devices ?? []).find((d) => d.name === name);
    if (!dev) return { status: 404, data: { ok: false, message: `No [[adb.device]] named ${name}` } };
    const { listings, status } = await this.statusOf(dev);
    if (!canPinPort(status)) {
      const why = status.status !== "online"
        ? `${name} is ${status.status}; it must be online to change its port`
        : `${name} is already on port ${status.listedPort ?? "(none)"}`;
      return { status: 409, data: { ok: false, message: why } };
    }
    const oldSerial = status.serial as string;
    // Send tcpip through a server whose transport for the serial is live.
    const via = listings.find((l) => l.devices.some((d) => d.serial === oldSerial && d.state === "device"))?.server
      ?? status.server;
    const server = dev.server ?? DEFAULT_ADB_SERVER;
    const target = `${status.host}:${PINNED_ADB_PORT}`;
    try {
      const tcpip = runAdb(via, ["-s", oldSerial, "tcpip", String(PINNED_ADB_PORT)], 10_000);
      if (!/restarting in TCP mode/i.test(tcpip)) {
        return { status: 502, data: { ok: false, message: tcpip || "adb tcpip gave no output", target } };
      }
      // adbd takes a moment to come back on the new port.
      let last = { ok: false, message: "" };
      for (let attempt = 0; attempt < 8 && !last.ok; attempt++) {
        await sleep(1000);
        last = adbConnectTo(server, target);
      }
      // The old transport is dead after the adbd restart; drop it from every server listing it.
      for (const l of listings) {
        if (l.devices.some((d) => d.serial === oldSerial)) runAdb(l.server, ["disconnect", oldSerial], 5000);
      }
      if (server === DEFAULT_ADB_SERVER || via === DEFAULT_ADB_SERVER) this.ctx.invalidateAdbSerial();
      const message = last.ok
        ? `${oldSerial} → ${target} (until the device reboots)`
        : `adbd restarted on ${PINNED_ADB_PORT} but connect failed: ${last.message}`;
      this.ctx.log.info("adb pin-port", { name, from: oldSerial, to: target, ok: last.ok });
      return { status: last.ok ? 200 : 502, data: { ok: last.ok, message, target } };
    } catch (err) {
      return { status: 500, data: { ok: false, message: (err as Error).message, target } };
    }
  }

  /** List connected ADB devices */
  getAdbDevices(): { devices: { serial: string; state: string }[] } {
    try {
      const result = spawnSync(ADB_BIN, ["devices"], {
        encoding: "utf-8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (result.status !== 0 || !result.stdout) return { devices: [] };
      const devices = result.stdout
        .split("\n")
        .slice(1)
        .filter((l) => l.includes("\t"))
        .map((l) => {
          const [serial, state] = l.split("\t");
          return { serial: serial.trim(), state: state.trim() };
        });
      return { devices };
    } catch (err) {
      this.ctx.log.warn("getAdbDevices failed", { err: String(err) });
      return { devices: [] };
    }
  }

  /** Initiate ADB wireless connection using the adbc script */
  adbWirelessConnect(): { status: number; data: unknown } {
    const script = this.ctx.config.adb.connect_script;
    if (!script) {
      return { status: 400, data: { error: "adb.connect_script not configured" } };
    }
    try {
      const result = spawnSync("bash", [script], {
        encoding: "utf-8",
        timeout: 20_000,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PATH: process.env.PATH },
      });
      const output = (result.stdout ?? "") + (result.stderr ?? "");
      if (output.includes("connected") || output.includes("Reconnected")) {
        this.ctx.invalidateAdbSerial();
        return { status: 200, data: { ok: true, message: output.trim().split("\n").pop() } };
      }
      return { status: 500, data: { ok: false, message: output.trim().split("\n").pop() || "Connection failed" } };
    } catch (err) {
      return { status: 500, data: { ok: false, message: (err as Error).message } };
    }
  }

  /** Disconnect all ADB devices */
  adbDisconnectAll(): { status: number; data: unknown } {
    try {
      spawnSync(ADB_BIN, ["disconnect", "-a"], { timeout: 5000, stdio: "ignore" });
      this.ctx.invalidateAdbSerial();
      return { status: 200, data: { ok: true } };
    } catch (err) {
      return { status: 500, data: { ok: false, message: (err as Error).message } };
    }
  }

  /** Disconnect a specific ADB device by serial */
  adbDisconnectDevice(serial: string): { status: number; data: unknown } {
    try {
      const result = spawnSync(ADB_BIN, ["disconnect", serial], {
        encoding: "utf-8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.ctx.invalidateAdbSerial();
      const output = (result.stdout ?? "").trim();
      return { status: 200, data: { ok: true, serial, message: output } };
    } catch (err) {
      return { status: 500, data: { ok: false, message: (err as Error).message } };
    }
  }
}
