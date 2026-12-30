import { describe, expect, test } from "bun:test";
import {
  SHARING_STALE_MS,
  parseSharingFile,
  parseSharingLine,
  parseSharingTime,
} from "../agent-sharing.js";

// Lines in the two shapes found on the test devices, with made-up holders.
const NOW = Date.parse("2026-12-30T12:00:00Z");

describe("parseSharingTime", () => {
  test("US zone abbreviations, ISO Z, numeric offsets", () => {
    expect(parseSharingTime("2026-12-22 08:50 EST")).toBe("2026-12-22T13:50:00.000Z");
    expect(parseSharingTime("2026-07-01 08:50 EDT")).toBe("2026-07-01T12:50:00.000Z");
    expect(parseSharingTime("2026-12-18T12:17:43Z")).toBe("2026-12-18T12:17:43.000Z");
    expect(parseSharingTime("2026-12-18 12:17 +0100")).toBe("2026-12-18T11:17:00.000Z");
  });
  test("unknown zones and junk are unreadable", () => {
    expect(parseSharingTime("2026-12-22 08:50 XYZ")).toBeNull();
    expect(parseSharingTime("yesterday")).toBeNull();
  });
});

describe("parseSharingLine", () => {
  test("table row: holder is the cell before any ': ' description", () => {
    const ev = parseSharingLine("| OUT | Bench (agent, suite.sh): instrumented run X; restores settings | 2026-12-27 00:21 EST | default IME A |");
    expect(ev).toEqual({ kind: "OUT", holder: "Bench (agent, suite.sh)", at: "2026-12-27T05:21:00.000Z", until: null, note: "default IME A" });
  });
  test("log line with until", () => {
    const ev = parseSharingLine("- 2026-12-18T12:17:43Z OUT agent-a@host-1 until 2026-12-18T14:17:43Z: reinstall + smoke");
    expect(ev).toEqual({ kind: "OUT", holder: "agent-a@host-1", at: "2026-12-18T12:17:43.000Z", until: "2026-12-18T14:17:43.000Z", note: "reinstall + smoke" });
  });
  test("log line without until; holder with a parenthesis", () => {
    expect(parseSharingLine("- 2026-12-20T12:03:56Z IN agent-b (bench): installed and kept X: notes")).toMatchObject({
      kind: "IN", holder: "agent-b (bench)", note: "installed and kept X: notes",
    });
  });
  test("other lines are ignored", () => {
    expect(parseSharingLine("| Field | Value |")).toBeNull();
    expect(parseSharingLine("## Log")).toBeNull();
    expect(parseSharingLine("Notes: OUT of date")).toBeNull();
  });
});

describe("parseSharingFile", () => {
  test("every OUT has its IN: free", () => {
    const s = parseSharingFile([
      "## Device info", "| Field | Value |", "| --- | --- |", "| Name | Phone |", "---",
      "| OUT | A (agent) | 2026-12-27 06:12 EST | dictation |",
      "| IN | A (agent) | 2026-12-27 06:16 EST | done |",
    ].join("\n"), NOW);
    expect(s).toMatchObject({ state: "free", holds: [], events: 2, last: { kind: "IN", holder: "A (agent)" } });
  });

  test("an open recent OUT is in use; the IN of another holder does not close it", () => {
    const s = parseSharingFile([
      "- 2026-12-30T11:00:00Z OUT agent-a until 2026-12-30T13:00:00Z: run",
      "- 2026-12-30T11:05:00Z OUT agent-b: other run",
      "- 2026-12-30T11:30:00Z IN agent-b: done",
    ].join("\n"), NOW);
    expect(s.state).toBe("in-use");
    expect(s.holds).toEqual([{ holder: "agent-a", since: "2026-12-30T11:00:00.000Z", until: "2026-12-30T13:00:00.000Z", note: "run", stale: false }]);
  });

  test("repeated OUTs of one holder are one checkout, closed by one IN", () => {
    const s = parseSharingFile([
      "- 2026-12-30T10:00:00Z OUT agent-a until 2026-12-30T13:00:00Z: run",
      "- 2026-12-30T10:10:00Z OUT agent-a until 2026-12-30T13:10:00Z: run",
      "- 2026-12-30T10:20:00Z OUT agent-a until 2026-12-30T13:20:00Z: run",
    ].join("\n"), NOW);
    expect(s.holds.map((h) => h.since)).toEqual(["2026-12-30T10:20:00.000Z"]);
    const closed = parseSharingFile([
      "- 2026-12-30T10:00:00Z OUT agent-a: run",
      "- 2026-12-30T10:05:00Z OUT agent-a: run",
      "- 2026-12-30T10:30:00Z IN agent-a: done",
    ].join("\n"), NOW);
    expect(closed.state).toBe("free");
  });

  test("an IN whose holder was spelled differently closes the latest open OUT", () => {
    const s = parseSharingFile([
      "| OUT | Bench (agent, suite.sh): long description | 2026-12-30 06:00 EST | x |",
      "| IN | Bench (agent, suite) | 2026-12-30 06:30 EST | y |",
    ].join("\n"), NOW);
    expect(s.state).toBe("free");
  });

  test("past its until, or old without one: stale, not in use", () => {
    const pastUntil = parseSharingFile("- 2026-12-30T08:00:00Z OUT a until 2026-12-30T10:00:00Z: x", NOW);
    expect(pastUntil.state).toBe("stale");
    const old = new Date(NOW - SHARING_STALE_MS - 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    expect(parseSharingFile(`- ${old} OUT a: x`, NOW).state).toBe("stale");
    const fresh = new Date(NOW - SHARING_STALE_MS + 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    expect(parseSharingFile(`- ${fresh} OUT a: x`, NOW).state).toBe("in-use");
  });

  test("STATUS header: FREE is free, anything else is in use", () => {
    expect(parseSharingFile("# agent-sharing\nSTATUS: FREE\n\n## Log\n", NOW)).toMatchObject({ state: "free", header: "FREE" });
    expect(parseSharingFile("# agent-sharing\nSTATUS: IN USE by agent-a\n", NOW)).toMatchObject({ state: "in-use", header: "IN USE by agent-a" });
  });

  test("empty or missing file: none", () => {
    expect(parseSharingFile("", NOW)).toMatchObject({ state: "none", events: 0, last: null, header: null });
  });
});
