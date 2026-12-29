/**
 * adb-routes.ts — ADB device management REST API route handlers.
 *
 * Handles GET /api/adb, POST /api/adb/connect, POST /api/adb/reconnect/:name,
 * POST /api/adb/disconnect, and POST /api/adb/disconnect/:serial.
 *
 * Extracted from RestHandler (rest-handler.ts) as part of domain split.
 */

import { spawnSync } from "node:child_process";
import type { OrchestratorContext } from "../orchestrator-context.js";
import { detectPlatform } from "../platform/platform.js";
import {
  DEFAULT_ADB_SERVER,
  adbServerPorts,
  listAdbServer,
  matchExpectedDevices,
  probeMissing,
  type AdbExpectedDeviceStatus,
  type AdbListedDevice,
} from "../adb-devices.js";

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
  async getAdbOverview(): Promise<{ devices: AdbListedDevice[]; expected: AdbExpectedDeviceStatus[] }> {
    const configured = this.ctx.config.adb.devices ?? [];
    const listings = adbServerPorts(configured).map((port) => {
      try {
        return listAdbServer(ADB_BIN, port);
      } catch (err) {
        this.ctx.log.warn("adb devices failed", { server: port, err: String(err) });
        return { server: port, devices: [] };
      }
    });
    const expected = matchExpectedDevices(configured, listings);
    await probeMissing(expected);
    const shared = listings.find((l) => l.server === DEFAULT_ADB_SERVER)?.devices ?? [];
    return { devices: shared, expected };
  }

  /**
   * POST /api/adb/reconnect/:name: `adb [-P server] connect host:port` for a
   * configured device. Only configured devices can be targeted, so the route
   * never passes a client-supplied address to adb.
   */
  adbReconnectDevice(name: string): { status: number; data: unknown } {
    const dev = (this.ctx.config.adb.devices ?? []).find((d) => d.name === name);
    if (!dev) return { status: 404, data: { ok: false, message: `No [[adb.device]] named ${name}` } };
    if (dev.port === undefined) {
      return { status: 400, data: { ok: false, message: `${name} has no port configured (rotating wireless-debugging port); pair it from the device` } };
    }
    const server = dev.server ?? DEFAULT_ADB_SERVER;
    const target = `${dev.host}:${dev.port}`;
    const args = server === DEFAULT_ADB_SERVER ? ["connect", target] : ["-P", String(server), "connect", target];
    try {
      const r = spawnSync(ADB_BIN, args, { encoding: "utf-8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
      const message = ((r.stdout ?? "") + (r.stderr ?? "")).trim().split("\n").pop() ?? "";
      // adb exits 0 even on "failed to connect"; the text is the only signal.
      const ok = /connected to/.test(message) && !/failed|unable/i.test(message);
      if (ok && server === DEFAULT_ADB_SERVER) this.ctx.invalidateAdbSerial();
      return { status: ok ? 200 : 502, data: { ok, message } };
    } catch (err) {
      return { status: 500, data: { ok: false, message: (err as Error).message } };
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
