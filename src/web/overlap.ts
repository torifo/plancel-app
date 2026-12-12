/**
 * Stays that cover the same night: two different inns held for one evening,
 * where the family will take one of them (owner 2026-11-12: 「おにやまホテルと
 * 白菊が日付ブッキングしててどっちかを取るって比較をするのが理想」 — one was
 * the owner's, the other his mother's, shared with him).
 *
 * The same goes for getting there: a flight and a train (or two flights) held
 * for the same hours are alternatives, since nobody rides both (owner
 * 2026-11-12: 「同じ日の同じ時間帯の飛行機や電車の予約は比較する機能がいる」).
 *
 * Nothing is stored. The groups are worked out from the rows each time, the
 * caller's own and those shared with them alike, and they only inform: a
 * family may hold two inns on purpose, so nothing here blocks a write.
 *
 * Mirrored as plain JS in web/index.html (`findOverlaps`); the pair is pinned
 * by src/web/tests/overlap_mirror_test.ts.
 */
import { toInstantOrNull } from "./instant.ts";

export interface OverlapRow {
  id: string;
  service: string;
  plan: string | null;
  startsAt: string;
  endsAt: string | null;
  status: string;
  kind?: string | null;
  timeTentative?: boolean;
}

export interface OverlapGroup {
  /** What clashes: inns for the same night, rides for the same hours, or parking for the same days. */
  kind: "stay" | "transport" | "parking";
  /** First night (stay), day of the first departure (transport) or first entry day (parking), as a JST date (YYYY-MM-DD). */
  from: string;
  /** The morning the last stay ends, the day the last ride arrives, or the last exit day (parking), as a JST date. */
  to: string;
  /** The reservations in it, earliest first (then by id). */
  ids: string[];
}

/** Kinds that carry people from one place to another. A hired car is not one: it is kept alongside. */
const RIDES = new Set(["flight", "train", "bus"]);
/** How long a ride with no arrival time is taken to last. */
const RIDE_MS = 3_600_000;

const DAY_MS = 86_400_000;
const JST_MS = 9 * 3_600_000;
const fold = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
const dayOf = (ms: number): number => Math.floor((ms + JST_MS) / DAY_MS);
export const dateOf = (day: number): string =>
  Temporal.Instant.fromEpochMilliseconds(day * DAY_MS).toString().slice(0, 10);

/**
 * The nights a row covers, as JST day numbers [first, end) — or null when it
 * is not a stay. A row with no kind counts as a stay when it ends on a later
 * day (how every inn was entered before kinds existed).
 */
export function nightsOf(r: OverlapRow): [number, number] | null {
  const start = toInstantOrNull(r.startsAt)?.epochMilliseconds;
  if (start === undefined) return null;
  const end = r.endsAt === null ? undefined : toInstantOrNull(r.endsAt)?.epochMilliseconds;
  const first = dayOf(start);
  const last = end === undefined ? first : dayOf(end);
  const kind = r.kind ?? null;
  if (kind !== null && kind !== "stay") return null;
  if (kind === null && last <= first) return null;
  return [first, Math.max(last, first + 1)];
}

/**
 * The hours a ride covers, as epoch ms [departure, arrival) — or null when it
 * is not a ride or its time is not known yet (only the day). With no arrival
 * time (none given, or only a date) it is taken to last an hour.
 */
export function rideSpanOf(r: OverlapRow): [number, number] | null {
  if (!RIDES.has(r.kind ?? "")) return null;
  const start = toInstantOrNull(r.startsAt)?.epochMilliseconds;
  if (start === undefined) return null;
  const atMidnight = (ms: number) => (ms + JST_MS) % DAY_MS === 0;
  if (r.timeTentative === true && atMidnight(start)) return null;
  const end = r.endsAt === null ? undefined : toInstantOrNull(r.endsAt)?.epochMilliseconds;
  return [start, end === undefined || end <= start || atMidnight(end) ? start + RIDE_MS : end];
}

/**
 * The days a parking booking covers, as JST day numbers [entry, exit + 1) —
 * both ends count, since the car is there on the day it goes in and on the day
 * it comes out — or null when it is not parking. No exit (or one before the
 * entry) is the entry day alone.
 */
export function parkingDaysOf(r: OverlapRow): [number, number] | null {
  if (r.kind !== "parking") return null;
  const start = toInstantOrNull(r.startsAt)?.epochMilliseconds;
  if (start === undefined) return null;
  const end = r.endsAt === null ? undefined : toInstantOrNull(r.endsAt)?.epochMilliseconds;
  const first = dayOf(start);
  const last = end === undefined ? first : Math.max(dayOf(end), first);
  return [first, last + 1];
}

export function findOverlaps(rows: OverlapRow[]): OverlapGroup[] {
  const live = rows.filter((r) => r.status === "candidate" || r.status === "confirmed");
  const group = (
    kind: OverlapGroup["kind"],
    spanOf: (r: OverlapRow) => [number, number] | null,
    day: (n: number) => number,
    inclusive = false,
  ): OverlapGroup[] => {
    const items = live.flatMap((r) => {
      const n = spanOf(r);
      return n === null ? [] : [{ r, a: n[0], b: n[1] }];
    }).sort((x, y) => x.a - y.a || x.r.id.localeCompare(y.r.id));
    // Union-find over the pairs that share a night (or an hour). Two rows of
    // one plan are already a 「どれか1つに」 card, and the same name at the
    // same start is the same booking entered twice (the merge note) — neither
    // is a clash to weigh.
    const parent = items.map((_, i) => i);
    const root = (i: number): number => parent[i] === i ? i : (parent[i] = root(parent[i]!));
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const x = items[i]!, y = items[j]!;
        if (y.a >= x.b || x.a >= y.b) continue;
        if (x.r.plan !== null && x.r.plan === y.r.plan) continue;
        if (day(x.a) === day(y.a) && fold(x.r.service) === fold(y.r.service)) continue;
        parent[root(j)] = root(i);
      }
    }
    const groups = new Map<number, typeof items>();
    items.forEach((s, i) => {
      const k = root(i);
      groups.set(k, [...(groups.get(k) ?? []), s]);
    });
    return [...groups.values()].filter((g) => g.length > 1).map((g) => ({
      kind,
      from: dateOf(day(Math.min(...g.map((s) => s.a)))),
      to: dateOf(day(Math.max(...g.map((s) => s.b))) - (inclusive ? 1 : 0)),
      ids: g.map((s) => s.r.id),
    }));
  };
  return [
    ...group("stay", nightsOf, (n) => n),
    ...group("transport", rideSpanOf, dayOf),
    // The span's end is exclusive, but the exit day itself is the last day.
    ...group("parking", parkingDaysOf, (n) => n, true),
  ];
}

/**
 * Party size: who goes, set by the family or worked out (owner 2026-11-13:
 * 「招待した人数以上の予約があるパターンもある」「4人でいって２人ずつしか買え
 * ないこともある」). Bookings that overlap are not always alternatives: four
 * people on two 2-seat bookings of the same hours use both. A group is read
 * against the party:
 *   split  — the seats add up to the party or fewer: halves of one party, all used
 *   over   — more seats than people: some are to be dropped (`total - party` of them)
 *   choose — a booking does not say how many it is for: one of them, as before
 */
export type OverlapMode = "choose" | "split" | "over";

export interface PartyRow {
  id: string;
  status: string;
  people?: number | null;
  service?: string;
  startsAt?: string;
  /** The booking number, when known (two rows with the same one are one booking). */
  ref?: string | null;
}

/**
 * How many go: the trip's explicit count when set, else worked out from the
 * trip's live bookings — the largest number of seats one booking holds, where
 * the same thing booked more than once on one day counts as one (JAL665 bought
 * as 2 + 2 seats is four people, not two). Null when no booking says.
 */
export function partySize(
  explicit: number | null | undefined,
  tripRows: PartyRow[],
): { party: number | null; inferred: boolean } {
  if (explicit != null) return { party: explicit, inferred: false };
  const slots = new Map<string, number>();
  const peopleByRef = new Map<string, number>();
  for (const r of tripRows) {
    if ((r.status !== "candidate" && r.status !== "confirmed") || r.people == null) continue;
    const at = r.startsAt === undefined
      ? undefined
      : toInstantOrNull(r.startsAt)?.epochMilliseconds;
    const key = r.service !== undefined && at !== undefined
      ? `${fold(r.service)}|${dayOf(at)}`
      : `#${r.id}`;
    // The same booking number entered twice is one booking, not more people.
    const ref = fold(r.ref ?? "");
    let added = r.people;
    if (ref !== "") {
      const refKey = JSON.stringify([key, ref]);
      const previous = peopleByRef.get(refKey) ?? 0;
      if (r.people <= previous) continue;
      peopleByRef.set(refKey, r.people);
      added -= previous;
    }
    slots.set(key, (slots.get(key) ?? 0) + added);
  }
  return slots.size > 0
    ? { party: Math.max(...slots.values()), inferred: true }
    : { party: null, inferred: false };
}

export function classifyAlternatives(
  live: PartyRow[],
  party: number | null,
): { mode: OverlapMode; total: number | null } {
  if (party === null || live.length === 0 || live.some((r) => r.people == null)) {
    return { mode: "choose", total: null };
  }
  const total = live.reduce((n, r) => n + (r.people as number), 0);
  return { mode: total <= party ? "split" : "over", total };
}

/**
 * The same flight, inn or lot on the same day, held as more than one booking
 * (owner 2026-11-13: 「最初から分けて取ったぶんはネストして見えるようにするべき」).
 * Read like any overlap, with two differences:
 *   - with no trip count to read against, bookings that each say how many
 *     they are for are halves of one party — that is what entering the count
 *     per booking means — so they are one ride, not a choice;
 *   - the same booking number twice is the same booking entered twice: never
 *     halves, whatever the counts say.
 */
export function classifyRide(
  live: PartyRow[],
  party: number | null,
): { mode: OverlapMode; total: number | null } {
  const refs = live.map((r) => fold(r.ref ?? "")).filter((r) => r !== "");
  const c = party === null && live.length > 0 && live.every((r) => r.people != null)
    ? { mode: "split" as const, total: live.reduce((n, r) => n + (r.people as number), 0) }
    : classifyAlternatives(live, party);
  return new Set(refs).size < refs.length && c.mode === "split"
    ? { mode: "over", total: c.total }
    : c;
}
