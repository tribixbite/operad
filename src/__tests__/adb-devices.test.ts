/**
 * adb-devices.test.ts — `adb devices -l` parsing, device-icon inference,
 * matching configured ([[adb.device]]) test devices against what each adb
 * server lists, and the [[adb.device]] config section.
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  parseAdbDevicesLong,
  inferDeviceIcon,
  matchExpectedDevices,
  probeTcp,
  adbServerPorts,
  canPinPort,
  reconnectTarget,
  PINNED_ADB_PORT,
  type AdbServerListing,
} from "../adb-devices.js";
import { loadConfig } from "../config.js";
import type { AdbExpectedDevice } from "../types.js";

const SAMPLE = [
  "List of devices attached",
  "192.168.0.111:5555     device product:d2que model:SM_N975U1 device:d2q transport_id:4",
  "192.168.0.28:40063     device product:gta4xlvewifixx model:SM_P613 device:gta4xlvewifi transport_id:10",
  "192.168.0.83:5555      unauthorized transport_id:5",
  "192.168.0.152:5555     offline product:dream2qltesq model:SM_G955U device:dream2qltesq transport_id:11",
  "emulator-5554          device product:pa3quew model:SM_S938U1 device:pa3q transport_id:1",
  "",
].join("\n");

describe("parseAdbDevicesLong", () => {
  test("reads serial, state and the key:value attributes", () => {
    const d = parseAdbDevicesLong(SAMPLE);
    expect(d).toHaveLength(5);
    expect(d[0]).toEqual({
      serial: "192.168.0.111:5555", state: "device",
      model: "SM_N975U1", product: "d2que", device: "d2q", transportId: "4",
    });
    expect(d[2]).toMatchObject({ serial: "192.168.0.83:5555", state: "unauthorized" });
    expect(d[2].model).toBeUndefined();
  });

  test("keeps a multi-word state such as 'no permissions (…)'", () => {
    const d = parseAdbDevicesLong("List of devices attached\nABC123  no permissions (user in plugdev) usb:1-1\n");
    expect(d[0]).toMatchObject({ serial: "ABC123", state: "no permissions (user in plugdev)" });
  });

  test("ignores daemon start banners and blank lines", () => {
    const out = "* daemon not running; starting now at tcp:5038\n* daemon started successfully\nList of devices attached\n\n";
    expect(parseAdbDevicesLong(out)).toEqual([]);
  });
});

describe("inferDeviceIcon", () => {
  test("picks a silhouette from the model", () => {
    expect(inferDeviceIcon("Pixel_11_Pro")).toBe("pixel");
    expect(inferDeviceIcon("SM_N975U1")).toBe("phone-stylus");   // Note10+
    expect(inferDeviceIcon("SM_S938U1")).toBe("phone-stylus");   // S25 Ultra
    expect(inferDeviceIcon("SM_P613")).toBe("tablet");           // Tab S6 Lite
    expect(inferDeviceIcon("SM_X710")).toBe("tablet");
    expect(inferDeviceIcon("SM_G955U")).toBe("phone");           // S8+
    expect(inferDeviceIcon("Saga")).toBe("phone");
    expect(inferDeviceIcon(undefined, "emulator-5554")).toBe("emulator");
    expect(inferDeviceIcon(undefined)).toBe("phone");
  });
});

describe("matchExpectedDevices", () => {
  const listings: AdbServerListing[] = [
    { server: 5037, devices: parseAdbDevicesLong("List of devices attached\n192.168.0.111:5555 offline transport_id:2\n") },
    { server: 5038, devices: parseAdbDevicesLong(SAMPLE) },
  ];
  const cfg = (d: Partial<AdbExpectedDevice> & { name: string; host: string }): AdbExpectedDevice =>
    ({ port: 5555, server: 5038, ...d });

  test("online on any server wins over a stale entry on another", () => {
    const [r] = matchExpectedDevices([cfg({ name: "Note10+", host: "192.168.0.111" })], listings);
    expect(r).toMatchObject({ name: "Note10+", status: "online", serial: "192.168.0.111:5555", model: "SM_N975U1", icon: "phone-stylus" });
    expect(r.servers.sort()).toEqual([5037, 5038]);
  });

  test("matches by host only, so a rotating wireless-debugging port still matches", () => {
    const [r] = matchExpectedDevices([cfg({ name: "Tab", host: "192.168.0.28", port: undefined })], listings);
    expect(r).toMatchObject({ status: "online", serial: "192.168.0.28:40063", icon: "tablet", listedPort: 40063 });
  });

  test("listedPort is the port of the matched serial, null when missing or portless", () => {
    const r = matchExpectedDevices([
      cfg({ name: "Note10+", host: "192.168.0.111" }),
      cfg({ name: "Pixel", host: "192.168.0.168" }),
      cfg({ name: "Emu", host: "emulator-5554", port: undefined }),
    ], listings);
    expect(r.map((x) => x.listedPort)).toEqual([5555, null, null]);
  });

  test("unauthorized and offline are reported as such", () => {
    const r = matchExpectedDevices([
      cfg({ name: "Saga B", host: "192.168.0.83" }),
      cfg({ name: "S8", host: "192.168.0.152" }),
    ], listings);
    expect(r.map((x) => x.status)).toEqual(["unauthorized", "offline"]);
  });

  test("a configured device that no server lists is missing, keeping its configured icon", () => {
    const [r] = matchExpectedDevices([cfg({ name: "Pixel", host: "192.168.0.168", icon: "pixel" })], listings);
    expect(r).toMatchObject({ status: "missing", serial: null, icon: "pixel", servers: [] });
  });

  test("model narrows the match when two entries share a host", () => {
    const l: AdbServerListing[] = [{ server: 5038, devices: parseAdbDevicesLong(
      "List of devices attached\n10.0.0.5:5555 device model:Saga\n10.0.0.5:5556 device model:Pixel_8_Pro\n") }];
    const [r] = matchExpectedDevices([cfg({ name: "P8", host: "10.0.0.5", port: undefined, model: "Pixel_8_Pro" })], l);
    expect(r).toMatchObject({ serial: "10.0.0.5:5556", icon: "pixel" });
  });

  test("a host given as a full serial matches that serial exactly", () => {
    const [r] = matchExpectedDevices([cfg({ name: "Emu", host: "emulator-5554", port: undefined })], listings);
    expect(r).toMatchObject({ status: "online", icon: "phone-stylus" });
  });
});

describe("canPinPort", () => {
  const base = { status: "online", listedPort: 40063 } as const;
  test("only an online device on a port other than 5555 can be pinned", () => {
    expect(PINNED_ADB_PORT).toBe(5555);
    expect(canPinPort(base)).toBe(true);
    expect(canPinPort({ ...base, listedPort: 5555 })).toBe(false);
    expect(canPinPort({ ...base, listedPort: null })).toBe(false);
    expect(canPinPort({ ...base, status: "offline" })).toBe(false);
    expect(canPinPort({ ...base, status: "missing", listedPort: null })).toBe(false);
  });
});

describe("reconnectTarget", () => {
  test("uses the configured port, else 5555 (where pin-port puts a device)", () => {
    expect(reconnectTarget({ host: "192.168.0.111", port: 5556 })).toBe("192.168.0.111:5556");
    expect(reconnectTarget({ host: "192.168.0.28" })).toBe("192.168.0.28:5555");
  });
});

describe("adbServerPorts", () => {
  test("is the default server plus every device's server, deduplicated", () => {
    expect(adbServerPorts([])).toEqual([5037]);
    expect(adbServerPorts([
      { name: "a", host: "h", server: 5038 }, { name: "b", host: "i", server: 5038 }, { name: "c", host: "j" },
    ])).toEqual([5037, 5038]);
  });
});

describe("probeTcp", () => {
  let srv: Server;
  let port: number;
  beforeEach(async () => {
    srv = createServer((s) => s.end());
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    port = (srv.address() as { port: number }).port;
  });
  afterEach(() => { srv.close(); });

  test("true for a listening port, false for a closed one", async () => {
    expect(await probeTcp("127.0.0.1", port, 1000)).toBe(true);
    srv.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(await probeTcp("127.0.0.1", port, 1000)).toBe(false);
  });
});

describe("[[adb.device]] config", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "operad-adb-devices-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const load = (toml: string) => {
    const p = join(dir, "operad.toml");
    writeFileSync(p, toml);
    return loadConfig(p);
  };

  test("absent section → no expected devices", () => {
    expect(load("[adb]\nenabled = false\n").adb.devices).toEqual([]);
  });

  test("parses name, host, port, server, model and icon", () => {
    const c = load([
      "[adb]", "enabled = false",
      "[[adb.device]]", 'name = "Note10+"', 'host = "192.168.0.111"', "port = 5555", "server = 5038",
      "[[adb.device]]", 'name = "Tab"', 'host = "192.168.0.28"', 'icon = "tablet"', 'model = "SM_P613"',
    ].join("\n"));
    expect(c.adb.devices).toEqual([
      { name: "Note10+", host: "192.168.0.111", port: 5555, server: 5038, model: undefined, icon: undefined },
      { name: "Tab", host: "192.168.0.28", port: undefined, server: undefined, model: "SM_P613", icon: "tablet" },
    ]);
  });

  test("rejects a device without a host, and an unknown icon", () => {
    expect(() => load('[adb]\n[[adb.device]]\nname = "x"\n')).toThrow(/adb\.device\[0\]\.host/);
    expect(() => load('[adb]\n[[adb.device]]\nname = "x"\nhost = "h"\nicon = "toaster"\n')).toThrow(/icon/);
  });
});

// ---------------------------------------------------------------------------
// REST: GET /api/adb `expected`, POST /api/adb/reconnect/:name
// ---------------------------------------------------------------------------

import { RestHandler } from "../rest-handler.js";
import { ToolEngine } from "../tool-engine.js";
import { makeFakeContext, fakeAgentEngine, type FakeContext } from "./helpers/fake-context.js";

describe("RestHandler /api/adb with [[adb.device]]", () => {
  let fc: FakeContext;
  let h: RestHandler;
  beforeEach(async () => {
    // 203.0.113.0/24 is TEST-NET-3: never routed, so the probe reports unreachable.
    fc = await makeFakeContext({ extraToml: [
      "[[adb.device]]", 'name = "Lab phone"', 'host = "203.0.113.7"', "port = 5555",
      "[[adb.device]]", 'name = "Rotating tab"', 'host = "203.0.113.8"', 'icon = "tablet"',
    ].join("\n") });
    h = new RestHandler(fc.ctx, fakeAgentEngine(), new ToolEngine(fc.ctx));
  });
  afterEach(() => fc.cleanup());

  test("GET reports each configured device, missing ones probed when a port is known", async () => {
    const res = await h.handleDashboardApi("GET", "/api/adb", "");
    expect(res.status).toBe(200);
    const d = res.data as { devices: unknown[]; expected: Array<{ name: string; status: string; reachable: boolean | null; icon: string }> };
    expect(Array.isArray(d.devices)).toBe(true);
    expect(d.expected.map((e) => e.name)).toEqual(["Lab phone", "Rotating tab"]);
    expect(d.expected[0]).toMatchObject({ status: "missing", reachable: false });
    expect(d.expected[1]).toMatchObject({ status: "missing", reachable: null, icon: "tablet" });
  });

  // No successful-path POST here: it would run `adb connect` against the
  // machine's real shared adb server. The dialled target is covered by reconnectTarget.
  test("reconnect: POST only, configured names only", async () => {
    expect((await h.handleDashboardApi("GET", "/api/adb/reconnect/Lab%20phone", "")).status).toBe(405);
    expect((await h.handleDashboardApi("POST", "/api/adb/reconnect/nope", "")).status).toBe(404);
  });

  test("device details: GET only, configured names only, no details for a device that is not online", async () => {
    expect((await h.handleDashboardApi("POST", "/api/adb/device/Lab%20phone", "")).status).toBe(405);
    expect((await h.handleDashboardApi("GET", "/api/adb/device/nope", "")).status).toBe(404);
    const res = await h.handleDashboardApi("GET", "/api/adb/device/Lab%20phone", "");
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ ok: true, details: null, device: { name: "Lab phone", status: "missing", host: "203.0.113.7" } });
  });

  test("labels: overview carries the adb label; POST validates kind, name and length; blank clears", async () => {
    const post = (path: string, body: unknown) => h.handleDashboardApi("POST", path, typeof body === "string" ? body : JSON.stringify(body));
    expect((await h.handleDashboardApi("GET", "/api/label/adb/Lab%20phone", "")).status).toBe(405);
    expect((await post("/api/label/nope/Lab%20phone", { label: "x" })).status).toBe(400);
    expect((await post("/api/label/adb/nope", { label: "x" })).status).toBe(404);
    expect((await post("/api/label/adb/Lab%20phone", { label: 5 })).status).toBe(400);
    expect((await post("/api/label/adb/Lab%20phone", "{bad")).status).toBe(400);
    expect((await post("/api/label/adb/Lab%20phone", { label: "x".repeat(41) })).status).toBe(400);

    const ok = await post("/api/label/adb/Lab%20phone", { label: " Bench phone " });
    expect(ok).toMatchObject({ status: 200, data: { ok: true, label: "Bench phone" } });
    expect(fc.state.getDisplayLabels("adb")).toEqual({ "Lab phone": "Bench phone" });
    const overview = (await h.handleDashboardApi("GET", "/api/adb", "")).data as { expected: Array<{ name: string; label: string | null; sharing: unknown; ownStatus: string }> };
    expect(overview.expected.map((e) => [e.name, e.label, e.sharing, e.ownStatus])).toEqual([
      ["Lab phone", "Bench phone", null, "missing"],
      ["Rotating tab", null, null, "missing"],
    ]);

    expect((await post("/api/label/adb/Lab%20phone", { label: "" })).status).toBe(200);
    expect(fc.state.getDisplayLabels("adb")).toEqual({});
    // Sessions: unknown names are refused.
    expect((await post("/api/label/session/ghost", { label: "x" })).status).toBe(404);
  });

  test("pin-port: POST only, configured names only, refuses a device that is not online", async () => {
    expect((await h.handleDashboardApi("GET", "/api/adb/pin-port/Lab%20phone", "")).status).toBe(405);
    expect((await h.handleDashboardApi("POST", "/api/adb/pin-port/nope", "")).status).toBe(404);
    const res = await h.handleDashboardApi("POST", "/api/adb/pin-port/Lab%20phone", "");
    expect(res.status).toBe(409);
    expect(res.data).toMatchObject({ ok: false });
  });
});
