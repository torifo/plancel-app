/**
 * Per-user web reservation store (KV-backed, namespaced by browser token).
 *
 * The web UI (web/index.html, the MVP) is a per-user ledger: each browser
 * holds a random token (localStorage) and its reservations live in the
 * shared Deno KV under `["web", token, "resv", <id>]`. This is a deliberately
 * simpler shape than the event-sourced core domain (`src/core`) — it stores
 * plain reservation records the UI edits directly. Wiring it into the core's
 * event log / cron notifications is a later step; for now it is a
 * self-contained per-user store that the same KV database backs.
 */
import { NOTES_MAX } from "./notes.ts";
import { z } from "zod";
import { samePolicy, type WebPolicy, webPolicySchema } from "./policy.ts";
import { isFinished } from "./lifecycle.ts";
import {
  normalizeInstant,
  normalizeRequiredInstant,
  readableInstantSchema,
  toInstantOrNull,
} from "./instant.ts";
import { getTemplate } from "./policy-template.ts";
import { farePolicy, findFare } from "./fares.ts";

// The policy model (presets + arbitrary stage tables) and its math live in
// ./policy.ts; re-exported here because the record schema is this module's.
export { type WebPolicy, webPolicySchema } from "./policy.ts";

export const webStatusSchema = z.enum(["candidate", "confirmed", "to_cancel", "cancelled"]);
export type WebStatus = z.infer<typeof webStatusSchema>;

export const webKindSchema = z.enum([
  "stay",
  "meal",
  "flight",
  "train",
  "bus",
  "car",
  "parking",
  "activity",
  "other",
]);
export type WebKind = z.infer<typeof webKindSchema>;

/** One thing someone did to a reservation, kept so the family can see who did what and why. */
export const webLogWhatSchema = z.enum([
  "created",
  "booked",
  "confirmed",
  "dropped",
  "cancelled",
  "restored",
  "proposed_cancel",
  "proposed_confirm",
  "accepted",
  "declined",
  "policy_set",
  "policy_checked",
]);
export type WebLogWhat = z.infer<typeof webLogWhatSchema>;
export const webLogEntrySchema = z.object({
  at: z.string(),
  by: z.string().nullable(),
  byName: z.string(),
  what: webLogWhatSchema,
  note: z.string().nullable().default(null),
});
export type WebLogEntry = z.infer<typeof webLogEntrySchema>;
const LOG_MAX = 30;

/** Where a policy was checked, as one line: 1–200 characters, line breaks and runs of spaces folded. */
export const webPolicyFromTextSchema = z.string()
  .transform((s) => s.replace(/\s+/g, " ").trim())
  .pipe(z.string().min(1).max(200));

/** Where a cancellation policy was checked, and whether a person has confirmed it. */
export const webPolicyFromSchema = z.object({
  text: z.string(),
  at: z.string(),
  checkedAt: z.string().nullable().default(null),
  checkedBy: z.string().nullable().default(null),
});
export type WebPolicyFrom = z.infer<typeof webPolicyFromSchema>;

export const webReservationSchema = z.object({
  id: z.string().min(1),
  plan: z.string().nullable(),
  service: z.string().min(1),
  startsAt: z.string().min(1),
  /**
   * When it ends — a stay's checkout. Only the day matters (see
   * ./lifecycle.ts), and without it the start's own day has to stand for the
   * whole reservation, which files a multi-night trip into history on its first
   * morning. The parser has always extracted it (`ends_at` in src/parse/llm.ts);
   * this ledger was the one place dropping it. Defaulted so pre-2026-08-12
   * records still parse.
   */
  endsAt: z.string().nullable().default(null),
  amount: z.number().nullable(),
  // Optional venue (店名/住所). Defaulted so pre-2026-07-22 records still parse.
  location: z.string().nullable().default(null),
  /**
   * What the fixed fields cannot hold (first real Codex run, 2026-11-12): what
   * is included, how many people the amount covers, a booking number, a
   * no-show rule. One free-text note rather than a column for each — the ledger
   * watches deadlines; it does not need to understand these, only keep them.
   */
  notes: z.string().nullable().default(null),
  /**
   * The start TIME is a guess (「チェックインはたぶん 15:30」). The day is what
   * deadlines hang on, so a guessed time is safe to store — but it must not
   * read as confirmed, on the screen or in the calendar.
   */
  timeTentative: z.boolean().default(false),
  /** What it was before it was set to be cancelled, so 「キャンセルをやめる」 puts it back as it was. */
  prevStatus: z.enum(["candidate", "confirmed"]).optional(),
  /**
   * The outing this belongs to. NOT `plan`: a plan is alternatives of which one
   * is confirmed and the rest are cancelled; a trip is things that are all
   * used — the inn, the way there, the way back. Grouping only: nothing is
   * settled or cancelled through it.
   */
  trip: z.string().nullable().default(null),
  /**
   * Whether a reservation actually exists at the place. A candidate may be one
   * the family is holding, or only an idea not yet arranged (a train not yet
   * bought). The difference decides what losing means: a held one that is not
   * chosen must be cancelled with a call (to_cancel); an idea is simply out.
   * Old rows are all "booked" — that is what a candidate always meant.
   */
  booked: z.boolean().default(true),
  /**
   * What it is. A trip holds more than the inn — the flight, the train, the
   * rental car are reservations with deadlines too (owner 2026-11-12:
   * 「あくまで予約管理だから宿だけに絞っては使いにくい」). Null = not said.
   */
  kind: webKindSchema.nullable().default(null),
  /** Where it leaves from and arrives (transport), or is picked up and returned (a car). */
  from: z.string().nullable().default(null),
  to: z.string().nullable().default(null),
  /** Who made the booking in the real world — the person to ask, or to ask to cancel. */
  bookedBy: z.string().nullable().default(null),
  /**
   * Place in the family's order of preference among alternatives (1 = most
   * wanted), set by dragging inside a 「どれか1つ」 box (owner 2026-11-13:
   * 「ドラッグして移動して上が希望度高いみたいに共通して見れるように」). Kept on
   * the reservation itself so everyone it is shared with sees the same order.
   * Null = not ranked; such rows follow the ranked ones by time.
   */
  rank: z.number().int().min(1).max(99).nullable().default(null),
  /**
   * How many people this booking is for (owner 2026-11-13: 「4人でいって２人ずつ
   * しか買えないこともある」). Null = not said, read as "the whole party" — the
   * meaning every booking had before. With the trip's party size it tells two
   * bookings for the same hours apart: halves of one party (both used), or
   * more seats than people (some to drop). See ./overlap.ts.
   */
  people: z.number().int().min(1).max(99).nullable().default(null),
  /**
   * The booking reference the place issued (予約番号). Two bookings of one
   * flight made separately — two seats at one fare, two at another — are two
   * reservations, and this is what tells them apart (owner 2026-11-13:
   * 「予約を2つに分けてとったのにひとつにまとまってる」).
   */
  ref: z.string().nullable().default(null),
  /**
   * The fare or plan it was bought on (運賃: 「JAL スペシャルセイバー」). A known
   * fare fills the cancellation policy when none is given (./fares.ts).
   */
  fare: z.string().nullable().default(null),
  /** When booking opens (タイムズカーは2週間前の同時刻から, a car park from 0:00 on a set day); only for one not booked yet. */
  opensAt: z.string().nullable().default(null),
  /** Who did what, oldest first (at most 30). An entry of an unknown kind is dropped alone, so a rollback keeps the rest. */
  log: z.array(z.unknown()).catch([]).default([]).transform((xs) =>
    xs.flatMap((x) => {
      const e = webLogEntrySchema.safeParse(x);
      return e.success ? [e.data] : [];
    })
  ),
  /**
   * A member's proposal to the owner — cancel it, or confirm it (owner
   * 2026-11-13: how to recommend cancelling a booking someone invited you to).
   * Settling stays the owner's: a proposal changes nothing by itself, it is
   * shown and sent to the owner, and any change of status clears it.
   */
  suggestion: z.object({
    action: z.enum(["cancel", "confirm"]),
    byUserId: z.string(),
    byName: z.string(),
    at: z.string(),
    /** Why, in the proposer's words (「いらなくなった」の理由). */
    note: z.string().nullable().default(null),
    /** When the owner was told (the cron sweep), or null while not yet. */
    notifiedAt: z.string().nullable().default(null),
  }).nullable().default(null),
  policy: webPolicySchema,
  /** Where the policy was checked; null when a person entered it or it is unknown. */
  policyFrom: webPolicyFromSchema.nullable().catch(null).default(null),
  status: webStatusSchema,
  created_at: z.string(),
  updated_at: z.string(),
  /**
   * userId of whoever wrote the record last — an invited editor (sharing.ts)
   * is not always the owner. Defaulted so pre-2026-07-28 records still parse
   * (they carry no attribution, hence null).
   */
  updated_by: z.string().nullable().default(null),
});
export type WebReservation = z.infer<typeof webReservationSchema>;
export type WebSuggestion = NonNullable<WebReservation["suggestion"]>;

/**
 * Who a write is attributed to (`updated_by`): the acting userId, or null for
 * callers with no user identity (header-token / admin tooling).
 */
export type WebActor = string | null;

/**
 * Yen: a whole number, zero or more. A model once sent -500 and 1.5 and the UI
 * printed 「¥-500」 and 「¥1.5」 (issue #5). The stored record stays `z.number()`
 * so an old row never fails to load.
 */
const yenSchema = z.number().int("金額は円の整数で").min(0, "金額は 0 以上で");

/** Free text on write: trimmed, bounded, and an empty string is "none". */
const textSchema = (max: number) =>
  z.string().trim().max(max).transform((v) => (v === "" ? null : v)).nullable();
// Notes hold only what has no field (./notes.ts); the message says so.
const notesSchema = z.string().trim()
  .max(
    NOTES_MAX,
    `メモは${NOTES_MAX}字までです（人数・金額・予約番号・運賃・規定はそれぞれの欄へ）`,
  )
  .transform((v) => (v === "" ? null : v)).nullable();
const tripSchema = textSchema(60);
const placeSchema = textSchema(100);
const personSchema = textSchema(40);
const refSchema = textSchema(40);

/** Fields a client may set on create; server owns id/status/timestamps. */
export const webCreateSchema = z.object({
  plan: z.string().nullable().default(null),
  service: z.string().min(1),
  // Readable or refused (./instant.ts): the stored record stays `z.string()` so
  // a legacy row never vanishes, but no new unreadable value gets in.
  startsAt: readableInstantSchema,
  endsAt: readableInstantSchema.nullable().default(null),
  amount: yenSchema.nullable().default(null),
  location: z.string().nullable().default(null),
  notes: notesSchema.default(null),
  timeTentative: z.boolean().default(false),
  trip: tripSchema.default(null),
  booked: z.boolean().default(true),
  kind: webKindSchema.nullable().default(null),
  from: placeSchema.default(null),
  to: placeSchema.default(null),
  bookedBy: personSchema.default(null),
  people: z.number().int().min(1).max(99).nullable().default(null),
  ref: refSchema.default(null),
  fare: refSchema.default(null),
  opensAt: readableInstantSchema.nullable().default(null),
  policy: webPolicySchema.default("unknown"),
  policyFrom: webPolicyFromTextSchema.nullable().default(null),
  /** The person themself gave the policy: store its source as already checked. */
  policyChecked: z.boolean().default(false),
  confirmed: z.boolean().default(false),
});

/** Fields a client may change on edit (all optional). */
export const webPatchSchema = z.object({
  plan: z.string().nullable().optional(),
  service: z.string().min(1).optional(),
  startsAt: readableInstantSchema.optional(),
  endsAt: readableInstantSchema.nullable().optional(),
  amount: yenSchema.nullable().optional(),
  location: z.string().nullable().optional(),
  notes: notesSchema.optional(),
  timeTentative: z.boolean().optional(),
  trip: tripSchema.optional(),
  booked: z.boolean().optional(),
  kind: webKindSchema.nullable().optional(),
  from: placeSchema.optional(),
  to: placeSchema.optional(),
  bookedBy: personSchema.optional(),
  people: z.number().int().min(1).max(99).nullable().optional(),
  ref: refSchema.optional(),
  fare: refSchema.optional(),
  rank: z.number().int().min(1).max(99).nullable().optional(),
  opensAt: readableInstantSchema.nullable().optional(),
  policy: webPolicySchema.optional(),
  policyFrom: webPolicyFromTextSchema.optional(),
  policyChecked: z.literal(true).optional(),
});

/** Injected id + clock so handlers stay deterministic in tests. */
export interface WebIds {
  newId(): string;
  nowIso(): string;
}

const NS = "web";
const RESV = "resv";
const key = (token: string, id: string) => [NS, token, RESV, id];
const prefix = (token: string) => [NS, token, RESV];
const PLAN_CONFIRMED = "plan_confirmed";
const planConfirmedKey = (token: string, plan: string) => [
  NS,
  token,
  PLAN_CONFIRMED,
  plan,
];

/** An attempted web-ledger state transition is not legal. */
/**
 * A refused transition. `message` is the stable English form the web UI maps
 * to Japanese (web/index.html `transitionText`); `hint` is the next step in
 * Japanese for a caller with no such table — the MCP relays it to the model
 * (issue #6: 「先に ○○ をキャンセルしてから」 is what it could not work out alone).
 * `blockingId` names the confirmed reservation standing in the way.
 */
export class WebTransitionError extends Error {
  readonly hint: string;
  readonly blockingId: string | null;
  constructor(
    readonly command: "confirm" | "patch_plan",
    readonly from: WebStatus,
    message = `cannot ${command} reservation from ${from}`,
    extra: { hint?: string; blockingId?: string } = {},
  ) {
    super(message);
    this.name = "WebTransitionError";
    this.blockingId = extra.blockingId ?? null;
    this.hint = extra.hint ??
      (command === "patch_plan"
        ? "確定済みの予約は別のプランへ移せません。先に cancel_reservation で確定を外してください。"
        : from === "confirmed"
        ? "この予約はすでに確定しています。"
        : "確定できるのは候補（candidate）だけです。restore_reservation で候補に戻してから確定してください。");
  }
}

/**
 * What becomes of a reservation that was not the one chosen. One the family is
 * holding has to be cancelled at the place, so it waits as to_cancel; one that
 * was never booked needs no call and is simply cancelled (the screen calls it
 * 見送り).
 */
function lostStatus(r: { booked?: boolean }): "to_cancel" | "cancelled" {
  return r.booked === false ? "cancelled" : "to_cancel";
}

/** A reservation a settlement changed alongside the one that was acted on. */
export interface AffectedReservation {
  id: string;
  service: string;
  status: WebStatus;
}

export interface ConfirmOutcome {
  reservation: WebReservation;
  /** Siblings in the plan this confirmation turned to_cancel (issue #6). */
  affected: AffectedReservation[];
}

export interface CreateOutcome extends ConfirmOutcome {
  /**
   * The plan's already-confirmed reservation when a CANDIDATE was added to a
   * settled plan — allowed, but the caller should say so (issue #6).
   */
  planAlreadyConfirmed: WebReservation | null;
}

/** The confirmed reservation in `plan`, if any (other than `excludeId`). */
export async function findConfirmedInPlan(
  kv: Deno.Kv,
  token: string,
  plan: string,
  excludeId: string | null = null,
  nowMs: number | null = null,
): Promise<WebReservation | null> {
  for await (const e of kv.list<WebReservation>({ prefix: prefix(token) })) {
    const parsed = webReservationSchema.safeParse(e.value);
    if (!parsed.success) continue;
    const r = parsed.data;
    // 日が過ぎた確定（前の旅行の「羽田の駐車場」など）は、同じ名前でも今の組の決定ではない。
    if (nowMs !== null && isFinished(r, nowMs)) continue;
    if (r.plan === plan && r.status === "confirmed" && r.id !== excludeId) return r;
  }
  return null;
}

export async function listReservations(kv: Deno.Kv, token: string): Promise<WebReservation[]> {
  const out: WebReservation[] = [];
  for await (const e of kv.list<WebReservation>({ prefix: prefix(token) })) {
    const parsed = webReservationSchema.safeParse(e.value);
    if (parsed.success) out.push(parsed.data);
  }
  // 並べるのは瞬間で。文字列比較だと、同じ時刻を "…+09:00" と "…Z" で持つ2件の
  // 前後が入れ替わる（正規化前に書かれた記録が混ざり得る）。読めない開始は最後に。
  const at = (r: WebReservation) =>
    toInstantOrNull(r.startsAt)?.epochMilliseconds ?? Number.MAX_SAFE_INTEGER;
  out.sort((a, b) => at(a) - at(b) || a.startsAt.localeCompare(b.startsAt));
  return out;
}

/**
 * One record, read through the schema so every key added since launch is there
 * with its default (2026-11-13: shared rows were handed out raw, a record from
 * before proposals had no `suggestion` key, and the ledger list failed with a
 * 500 in production). A record the schema cannot read is returned as stored
 * rather than dropped — a reservation must never vanish because it is old.
 */
export async function getReservation(
  kv: Deno.Kv,
  token: string,
  id: string,
): Promise<WebReservation | null> {
  const e = await kv.get<WebReservation>(key(token, id));
  if (e.value === null) return null;
  const parsed = webReservationSchema.safeParse(e.value);
  return parsed.success ? parsed.data : e.value;
}

async function put(kv: Deno.Kv, token: string, r: WebReservation): Promise<void> {
  await kv.set(key(token, r.id), r);
}

/**
 * What the create functions take: the parsed create body, with the fields added
 * on 2026-11-12 optional. The intake routes that build this by hand (LINE, mail)
 * have nothing to put in them, and should not have to say so one by one.
 */
type ParsedCreate = z.infer<typeof webCreateSchema>;
export type WebCreateInput =
  & Omit<ParsedCreate, OptionalCreateField>
  & Partial<Pick<ParsedCreate, OptionalCreateField>>;
type OptionalCreateField =
  | "notes"
  | "timeTentative"
  | "trip"
  | "booked"
  | "kind"
  | "from"
  | "to"
  | "bookedBy"
  | "people"
  | "ref"
  | "fare"
  | "opensAt"
  | "policyFrom"
  | "policyChecked";

export async function createReservation(
  kv: Deno.Kv,
  token: string,
  input: WebCreateInput,
  ids: WebIds,
  actor: WebActor = null,
): Promise<WebReservation> {
  return (await createReservationWithEffects(kv, token, input, ids, actor)).reservation;
}

/** createReservation, plus what else the write changed or found (issue #6). */
export async function createReservationWithEffects(
  kv: Deno.Kv,
  token: string,
  input: WebCreateInput,
  ids: WebIds,
  actor: WebActor = null,
  checker: string | null = null,
): Promise<CreateOutcome> {
  const now = ids.nowIso();
  // 規定が「不明」のときだけ施設の既定規定に落ちる（オーナー 2026-07-27）。
  // 予約を作る経路は web API（フォームと MCP）・メール転送・LINE の3つあり、
  // この規則をそれぞれが自前で書いていた結果、LINE だけが引き忘れていて「同じ宿
  // でも web から入れると規定が入り、LINE から入れると不明」になっていた
  // （2026-07-28）。作る場所は1つなので、規則もここ1か所に置く。
  // 読み取れた規定は塗り替えない — その予約に固有の料率表のほうが強い。
  // A known fare comes first (its saved default, else the fare table): it is
  // what the booking was bought on, more specific than the place's default.
  const policy = input.policy === "unknown"
    ? (await farePolicy(kv, token, input.fare))?.policy ??
      (await getTemplate(kv, token, input.service))?.policy ?? "unknown"
    : input.policy;
  const r: WebReservation = {
    id: ids.newId(),
    plan: input.plan,
    service: input.service,
    // 保存する時刻は正規形にそろえる（./instant.ts）。オフセットの無い文字列や
    // "+09" のような書き方は、読む側によって意味が変わる（サーバは Temporal、
    // ブラウザは Date.parse）ので、同じ台帳を見て終わった予約の判定が食い違う。
    startsAt: normalizeRequiredInstant(input.startsAt),
    endsAt: normalizeInstant(input.endsAt),
    amount: input.amount,
    location: input.location,
    notes: input.notes ?? null,
    timeTentative: input.timeTentative ?? false,
    trip: input.trip ?? null,
    booked: input.booked ?? true,
    kind: input.kind ?? null,
    from: input.from ?? null,
    to: input.to ?? null,
    bookedBy: input.bookedBy ?? null,
    people: input.people ?? null,
    ref: input.ref ?? null,
    // A known fare is kept under its one name, however it was typed.
    fare: findFare(input.fare)?.label ?? input.fare ?? null,
    opensAt: normalizeInstant(input.opensAt ?? null),
    log: [],
    rank: null,
    suggestion: null,
    policy,
    // A source describes the policy that was sent; one filled in from a fare or a saved default
    // is not what it describes, so it carries no source.
    policyFrom: input.policy === "unknown" ? null : nextPolicyFrom(
      null,
      policy,
      { policyFrom: input.policyFrom ?? null, policyChecked: input.policyChecked ?? false },
      now,
      checker,
    ),
    // Confirm through confirmReservation below so create-with-confirmed uses
    // exactly the same transition validation and atomic plan settlement.
    status: "candidate",
    created_at: now,
    updated_at: now,
    updated_by: actor,
  };
  await put(kv, token, r);
  if (!input.confirmed) {
    return {
      reservation: r,
      affected: [],
      planAlreadyConfirmed: r.plan === null ? null : await findConfirmedInPlan(
        kv,
        token,
        r.plan,
        null,
        Temporal.Instant.from(now).epochMilliseconds,
      ),
    };
  }
  try {
    const outcome = (await confirmReservationWithEffects(kv, token, r.id, ids, actor))!;
    return { ...outcome, planAlreadyConfirmed: null };
  } catch (error) {
    // The generated id has not been returned to a caller yet, so failed
    // create-with-confirmed must not leave a surprise candidate behind.
    await kv.delete(key(token, r.id));
    throw error;
  }
}

/**
 * The source after a write: a source sent with a policy is set; the same policy keeps its source
 * (the edit screen resends it on every save); a different policy without a source drops it.
 */
export function nextPolicyFrom(
  cur: WebReservation | null,
  nextPolicy: WebPolicy,
  input: { policyFrom?: string | null | undefined; policyChecked?: boolean | undefined },
  now: string,
  checker: string | null,
): WebPolicyFrom | null {
  if (nextPolicy === "unknown") return null;
  const checked = input.policyChecked === true;
  // The same policy and source sent again (an AI re-checking) keeps the family's 「確かめた」.
  const resent = typeof input.policyFrom === "string" && cur !== null && cur.policyFrom !== null &&
    cur.policyFrom.text === input.policyFrom && samePolicy(cur.policy, nextPolicy);
  if (typeof input.policyFrom === "string" && !resent) {
    return {
      text: input.policyFrom,
      at: now,
      checkedAt: checked ? now : null,
      checkedBy: checked ? checker : null,
    };
  }
  if (cur === null || !samePolicy(cur.policy, nextPolicy) || cur.policyFrom === null) return null;
  if (checked && cur.policyFrom.checkedAt === null) {
    return { ...cur.policyFrom, checkedAt: now, checkedBy: checker };
  }
  return cur.policyFrom;
}

export async function patchReservation(
  kv: Deno.Kv,
  token: string,
  id: string,
  patch: z.infer<typeof webPatchSchema> & { onlyIfPolicyUnknown?: boolean },
  ids: WebIds,
  actor: WebActor = null,
  checker: string | null = null,
): Promise<WebReservation | null> {
  // Checked write: two family members saving different fields at once must not undo each other.
  for (let attempt = 0; attempt < 5; attempt++) {
    const e = await kv.get<WebReservation>(key(token, id));
    if (e.value === null) return null;
    const parsed = webReservationSchema.safeParse(e.value);
    const cur = parsed.success ? parsed.data : e.value;
    if (patch.onlyIfPolicyUnknown && cur.policy !== "unknown") return null;
    if (
      cur.status === "confirmed" &&
      patch.plan !== undefined &&
      patch.plan !== cur.plan
    ) {
      throw new WebTransitionError(
        "patch_plan",
        cur.status,
        "cannot move a confirmed reservation to another plan",
      );
    }
    // Explicit per-field merge: under exactOptionalPropertyTypes a blanket
    // `...patch` spread could assign `undefined` to required fields.
    const next: WebReservation = {
      ...cur,
      ...(patch.plan !== undefined ? { plan: patch.plan } : {}),
      ...(patch.service !== undefined ? { service: patch.service } : {}),
      ...(patch.startsAt !== undefined
        ? { startsAt: normalizeRequiredInstant(patch.startsAt) }
        : {}),
      ...(patch.endsAt !== undefined ? { endsAt: normalizeInstant(patch.endsAt) } : {}),
      ...(patch.amount !== undefined ? { amount: patch.amount } : {}),
      ...(patch.location !== undefined ? { location: patch.location } : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
      ...(patch.timeTentative !== undefined ? { timeTentative: patch.timeTentative } : {}),
      ...(patch.trip !== undefined ? { trip: patch.trip } : {}),
      ...(patch.booked !== undefined ? { booked: patch.booked } : {}),
      ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
      ...(patch.from !== undefined ? { from: patch.from } : {}),
      ...(patch.to !== undefined ? { to: patch.to } : {}),
      ...(patch.bookedBy !== undefined ? { bookedBy: patch.bookedBy } : {}),
      ...(patch.policy !== undefined ? { policy: patch.policy } : {}),
      ...(patch.rank !== undefined ? { rank: patch.rank } : {}),
      ...(patch.people !== undefined ? { people: patch.people } : {}),
      ...(patch.ref !== undefined ? { ref: patch.ref } : {}),
      ...(patch.fare !== undefined ? { fare: findFare(patch.fare)?.label ?? patch.fare } : {}),
      ...(patch.opensAt !== undefined ? { opensAt: normalizeInstant(patch.opensAt) } : {}),
      updated_at: ids.nowIso(),
      updated_by: actor,
    };
    next.policyFrom = nextPolicyFrom(
      cur,
      next.policy,
      { policyFrom: patch.policyFrom, policyChecked: patch.policyChecked },
      next.updated_at,
      checker,
    );
    if ((await kv.atomic().check(e).set(key(token, id), next).commit()).ok) return next;
  }
  return null;
}

export async function confirmReservation(
  kv: Deno.Kv,
  token: string,
  id: string,
  ids: WebIds,
  actor: WebActor = null,
): Promise<WebReservation | null> {
  return (await confirmReservationWithEffects(kv, token, id, ids, actor))?.reservation ?? null;
}

/**
 * confirmReservation, reporting the siblings it settled. With `replace`, a
 * sibling that is already confirmed is turned to_cancel in the same commit
 * instead of blocking — the one-step 「確定を差し替える」 (issue #6), which
 * otherwise took a cancel and a confirm with a window of no winner between.
 */
export async function confirmReservationWithEffects(
  kv: Deno.Kv,
  token: string,
  id: string,
  ids: WebIds,
  actor: WebActor = null,
  opts: { replace?: boolean } = {},
): Promise<ConfirmOutcome | null> {
  const replace = opts.replace === true;
  const blocked = (plan: string, winner: WebReservation) =>
    new WebTransitionError(
      "confirm",
      "candidate",
      `plan "${plan}" already has a confirmed reservation`,
      {
        blockingId: winner.id,
        hint: `このプランでは「${winner.service}」（${winner.id}）が確定済みです。差し替えるなら ` +
          "confirm_reservation を replace: true で呼ぶ（確定済みの方は要キャンセルになる）か、" +
          "先に cancel_reservation で外してから確定してください。",
      },
    );
  // Retry optimistic conflicts. A competing confirmation is observed on the
  // next read as either a non-candidate target or a claimed plan guard.
  for (let attempt = 0; attempt < 4; attempt++) {
    const targetEntry = await kv.get<WebReservation>(key(token, id));
    if (targetEntry.value === null) return null;
    const cur = webReservationSchema.parse(targetEntry.value);
    // `replace` also takes back a reservation the first choice turned to_cancel:
    // 「やっぱりこっち」 is one step, not a restore and then a confirm (2026-11-11).
    if (cur.status !== "candidate" && !(replace && cur.status === "to_cancel")) {
      throw new WebTransitionError(
        "confirm",
        cur.status,
        undefined,
        cur.status === "to_cancel"
          ? {
            hint:
              "この予約は要キャンセルになっています。こちらを確定に戻すなら confirm_reservation を " +
              "replace: true で呼んでください（いま確定済みの方が要キャンセルになります）。",
          }
          : {},
      );
    }

    const now = ids.nowIso();
    const nowMs = Temporal.Instant.from(now).epochMilliseconds;
    const next: WebReservation = {
      ...cur,
      status: "confirmed",
      suggestion: null,
      updated_at: now,
      updated_by: actor,
    };
    let tx = kv.atomic().check(targetEntry);
    // Siblings this commit turns to_cancel (reported as `affected`).
    const siblings: Deno.KvEntry<WebReservation>[] = [];

    if (cur.plan !== null) {
      const guard = await kv.get<string>(planConfirmedKey(token, cur.plan));
      if (guard.value !== null) {
        // Cancellation and plan edits intentionally remain separate existing
        // API operations, so an old guard can outlive its winner. Only a guard
        // that still points at a confirmed reservation in this plan blocks.
        const guarded = await kv.get<WebReservation>(key(token, guard.value));
        const parsedGuarded = webReservationSchema.safeParse(guarded.value);
        if (
          parsedGuarded.success &&
          parsedGuarded.data.plan === cur.plan &&
          parsedGuarded.data.status === "confirmed" &&
          // 前の旅行で同じ候補グループ名を使って確定した予約（もう日が過ぎた）は止めない。
          !isFinished(parsedGuarded.data, nowMs) &&
          !replace
        ) {
          throw blocked(cur.plan, parsedGuarded.data);
        }
      }

      // Version-check and update all candidate siblings in the same commit as
      // the winner. There can be neither two winners nor partial settlement.
      for await (const entry of kv.list<WebReservation>({ prefix: prefix(token) })) {
        const parsed = webReservationSchema.safeParse(entry.value);
        if (!parsed.success || parsed.data.id === id || parsed.data.plan !== cur.plan) continue;
        if (parsed.data.status === "confirmed") {
          // 日が過ぎた確定は前の旅行のもの。止めないし、入れ替えもしない（過去の事実は書き換えない）。
          if (isFinished(parsed.data, nowMs)) continue;
          if (!replace) throw blocked(cur.plan, parsed.data);
          // Replacing: the old winner steps down in the same commit.
          siblings.push(entry);
          continue;
        }
        // 日が過ぎた候補は巻き添えにしない。もう電話するところが無いのに
        // to_cancel を書くと、履歴が「要キャンセルのまま放置した」と、実際には
        // 起きていないことを言い出す（終わった予約の状態は過去についての事実）。
        if (parsed.data.status === "candidate" && !isFinished(parsed.data, nowMs)) {
          siblings.push(entry);
        }
      }

      tx = tx.check(guard);
      for (const sibling of siblings) {
        tx = tx.check(sibling).set(key(token, sibling.value.id), {
          ...sibling.value,
          status: lostStatus(sibling.value),
          prevStatus: sibling.value.status === "confirmed" ? "confirmed" : "candidate",
          suggestion: null,
          updated_at: now,
          updated_by: actor,
        });
      }
      tx = tx.set(planConfirmedKey(token, cur.plan), id);
    }

    const committed = await tx.set(key(token, id), next).commit();
    if (committed.ok) {
      return {
        reservation: next,
        affected: siblings.map((e) => ({
          id: e.value.id,
          service: e.value.service,
          status: lostStatus(e.value),
        })),
      };
    }
  }

  throw new WebTransitionError(
    "confirm",
    "candidate",
    "reservation changed while it was being confirmed",
    { hint: "同時に別の操作が入りました。台帳を読み込み直してから、もう一度確定してください。" },
  );
}

/** A removal that leaves one live candidate in `plan` makes it the choice (owner 2026-12-12); returns it, else null. */
export async function settleLastInPlan(
  kv: Deno.Kv,
  token: string,
  plan: string | null,
  ids: WebIds,
  actor: WebActor = null,
): Promise<WebReservation | null> {
  if (plan === null) return null;
  const nowMs = Temporal.Instant.from(ids.nowIso()).epochMilliseconds;
  const live = (await listReservations(kv, token)).filter((x) =>
    x.plan === plan && (x.status === "candidate" || x.status === "confirmed") &&
    !isFinished(x, nowMs)
  );
  if (live.length !== 1 || live[0]!.status !== "candidate") return null;
  const done = await confirmReservationWithEffects(kv, token, live[0]!.id, ids, actor).catch(
    () => null,
  );
  return done === null ? null : done.reservation;
}

/**
 * Brings a cancelled / to_cancel reservation back to candidate (owner
 * 2026-07-22: nothing vanishes on its own — cancelled items stay listed
 * until the user restores, reschedules, or explicitly hard-deletes them).
 * Other statuses are returned unchanged (no-op).
 */
export async function restoreReservation(
  kv: Deno.Kv,
  token: string,
  id: string,
  ids: WebIds,
  actor: WebActor = null,
  from?: "cancelled" | "to_cancel",
): Promise<WebReservation | null> {
  return await rewrite(kv, token, id, async (cur) => {
    // `from` is what the page showed; a family member may have recorded the cancellation since (stale page).
    if (cur.status !== "cancelled" && cur.status !== "to_cancel") return cur;
    if (from !== undefined && cur.status !== from) return cur;
    // Back to what it was; confirmed only while nothing else in its group took that place meanwhile.
    const nowMs = Temporal.Instant.from(ids.nowIso()).epochMilliseconds;
    const taken = cur.plan !== null &&
      (await listReservations(kv, token)).some((x) =>
        x.id !== id && x.plan === cur.plan && x.status === "confirmed" && !isFinished(x, nowMs)
      );
    const { prevStatus: _was, ...rest } = cur;
    return {
      ...rest,
      status: cur.prevStatus === "confirmed" && !taken ? "confirmed" : "candidate",
      suggestion: null,
      updated_at: ids.nowIso(),
      updated_by: actor,
    };
  });
}

export async function cancelReservation(
  kv: Deno.Kv,
  token: string,
  id: string,
  ids: WebIds,
  actor: WebActor = null,
): Promise<WebReservation | null> {
  return await rewrite(kv, token, id, (cur) => ({
    ...cur,
    status: "cancelled",
    ...(cur.status === "candidate" || cur.status === "confirmed" ? { prevStatus: cur.status } : {}),
    suggestion: null,
    updated_at: ids.nowIso(),
    updated_by: actor,
  }));
}

/** What a family member asked, the ask first and then who (owner 2026-12-13: 「キャンセルでどう？ by 母」). */
export const askedBy = (action: "cancel" | "confirm", byName: string) =>
  `${action === "cancel" ? "キャンセルでどう？" : "これにしよう"} by ${byName}`;

const OLD_PROPOSAL_NOTE = /^(.+)さんの(キャンセル|確定)の提案$/;
const NAME_FIRST_NOTE = /^(.+)さん「(キャンセルでどう？|これにしよう)」(・.*)?$/s;
/** Once per wording change: log notes in an older wording read as the family says it now. Returns how many reservations changed. */
export async function rewordOldProposalNotes(kv: Deno.Kv): Promise<number> {
  const reword = (note: string | null) => {
    if (note === null) return note;
    const old = OLD_PROPOSAL_NOTE.exec(note);
    if (old !== null) return askedBy(old[2] === "キャンセル" ? "cancel" : "confirm", old[1]!);
    const named = NAME_FIRST_NOTE.exec(note);
    if (named !== null) {
      return askedBy(named[2] === "キャンセルでどう？" ? "cancel" : "confirm", named[1]!) +
        (named[3] ?? "");
    }
    return note;
  };
  let n = 0;
  for await (const e of kv.list<WebReservation>({ prefix: [NS] })) {
    if (e.key[2] !== RESV || !(e.value?.log ?? []).some((x) => reword(x.note) !== x.note)) continue;
    const done = await rewrite(kv, String(e.key[1]), String(e.key[3]), (cur) => ({
      ...cur,
      log: (cur.log ?? []).map((x) => ({ ...x, note: reword(x.note) })),
    }));
    if (done !== null) n++;
  }
  return n;
}

/** Checked read-modify-write: a plain read-then-put brought back a reservation deleted in between. */
async function rewrite(
  kv: Deno.Kv,
  token: string,
  id: string,
  change: (cur: WebReservation) => WebReservation | Promise<WebReservation>,
): Promise<WebReservation | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const e = await kv.get<WebReservation>(key(token, id));
    if (e.value === null) return null;
    const parsed = webReservationSchema.safeParse(e.value);
    const cur = parsed.success ? parsed.data : e.value;
    const next = await change(cur);
    if (next === cur) return cur;
    if ((await kv.atomic().check(e).set(key(token, id), next).commit()).ok) return next;
  }
  return null;
}

/**
 * Steps the caller's own reservations down after another was chosen over them
 * (the 「比べて決める」 of two inns on the same night, which need not share a
 * plan). Same rule as a plan's losing candidates: one that is held waits as
 * to_cancel for the call to the place, an idea that was never booked is simply
 * out. Rows already out, already over, or not in this ledger are left alone.
 */
export async function markLost(
  kv: Deno.Kv,
  token: string,
  loserIds: string[],
  ids: WebIds,
  actor: WebActor = null,
): Promise<AffectedReservation[]> {
  const now = ids.nowIso();
  const nowMs = Temporal.Instant.from(now).epochMilliseconds;
  const affected: AffectedReservation[] = [];
  for (const id of loserIds) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const entry = await kv.get<WebReservation>(key(token, id));
      const parsed = webReservationSchema.safeParse(entry.value);
      if (!parsed.success) break;
      const cur = parsed.data;
      if (cur.status !== "candidate" && cur.status !== "confirmed") break;
      if (isFinished(cur, nowMs)) break;
      const status = lostStatus(cur);
      const done = await kv.atomic().check(entry)
        .set(key(token, id), {
          ...cur,
          status,
          prevStatus: cur.status,
          suggestion: null,
          updated_at: now,
          updated_by: actor,
        })
        .commit();
      if (done.ok) {
        affected.push({ id, service: cur.service, status });
        break;
      }
    }
  }
  return affected;
}

/**
 * Sets or clears the member's proposal on a reservation in `ledger` (the
 * owner's). Nothing else changes — not the status, not who wrote it last:
 * a proposal is a note to the owner, not an edit.
 */
/** Adds one entry to a reservation's log (oldest dropped past 30). Null when it is gone. */
export async function appendLog(
  kv: Deno.Kv,
  token: string,
  id: string,
  entry: Omit<WebLogEntry, "note"> & { note?: string | null },
): Promise<WebReservation | null> {
  // Checked write: a plain read-then-put here wrote back a stale record over a change made in between.
  for (let attempt = 0; attempt < 5; attempt++) {
    const e = await kv.get<WebReservation>(key(token, id));
    const parsed = webReservationSchema.safeParse(e.value);
    if (!parsed.success) return null;
    const cur = parsed.data;
    const next: WebReservation = {
      ...cur,
      log: [...(cur.log ?? []), { ...entry, note: entry.note ?? null }].slice(-LOG_MAX),
    };
    if ((await kv.atomic().check(e).set(key(token, id), next).commit()).ok) return next;
  }
  return null;
}

export async function setSuggestion(
  kv: Deno.Kv,
  ledger: string,
  id: string,
  suggestion: WebSuggestion | null,
  expectAt?: string | null,
): Promise<WebReservation | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const entry = await kv.get<WebReservation>(key(ledger, id));
    const parsed = webReservationSchema.safeParse(entry.value);
    if (!parsed.success) return null;
    // Only over the proposal the caller read: one answered or replaced meanwhile is left as it is.
    if (expectAt !== undefined && (parsed.data.suggestion?.at ?? null) !== expectAt) return null;
    const next: WebReservation = { ...parsed.data, suggestion };
    const done = await kv.atomic().check(entry).set(key(ledger, id), next).commit();
    if (done.ok) return next;
  }
  return null;
}

export interface MergeOutcome {
  reservation: WebReservation;
  /** Fields the kept reservation took from the removed one. */
  filled: string[];
  removedId: string;
}

/**
 * Folds `source` into `target`: two entries of the same booking, made
 * separately (owner 2026-11-12: 「お互いに別々で作った時統合する機能」 — the
 * mother had already added the inn on her own). The target keeps every value
 * it has; what it lacks is taken from the source; then the source is deleted.
 * The two may live in different ledgers — the caller decides which is which
 * and has already checked that it may write the target and owns the source.
 *
 * What "lacks" means, field by field: a null is filled; an unknown policy takes
 * the known one; notes are joined (a note is never dropped); the booking exists
 * if either said so; and a start whose time was not known yet takes the other's
 * real time. The target's name, plan and status are its own — merging does not
 * confirm or cancel anything.
 */
export async function mergeReservations(
  kv: Deno.Kv,
  target: { ledger: string; id: string },
  source: { ledger: string; id: string },
  ids: WebIds,
  actor: WebActor = null,
): Promise<MergeOutcome | null> {
  const tEntry = await kv.get<WebReservation>(key(target.ledger, target.id));
  const sEntry = await kv.get<WebReservation>(key(source.ledger, source.id));
  const t = webReservationSchema.safeParse(tEntry.value);
  const s = webReservationSchema.safeParse(sEntry.value);
  if (!t.success || !s.success) return null;
  const a = t.data, b = s.data;
  const filled: string[] = [];
  const take = <K extends keyof WebReservation>(k: K): WebReservation[K] => {
    if (a[k] === null && b[k] !== null) {
      filled.push(k);
      return b[k];
    }
    return a[k];
  };
  const next: WebReservation = {
    ...a,
    endsAt: take("endsAt"),
    amount: take("amount"),
    location: take("location"),
    trip: take("trip"),
    kind: take("kind"),
    from: take("from"),
    to: take("to"),
    bookedBy: take("bookedBy"),
    people: take("people"),
    ref: take("ref"),
    fare: take("fare"),
    opensAt: take("opensAt"),
    updated_at: ids.nowIso(),
    updated_by: actor,
  };
  if (a.policy === "unknown" && b.policy !== "unknown") {
    next.policy = b.policy;
    next.policyFrom = b.policyFrom; // the source follows the policy it describes
    filled.push("policy");
  }
  if (b.notes !== null && !(a.notes ?? "").includes(b.notes)) {
    next.notes = (a.notes === null ? b.notes : `${a.notes}\n${b.notes}`).slice(0, 2000);
    filled.push("notes");
  }
  if (!a.booked && b.booked) {
    next.booked = true;
    filled.push("booked");
  }
  if (a.timeTentative && !b.timeTentative) {
    next.startsAt = b.startsAt;
    next.timeTentative = false;
    filled.push("startsAt");
  }
  const done = await kv.atomic().check(tEntry).check(sEntry)
    .set(key(target.ledger, target.id), next)
    .delete(key(source.ledger, source.id))
    .commit();
  if (!done.ok) return null;
  return { reservation: next, filled, removedId: b.id };
}

/** Physical delete (the web store is not the append-only event log). */
export async function deleteReservation(
  kv: Deno.Kv,
  token: string,
  id: string,
): Promise<boolean> {
  const cur = await getReservation(kv, token, id);
  if (cur === null) return false;
  await kv.delete(key(token, id));
  return true;
}
