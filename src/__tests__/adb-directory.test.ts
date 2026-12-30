import { describe, expect, test } from "bun:test";
import {
  AdbDirectory,
  FOREIGN_TTL_MS,
  connectSucceeded,
  parseDeviceDetails,
  subnetHosts,
  subnetOf,
  type AdbRunner,
} from "../adb-directory.js";
import { matchExpectedDevices, type AdbServerListing } from "../adb-devices.js";
import type { AdbExpectedDevice } from "../types.js";

// TEST-NET addresses only: nothing here can reach a real phone, and every
// adb call goes to an injected fake.
const note: AdbExpectedDevice = { name: "Note10+", host: "203.0.113.111", server: 5038, serial: "TESTSERIAL01" };
const saga: AdbExpectedDevice = { name: "Saga", host: "203.0.113.83", server: 5038, serial: "TESTSERIAL02" };

const row = (serial: string, state = "device", extra: Record<string, string> = {}) => ({ serial, state, ...extra });

describe("matchExpectedDevices — by hardware serial", () => {
  test("a device with a serial is found at a new address, on any server", () => {
    const listings: AdbServerListing[] = [
      { server: 5037, devices: [row("203.0.113.55:5555", "device", { hwSerial: "TESTSERIAL01" })] },
    ];
    const [s] = matchExpectedDevices([note], listings);
    expect(s.status).toBe("online");
    expect(s.host).toBe("203.0.113.55");
    expect(s.configuredHost).toBe("203.0.113.111");
    expect(s.hwSerial).toBe("TESTSERIAL01");
  });

  test("another phone at the configured address is not mistaken for it", () => {
    const listings: AdbServerListing[] = [
      { server: 5038, devices: [row("203.0.113.111:5555", "device", { hwSerial: "SOMEONE-ELSE" })] },
    ];
    const [s] = matchExpectedDevices([note], listings);
    expect(s.status).toBe("missing");
  });

  test("an offline entry (serial unreadable) matches by the known host", () => {
    const listings: AdbServerListing[] = [{ server: 5038, devices: [row("203.0.113.55:5555", "offline")] }];
    expect(matchExpectedDevices([note], listings)[0].status).toBe("missing");
    const [s] = matchExpectedDevices([note], listings, { "Note10+": "203.0.113.55" });
    expect(s.status).toBe("offline");
  });
});

/** A fake adb: per transport serial, the ro.serialno it answers; records calls. */
function fakeAdb(serials: Record<string, string>, connectable: Set<string> = new Set()) {
  const calls: string[] = [];
  const run: AdbRunner = async (server, args) => {
    calls.push(`${server} ${args.join(" ")}`);
    if (args[0] === "connect") return connectable.has(args[1]) ? `connected to ${args[1]}` : `failed to connect to ${args[1]}`;
    if (args[0] === "-s" && args[2] === "shell") return serials[args[1]] ?? "";
    return "";
  };
  return { run, calls };
}

function directory(listings: AdbServerListing[], adb: AdbRunner, opts: { open?: Set<string>; subnets?: string[]; now?: () => number } = {}) {
  const hosts: Record<string, string> = {};
  const dir = new AdbDirectory({
    adbBin: "adb-not-run",
    hosts: { get: () => hosts, set: (n, h) => { hosts[n] = h; } },
    subnets: () => opts.subnets ?? [],
    list: (server) => structuredClone(listings.find((l) => l.server === server) ?? { server, devices: [] }),
    adb,
    probe: async (host) => opts.open?.has(host) ?? false,
    now: opts.now,
  });
  return { dir, hosts };
}

describe("AdbDirectory", () => {
  test("reads each online transport's serial once and remembers where the device is", async () => {
    const adb = fakeAdb({ "203.0.113.55:5555": "TESTSERIAL01" });
    const { dir, hosts } = directory(
      [{ server: 5038, devices: [row("203.0.113.55:5555", "device", { transportId: "7" })] }],
      adb.run,
    );
    const { statuses } = await dir.overview([note]);
    expect(statuses[0].status).toBe("online");
    expect(hosts["Note10+"]).toBe("203.0.113.55");
    await dir.overview([note]);
    expect(adb.calls.filter((c) => c.includes("getprop"))).toHaveLength(1);
  });

  test("no configured serial: no getprop calls at all", async () => {
    const adb = fakeAdb({});
    const { dir } = directory([{ server: 5037, devices: [row("203.0.113.9:5555")] }], adb.run);
    await dir.listings([{ name: "x", host: "203.0.113.9" }]);
    expect(adb.calls).toEqual([]);
  });

  test("scanForMissing finds a device on another subnet and leaves strangers disconnected", async () => {
    const adb = fakeAdb(
      { "198.51.100.243:5555": "TESTSERIAL02", "198.51.100.7:5555": "FIRE-TV" },
      new Set(["198.51.100.243:5555", "198.51.100.7:5555"]),
    );
    let now = 1_000;
    const { dir, hosts } = directory([], adb.run, {
      open: new Set(["198.51.100.7", "198.51.100.243"]),
      subnets: ["198.51.100.0/24"],
      now: () => now,
    });
    const found = await dir.scanForMissing([saga], []);
    expect(found).toEqual(["Saga"]);
    expect(hosts.Saga).toBe("198.51.100.243");
    expect(adb.calls).toContain("5038 disconnect 198.51.100.7:5555");
    expect(adb.calls).not.toContain("5038 disconnect 198.51.100.243:5555");

    // The stranger is skipped until FOREIGN_TTL_MS passes.
    adb.calls.length = 0;
    await dir.scanForMissing([{ ...saga, name: "Saga2", serial: "NOPE" }], []);
    expect(adb.calls.some((c) => c.includes("198.51.100.7"))).toBe(false);
    now += FOREIGN_TTL_MS;
    await dir.scanForMissing([{ ...saga, name: "Saga2", serial: "NOPE" }], []);
    expect(adb.calls).toContain("5038 connect 198.51.100.7:5555");
  });

  test("scanForMissing never touches an address some server already lists", async () => {
    const adb = fakeAdb({}, new Set(["198.51.100.7:5555"]));
    const { dir } = directory([], adb.run, { open: new Set(["198.51.100.7"]), subnets: ["198.51.100.0/24"] });
    await dir.scanForMissing([saga], [{ server: 5037, devices: [row("198.51.100.7:41000", "offline")] }]);
    expect(adb.calls).toEqual([]);
  });

  test("sharing: reads agent-sharing.md of online devices through a live server, cached for SHARING_TTL_MS", async () => {
    let now = 5_000;
    const calls: string[] = [];
    const file = "| OUT | Bench (agent) | 2026-12-30 06:00 EST | run |";
    const run: AdbRunner = async (server, args) => {
      calls.push(`${server} ${args.join(" ")}`);
      if (args.includes("getprop")) return args[1] === "203.0.113.55:5555" ? "TESTSERIAL01" : "TESTSERIAL02";
      if (args[2] === "shell" && args[3].startsWith("cat ")) return args[1] === "203.0.113.55:5555" ? file : "@@nofile";
      return "";
    };
    const { dir } = directory([
      // Note10+ online on its own server 5038; Saga only on the shared 5037.
      { server: 5037, devices: [row("203.0.113.83:5555", "device", { transportId: "2" })] },
      { server: 5038, devices: [row("203.0.113.55:5555", "device", { transportId: "1" })] },
    ], run, { now: () => now });
    const { statuses } = await dir.overview([note, saga]);
    expect(statuses.map((s) => [s.name, s.status, s.ownStatus])).toEqual([["Note10+", "online", "online"], ["Saga", "online", "missing"]]);

    const first = await dir.sharing(statuses);
    expect(first["Note10+"]).toMatchObject({ state: "in-use", holds: [{ holder: "Bench (agent)" }] });
    expect(first.Saga).toMatchObject({ state: "none" });
    expect(calls).toContain(`5038 -s 203.0.113.55:5555 shell cat /sdcard/agent-sharing.md 2>/dev/null || echo @@nofile`);
    expect(calls.some((c) => c.startsWith("5037 -s 203.0.113.83:5555 shell cat"))).toBe(true);

    const reads = () => calls.filter((c) => c.includes(" shell cat ")).length;
    await dir.sharing(statuses);
    expect(reads()).toBe(2);
    now += 60_000;
    await dir.sharing(statuses);
    expect(reads()).toBe(4);
  });

  test("sharing: a failed read keeps the last answer; offline devices are not asked", async () => {
    let fail = false;
    const run: AdbRunner = async (_server, args) => {
      if (args.includes("getprop")) return "TESTSERIAL01";
      if (args[2] === "shell") return fail ? "" : "STATUS: FREE";
      return "";
    };
    let now = 0;
    const { dir } = directory([{ server: 5038, devices: [row("203.0.113.55:5555", "device", { transportId: "1" })] }], run, { now: () => now });
    const { statuses } = await dir.overview([note]);
    expect((await dir.sharing(statuses))["Note10+"].state).toBe("free");
    fail = true;
    now += 120_000;
    expect((await dir.sharing(statuses))["Note10+"].state).toBe("free");
    const offline = statuses.map((s) => ({ ...s, status: "offline" as const }));
    expect((await dir.sharing(offline))["Note10+"].state).toBe("free");
  });

  test("searchSubnets covers configured and remembered hosts plus adb.scan_subnets", () => {
    const { dir, hosts } = directory([], fakeAdb({}).run, { subnets: ["198.51.100.0/24"] });
    hosts.Saga = "192.0.2.243";
    expect(dir.searchSubnets([saga, note]).sort()).toEqual(["192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24"]);
  });
});

describe("helpers", () => {
  test("subnets", () => {
    expect(subnetOf("192.168.1.243")).toBe("192.168.1.0/24");
    expect(subnetOf("emulator-5554")).toBeNull();
    const hosts = subnetHosts("192.168.1.0/24");
    expect(hosts).toHaveLength(254);
    expect(hosts[0]).toBe("192.168.1.1");
    expect(hosts[253]).toBe("192.168.1.254");
  });

  test("connectSucceeded", () => {
    expect(connectSucceeded("connected to 1.2.3.4:5555")).toBe(true);
    expect(connectSucceeded("already connected to 1.2.3.4:5555")).toBe(true);
    expect(connectSucceeded("failed to connect to '1.2.3.4:5555': Connection refused")).toBe(false);
  });
});

describe("parseDeviceDetails", () => {
  test("reads identity, battery and screen from the details script output", () => {
    const out = [
      "@@serial", "TESTSERIAL01",
      "@@manufacturer", "samsung",
      "@@model", "SM-N975U1",
      "@@android", "12",
      "@@sdk", "31",
      "@@wm", "Physical size: 1440x3040", "Override size: 1080x2280",
      "@@battery",
      "Current Battery Service state:",
      "  AC powered: false",
      "  USB powered: true",
      "  Wireless powered: false",
      "  status: 2",
      "  level: 85",
      "  scale: 100",
      "  temperature: 287",
      "@@power",
      "  mWakefulness=Asleep",
      "Display Power: state=OFF",
    ].join("\r\n");
    expect(parseDeviceDetails(out)).toEqual({
      hwSerial: "TESTSERIAL01",
      manufacturer: "samsung",
      model: "SM-N975U1",
      android: "12",
      sdk: 31,
      screenSize: "1080x2280",
      battery: { level: 85, status: "charging", plugged: ["USB"], temperatureC: 28.7 },
      screen: "off",
      wakefulness: "Asleep",
    });
  });

  test("falls back to wakefulness for the screen and tolerates missing sections", () => {
    const d = parseDeviceDetails("@@power\n  mWakefulness=Awake\n");
    expect(d.screen).toBe("on");
    expect(d.battery).toBeNull();
    expect(d.model).toBeNull();
  });
});
