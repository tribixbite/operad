/**
 * agent-sharing.ts — who is using a shared test device, from the device's
 * own `/sdcard/agent-sharing.md`.
 *
 * Agents on several machines check a LAN test phone OUT before driving its
 * UI and back IN afterwards, by appending a line to that file (append-only;
 * nobody deletes other agents' lines). Two line formats are in use:
 *
 *   Table rows (most devices):
 *     | OUT | CleverKeys (agent, kb-bench) | 2026-12-22 08:50 EST | what and why |
 *     | IN  | CleverKeys (agent, kb-bench) | 2026-12-22 09:17 EST | what was left |
 *   The holder cell can carry a description after ": " — the holder is the
 *   part before it.
 *
 *   Log lines (files kept by agents on other machines):
 *     - 2026-12-18T12:17:43Z OUT claude-453fb325@wills-pc until 2026-12-18T14:17:43Z: task
 *     - 2026-12-18T12:17:51Z IN claude-453fb325@wills-pc: what was left
 *   optionally under a `STATUS: FREE` header line.
 *
 * Events are read in file order (the file is append-only, so that is time
 * order). A holder's OUT replaces any earlier open OUT of theirs (agents
 * re-issue OUT to extend a checkout), and their IN closes it. When no open
 * OUT has the IN's holder (names drift between OUT and IN, e.g.
 * "x@host" → "x"), the IN closes the most recent open OUT, so a misspelt
 * check-in never leaves a device looking busy forever. An OUT that is past its `until`, or older
 * than SHARING_STALE_MS without one, counts as a stale checkout, not use.
 */

/** A checkout with no `until` and no check-in for this long is stale. */
export const SHARING_STALE_MS = 12 * 60 * 60_000;

/** Where agents keep the log on each device. */
export const SHARING_FILE = "/sdcard/agent-sharing.md";

/** One OUT or IN line. */
export interface SharingEvent {
  kind: "OUT" | "IN";
  holder: string;
  /** ISO time of the event, null when the line's time could not be read. */
  at: string | null;
  /** ISO end of the checkout an OUT announced, else null. */
  until: string | null;
  note: string;
}

/** An OUT with no IN after it. */
export interface SharingHold {
  holder: string;
  since: string | null;
  until: string | null;
  note: string;
  /** Past `until`, or older than SHARING_STALE_MS without one. */
  stale: boolean;
}

/**
 * in-use — someone has it checked out (a current, non-stale OUT, or a
 *          STATUS header other than FREE).
 * stale  — only checkouts that look abandoned are open.
 * free   — every OUT has its IN.
 * none   — the file is missing or has no OUT/IN lines.
 */
export type SharingState = "in-use" | "stale" | "free" | "none";

/** What the dashboard shows about a device's sharing log. */
export interface SharingStatus {
  state: SharingState;
  /** Open checkouts, oldest first. */
  holds: SharingHold[];
  /** The last OUT/IN line, null when there is none. */
  last: SharingEvent | null;
  /** The `STATUS:` header value, when the file has one. */
  header: string | null;
  /** Number of OUT/IN lines read. */
  events: number;
}

/** Offsets of the US zone abbreviations the logs use. */
const ZONE_OFFSETS: Record<string, string> = {
  UTC: "Z", GMT: "Z", Z: "Z",
  EST: "-05:00", EDT: "-04:00", CST: "-06:00", CDT: "-05:00",
  MST: "-07:00", MDT: "-06:00", PST: "-08:00", PDT: "-07:00",
};

/**
 * "2026-12-22 08:50 EST" / "2026-12-18T12:17:43Z" → ISO string, null when
 * unreadable. A time without a zone is read as the daemon's local time.
 */
export function parseSharingTime(text: string): string | null {
  const t = text.trim();
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*([A-Za-z]{1,4}|[+-]\d{2}:?\d{2})?$/.exec(t);
  if (!m) return null;
  const [, date, time, zone] = m;
  let suffix = "";
  if (zone) {
    if (/^[+-]/.test(zone)) suffix = zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone;
    else {
      const off = ZONE_OFFSETS[zone.toUpperCase()];
      if (off === undefined) return null;
      suffix = off;
    }
  }
  const ms = Date.parse(`${date}T${time.length === 5 ? `${time}:00` : time}${suffix}`);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** "CleverKeys (agent, x): long description" → "CleverKeys (agent, x)". */
function holderOf(cell: string): string {
  const i = cell.indexOf(": ");
  return (i >= 0 ? cell.slice(0, i) : cell).trim();
}

/** Parse one line; null for anything that is not an OUT/IN line. */
export function parseSharingLine(raw: string): SharingEvent | null {
  const line = raw.trim();

  // Table row: | OUT | holder | time | note |
  const row = /^\|\s*(OUT|IN)\s*\|(.*)$/.exec(line);
  if (row) {
    const cells = row[2].split("|").map((c) => c.trim());
    if (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
    const [who = "", time = "", ...rest] = cells;
    return {
      kind: row[1] as "OUT" | "IN",
      holder: holderOf(who),
      at: parseSharingTime(time),
      until: null,
      note: rest.join(" | "),
    };
  }

  // Log line: - <ISO> OUT holder [until <ISO>]: note
  const log = /^[-*]\s+(\S+)\s+(OUT|IN)\s+(.+)$/.exec(line);
  if (log) {
    const rest = log[3];
    // The until time has colons of its own; the separator is the colon before whitespace.
    const withUntil = /^(.*?)\s+until\s+(\S+):(?:\s+(.*))?$/.exec(rest);
    const plain = /^(.*?):\s+(.*)$/.exec(rest);
    const holder = withUntil?.[1] ?? plain?.[1] ?? rest.replace(/:$/, "");
    return {
      kind: log[2] as "OUT" | "IN",
      holder: holder.trim(),
      at: parseSharingTime(log[1]),
      until: withUntil ? parseSharingTime(withUntil[2]) : null,
      note: (withUntil?.[3] ?? plain?.[2] ?? "").trim(),
    };
  }
  return null;
}

const sameHolder = (a: string, b: string) =>
  a.replace(/\s+/g, " ").toLowerCase() === b.replace(/\s+/g, " ").toLowerCase();

/** Read a whole agent-sharing.md. `now` decides which checkouts are stale. */
export function parseSharingFile(text: string, now: number = Date.now()): SharingStatus {
  const events: SharingEvent[] = [];
  let header: string | null = null;
  for (const line of text.split("\n")) {
    const h = /^STATUS:\s*(.+)$/i.exec(line.trim());
    if (h && header === null) header = h[1].trim();
    const ev = parseSharingLine(line);
    if (ev) events.push(ev);
  }

  let open: SharingEvent[] = [];
  for (const ev of events) {
    const others = open.filter((o) => !sameHolder(o.holder, ev.holder));
    if (ev.kind === "OUT") {
      // Agents re-issue OUT to extend a checkout: it replaces their earlier one.
      open = [...others, ev];
    } else if (others.length < open.length) {
      open = others;
    } else {
      open = open.slice(0, -1); // holder renamed between OUT and IN
    }
  }

  const holds: SharingHold[] = open.map((ev) => {
    const since = ev.at ? Date.parse(ev.at) : NaN;
    const until = ev.until ? Date.parse(ev.until) : NaN;
    const stale = !Number.isNaN(until) ? until < now : !Number.isNaN(since) && now - since > SHARING_STALE_MS;
    return { holder: ev.holder, since: ev.at, until: ev.until, note: ev.note, stale };
  });

  let state: SharingState;
  if (holds.some((h) => !h.stale)) state = "in-use";
  else if (header && !/^free\b/i.test(header)) state = "in-use";
  else if (holds.length > 0) state = "stale";
  else state = events.length > 0 || header ? "free" : "none";

  return { state, holds, last: events.at(-1) ?? null, header, events: events.length };
}
