import { describe, expect, test } from "bun:test";
import {
  AdbAutoReconnect,
  MAX_RECONNECT_BACKOFF_MS,
  backoffMs,
  planReconnects,
  type ReconnectHistory,
} from "../adb-reconnect.js";
import type { AdbServerListing } from "../adb-devices.js";
import { AdbDirectory } from "../adb-directory.js";
import type { AdbExpectedDevice } from "../types.js";

// TEST-NET-3 addresses: never routable, so nothing here can reach a real phone.
const tab: AdbExpectedDevice = { name: "Tab", host: "203.0.113.28", server: 5038 };
const note: AdbExpectedDevice = { name: "Note", host: "203.0.113.111", port: 5555, server: 5038 };
const shared: AdbExpectedDevice = { name: "Shared", host: "203.0.113.7", port: 5555 };

const listing = (server: number, ...rows: Array<[string, string]>): AdbServerListing => ({
  server,
  devices: rows.map(([serial, state]) => ({ serial, state })),
});

describe("planReconnects", () => {
  test("dials missing and offline devices on their own server; skips online and unauthorized", () => {
    const steps = planReconnects(
      [tab, note, shared, { name: "Unauth", host: "203.0.113.9", server: 5038 }],
      [
        listing(5037, ["203.0.113.28:5555", "device"]),
        listing(5038, ["203.0.113.111:5555", "offline"], ["203.0.113.9:5555", "unauthorized"]),
      ],
      new Map(), 0, 120_000,
    );
    // Tab is online only on the shared server: still missing from 5038.
    // Shared is missing on 5037 (its own server).
    expect(steps).toEqual([
      { name: "Tab", server: 5038, target: "203.0.113.28:5555", dropSerial: null },
      { name: "Note", server: 5038, target: "203.0.113.111:5555", dropSerial: "203.0.113.111:5555" },
      { name: "Shared", server: 5037, target: "203.0.113.7:5555", dropSerial: null },
    ]);
  });

  test("an online device on its server is left alone", () => {
    expect(planReconnects([note], [listing(5038, ["203.0.113.111:5555", "device"])], new Map(), 0, 120_000)).toEqual([]);
  });

  test("backoff holds a device that failed recently", () => {
    const history = new Map<string, ReconnectHistory>([["Note", { lastAttempt: 1000, failures: 2 }]]);
    // 2 failures → 2 × interval.
    expect(planReconnects([note], [], history, 1000 + 239_999, 120_000)).toEqual([]);
    expect(planReconnects([note], [], history, 1000 + 240_000, 120_000)).toHaveLength(1);
  });
});

describe("planReconnects — known hosts", () => {
  test("dials the address the device was last verified at, not the configured one", () => {
    const steps = planReconnects([tab], [], new Map(), 0, 120_000, { Tab: "203.0.113.190" });
    expect(steps.map((s) => s.target)).toEqual(["203.0.113.190:5555"]);
  });
});

describe("backoffMs", () => {
  test("doubles per failure and caps", () => {
    expect(backoffMs(60_000, 0)).toBe(0);
    expect(backoffMs(60_000, 1)).toBe(60_000);
    expect(backoffMs(60_000, 3)).toBe(240_000);
    expect(backoffMs(60_000, 20)).toBe(MAX_RECONNECT_BACKOFF_MS);
  });
});

describe("AdbAutoReconnect.tick", () => {
  function harness(opts: { reachable: boolean; connectOut: string; listings: AdbServerListing[] }) {
    const calls: Array<{ server: number; args: string[] }> = [];
    const logs: string[] = [];
    let sharedChanges = 0;
    let now = 1_000_000;
    const hosts: Record<string, string> = {};
    const directory = new AdbDirectory({
      adbBin: "adb-not-run",
      hosts: { get: () => hosts, set: (n, h) => { hosts[n] = h; } },
      list: (server) => opts.listings.find((l) => l.server === server) ?? { server, devices: [] },
      adb: async (server, args) => {
        calls.push({ server, args });
        return args[0] === "connect" ? opts.connectOut : "";
      },
    });
    const r = new AdbAutoReconnect({
      directory,
      devices: () => [note],
      intervalMs: () => 120_000,
      log: { info: (m) => logs.push(m), debug: (m) => logs.push(m) },
      onSharedServerChange: () => sharedChanges++,
      now: () => now,
      probe: async () => opts.reachable,
    });
    return { r, calls, logs, advance: (ms: number) => { now += ms; }, shared: () => sharedChanges };
  }

  test("an offline device is disconnected, then reconnected on its server", async () => {
    const h = harness({ reachable: true, connectOut: "connected to 203.0.113.111:5555", listings: [listing(5038, ["203.0.113.111:5555", "offline"])] });
    const res = await h.r.tick();
    expect(res.map((x) => x.ok)).toEqual([true]);
    expect(h.calls).toEqual([
      { server: 5038, args: ["disconnect", "203.0.113.111:5555"] },
      { server: 5038, args: ["connect", "203.0.113.111:5555"] },
    ]);
    expect(h.shared()).toBe(0);
  });

  test("an unreachable device is never dialled and is not backed off", async () => {
    const h = harness({ reachable: false, connectOut: "", listings: [] });
    expect(await h.r.tick()).toEqual([]);
    expect(h.calls).toEqual([]);
    // Next round tries again straight away (it only probes).
    expect(await h.r.tick()).toEqual([]);
  });

  test("a refused connect backs off before the next attempt", async () => {
    const h = harness({ reachable: true, connectOut: "failed to connect to '203.0.113.111:5555': Connection refused", listings: [] });
    expect((await h.r.tick()).map((x) => x.ok)).toEqual([false]);
    h.advance(60_000);
    expect(await h.r.tick()).toEqual([]);
    h.advance(60_000);
    expect(await h.r.tick()).toHaveLength(1);
    expect(h.calls.filter((c) => c.args[0] === "connect")).toHaveLength(2);
  });
});
