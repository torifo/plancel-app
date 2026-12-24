/**
 * Web HTTP API (`/api/*`) — per-user reservation CRUD backed by the shared
 * Deno KV, namespaced by the browser token (see store.ts).
 *
 * Identity (owner 2026-07-21, login era): the entrypoint resolves the
 * session/dev/admin identity to a ledger id and passes it via
 * `opts.ledger`. The `x-plancel-token` header remains as a fallback so
 * handler-level tests and header-based tooling keep working; with
 * neither → 400. `opts.onMutate(id)` fires after any successful write so
 * the caller can kick the Google Calendar sync (best-effort, never blocks
 * the response).
 *
 * Routes (all under /api):
 *   GET    /api/reservations              list
 *   POST   /api/reservations              create   {plan,service,startsAt,amount,policy,confirmed}
 *   PATCH  /api/reservations/:id          edit     {plan?,service?,startsAt?,amount?,policy?}
 *   DELETE /api/reservations/:id          delete
 *   POST   /api/reservations/:id/confirm  confirm  (siblings in plan -> to_cancel)
 *   POST   /api/reservations/:id/cancel   report cancelled
 *   POST   /api/reservations/:id/restore  restore  (cancelled|to_cancel -> candidate)
 *
 * Sharing (invite) routes — reservations stay in the owner's ledger, shares
 * are references (see sharing.ts). Available only when the acting ledger IS
 * the logged-in user's own ledger (opts.user); header-token / demo callers
 * get no sharing surface:
 *   GET    /api/reservations/:id/members             list (owner OR member)
 *   POST   /api/reservations/:id/members {q,role?}   invite (owner only)
 *   PATCH  /api/reservations/:id/members/:userId {role}  re-grade (owner only)
 *   DELETE /api/reservations/:id/members/me          leave (member)
 *   DELETE /api/reservations/:id/members/:userId     remove (owner only)
 * Plus the exact-match lookup used by the invite box:
 *   GET    /api/users/lookup?q=<email|uid>         (a signed-in browser; not an API token)
 *
 * Policy templates (施設の既定規定, see policy-template.ts) — private to
 * the acting ledger, no calendar side effects, so no `mutated()` hook:
 *   PUT    /api/trips/<name>                  {people} how many go (null clears)
 *   GET|POST /api/trips/<name>/members {q,role?}  the trip share (trip-share.ts)
 *   POST   /api/trips/<name>/members/me       an invitee agrees to show their own too
 *   PATCH|DELETE /api/trips/<name>/members/(me|:userId)
 *   GET    /api/fare-presets                          fares with known rules
 *   GET    /api/policy-templates                       list
 *   PUT    /api/policy-templates/<facility>   {policy} save/overwrite
 *   DELETE /api/policy-templates/<facility>            delete (204, idempotent)
 *   GET    /api/policy-templates/lookup?service=<name> pre-fill lookup
 */
import { z } from "zod";
import { toInstantOrNull } from "./instant.ts";
import {
  deleteTemplate,
  facilitySchema,
  getTemplate,
  listTemplates,
  policyTemplateBodySchema,
  saveTemplate,
} from "./policy-template.ts";
import {
  type AffectedReservation,
  appendLog,
  askedBy,
  cancelReservation,
  confirmReservationWithEffects,
  createReservationWithEffects,
  deleteReservation,
  findConfirmedInPlan,
  getReservation,
  listReservations,
  markLost,
  mergeReservations,
  patchReservation,
  restoreReservation,
  setSuggestion,
  settleLastInPlan,
  webCreateSchema,
  type WebIds,
  type WebLogWhat,
  webPatchSchema,
  type WebReservation,
  webStatusSchema,
  WebTransitionError,
} from "./store.ts";
import { getUser, type WebUser } from "./users.ts";
import { listTrips } from "./trips.ts";
import {
  clearTodoOff,
  listTodoOff,
  setTodoOff,
  todoKeySchema,
  todoOffInputSchema,
} from "./todo-off.ts";
import {
  acceptTrip,
  findTripShare,
  hasTrip,
  inviteToTrip,
  listTripShareViews,
  removeFromTrip,
  setSharedTripPeople,
  setTripRole,
  shareIfInTrip,
  tripShareView,
} from "./trip-share.ts";
import { FARE_PRESETS, farePolicy, findFare } from "./fares.ts";
import { describePolicy, samePolicy } from "./policy.ts";
import {
  addMember,
  cleanupReservationShares,
  displayLabel,
  findShare,
  isMember,
  listGone,
  listMembers,
  listSharedReservations,
  lookupUser,
  type MemberRole,
  memberRoleSchema,
  recordGone,
  removeMember,
  setMemberRole,
} from "./sharing.ts";
import { queueNotice } from "./notify.ts";
import { isFinished } from "./lifecycle.ts";
import { findOverlaps } from "./overlap.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

/**
 * What the roster tells one member about another. `label` is the ready-to-show
 * name; the e-mail address is never part of a member-facing response.
 */
const memberView = (u: WebUser, role: MemberRole) => ({
  userId: u.id,
  displayName: u.displayName,
  uid: u.uid,
  label: displayLabel(u),
  role,
});

/** True if this request targets a route `handleWebApi` serves. */
export function isApiPath(pathname: string): boolean {
  return pathname === "/api/reservations" || pathname.startsWith("/api/reservations/") ||
    pathname === "/api/policy-templates" || pathname.startsWith("/api/policy-templates/") ||
    pathname.startsWith("/api/trips/") || pathname === "/api/fare-presets" ||
    pathname.startsWith("/api/todo-off/");
}

/**
 * A start already behind us is registered as asked — a late entry of a
 * reservation that happened is legitimate — but flagged, so a model can check
 * with the user that the date was not simply mistyped (issue #5).
 */
function pastStartWarning(
  r: WebReservation,
  ids: WebIds,
  raw: unknown,
): { warning?: "past_start"; hint?: string } {
  const start = toInstantOrNull(r.startsAt);
  if (start === null) return {};
  const now = Temporal.Instant.from(ids.nowIso());
  if (Temporal.Instant.compare(start, now) >= 0) return {};
  if (
    isBareDate(raw, "startsAt") && start.toZonedDateTimeISO("Asia/Tokyo").toPlainDate()
      .equals(now.toZonedDateTimeISO("Asia/Tokyo").toPlainDate())
  ) return {};
  return {
    warning: "past_start",
    hint:
      "開始日時が過去です。日付の入力違いでないかユーザーに確認してください（登録はされています）。",
  };
}

/**
 * True when `body[field]` is a date with no time (「2026-12-19」). Such a start is
 * stored at midnight because a start must be an instant, and a model then read
 * it as a 0:00 departure and listed it before the morning flight (dry run,
 * 2026-11-12). The record is flagged instead, so every reader can tell.
 */
function isBareDate(body: unknown, field: string): boolean {
  const v = (body as Record<string, unknown> | null)?.[field];
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.trim());
}

const confirmOptsSchema = z.object({ replace: z.boolean().default(false) });
const mergeSchema = z.object({ from: z.string().min(1) });
const chooseSchema = z.object({ over: z.array(z.string().min(1)).min(1).max(10) });
const reasonText = z.string().trim().max(200).transform((v) => (v === "" ? null : v));
const suggestSchema = z.object({
  action: z.enum(["cancel", "confirm"]),
  note: reasonText.nullable().default(null),
});
/** Why it is no longer needed / why it was deleted — optional, kept in the log. */
const reasonSchema = z.object({ reason: reasonText.nullable().default(null) }).catch({
  reason: null,
});
// `from` is the status the page showed; another device may have changed it since (stale page).
const dropSchema = z.object({
  reason: reasonText.nullable().default(null),
  from: webStatusSchema.optional(),
}).catch({ reason: null });
const changedMeanwhile = () =>
  json({
    error: "changed",
    message: "ほかの人が先にこの予約を変えていました。読み込み直したので、もう一度確かめてください",
  }, 409);
const tripPeopleSchema = z.object({ people: z.number().int().min(1).max(99).nullable() });

/** 409 for a refused transition: the stable message, plus the next step. */
function transitionRefused(error: WebTransitionError): Response {
  return json({
    error: "invalid_transition",
    message: error.message,
    hint: error.hint,
    ...(error.blockingId !== null ? { blockingId: error.blockingId } : {}),
  }, 409);
}

/** A candidate landed in a plan that already has its winner (issue #6). */
function planAlreadyConfirmedWarning(
  winner: WebReservation | null,
): { warning?: "plan_already_confirmed"; hint?: string } {
  if (winner === null) return {};
  return {
    warning: "plan_already_confirmed",
    hint: `このプランでは「${winner.service}」（${winner.id}）がすでに確定しています。` +
      "この候補に差し替えるなら confirm_reservation を replace: true で呼んでください。",
  };
}

/** True if this request targets the exact-match user lookup (invite box). */
export function isUsersLookupPath(pathname: string): boolean {
  return pathname === "/api/users/lookup";
}

export interface WebApiOptions {
  /** Ledger resolved by the entrypoint (session/dev/admin); overrides the header. */
  ledger?: string;
  /**
   * The logged-in user, when there is one. Sharing (invite) routes are
   * enabled only when this is set AND the acting ledger is the user's OWN
   * ledger (not the ::demo namespace).
   */
  user?: WebUser | null;
  /**
   * Called with the reservation id after each successful mutation.
   * `ledgerOwner` is set when the write landed in ANOTHER user's ledger (an
   * editor member's edit), so the caller syncs the OWNER's calendar.
   */
  onMutate?: (resvId: string, ledgerOwner?: WebUser) => void;
}

/** Where an editor member's write goes: the OWNER's ledger, never a copy. */
interface MemberGrant {
  ledger: string;
  ownerUser: WebUser;
}

/**
 * THE permission gate for a reservation request the acting ledger could not
 * serve itself (i.e. the record is not in it). It is the only place that reads
 * a membership role, so the capability split lives here and nowhere else.
 *
 * Capability split (owner 2026-07-28「招待する時に編集を許可すれば細かい修正を
 * 参加者もできるように」): an "editor" may PATCH the reservation's own fields.
 * confirm / cancel / restore / delete / invite / re-grade stay owner-only —
 * confirming settles a whole plan (siblings → to_cancel) and deletion is
 * irreversible, neither of which is the 細かい修正 the owner delegated.
 *
 * 403 distinguishes "you are on this share but not allowed" from the 404 that
 * a non-member gets (which must not confirm the reservation exists).
 */
async function memberGate(
  kv: Deno.Kv,
  actor: WebUser | null,
  resvId: string,
  need: "edit" | "policy" | "member",
): Promise<MemberGrant | Response>;
async function memberGate(
  kv: Deno.Kv,
  actor: WebUser | null,
  resvId: string,
  need: "owner",
): Promise<Response>;
async function memberGate(
  kv: Deno.Kv,
  actor: WebUser | null,
  resvId: string,
  need: "edit" | "policy" | "member" | "owner",
): Promise<MemberGrant | Response> {
  const share = actor === null ? null : await findShare(kv, actor.id, resvId);
  if (share === null) return json({ error: "not found" }, 404);
  // A viewer may still fix the cancellation policy; the log names who did (owner 2026-12-07).
  if (need === "owner" || (need === "edit" && share.role !== "editor")) {
    return json({ error: "forbidden", reason: "role", role: share.role }, 403);
  }
  const ownerUser = await getUser(kv, share.ownerUserId);
  // Dangling share (the owner 退会'd): there is no ledger left to write to.
  if (ownerUser === null) return json({ error: "not found" }, 404);
  return { ledger: ownerUser.ledgerId, ownerUser };
}

/**
 * Exact-match user lookup for the invite box (login required). Never leaks
 * email — a hit returns only { userId, displayName, uid }.
 */
export async function handleUserLookup(
  kv: Deno.Kv,
  req: Request,
  user: WebUser | null,
): Promise<Response> {
  if (user === null) return json({ error: "login required" }, 401);
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const q = new URL(req.url).searchParams.get("q") ?? "";
  const found = await lookupUser(kv, q);
  if (found === null) return json({ found: false });
  return json({ found: true, userId: found.id, displayName: found.displayName, uid: found.uid });
}

// Role is optional on invite and defaults to read-only: an owner who does not
// say 「編集を許可」 must never hand out write access by omission.
const inviteSchema = z.object({ q: z.string().min(1), role: memberRoleSchema.default("viewer") });
const roleSchema = z.object({ role: memberRoleSchema });

/**
 * Handles one `/api/*` request. `kv` is the shared Deno KV; `ids` supplies id
 * + timestamp (injected for deterministic tests). Never throws on bad input —
 * returns 4xx JSON instead.
 */
/** A source sent without a policy would describe nothing (design 2026-12-02). */
function sourceWithoutPolicy(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object") return false;
  const o = raw as Record<string, unknown>;
  return o.policy === undefined && o.policyFrom !== undefined && o.policyFrom !== null;
}
function sourceWithoutPolicyRefused(): Response {
  return json({
    error: "invalid",
    issues: [{ path: ["policyFrom"], message: "policyFrom は policy と一緒に送る" }],
  }, 400);
}
/** The fields a viewer member may write: only the cancellation policy. */
const POLICY_KEYS = new Set(["policy", "policyFrom", "policyChecked"]);
/** The log line for a policy change: what it now says, and where it was checked. */
function policyNote(r: WebReservation): string {
  const what = r.policy === "unknown" ? "不明に戻した" : describePolicy(r.policy);
  return r.policyFrom === null ? what : `${what} / 出典：${r.policyFrom.text}`;
}

export async function handleWebApi(
  kv: Deno.Kv,
  req: Request,
  ids: WebIds,
  opts: WebApiOptions = {},
): Promise<Response> {
  const token = opts.ledger ?? req.headers.get("x-plancel-token")?.trim();
  if (!token) return json({ error: "missing x-plancel-token" }, 400);
  const mutated = (id: string, ledgerOwner?: WebUser) => opts.onMutate?.(id, ledgerOwner);

  const user = opts.user ?? null;
  // Sharing is available only when the acting ledger IS this user's OWN
  // ledger. Demo (`ledgerId::demo`) and header/admin callers get `owner === null`.
  const owner = user !== null && token === user.ledgerId ? user : null;
  // Attribution for `updated_by`; null for header-token / admin tooling.
  const actor = user?.id ?? null;
  // Who confirmed a policy's source, in the words the log uses.
  const checker = user === null ? null : displayLabel(user);
  // Who did what, kept on the reservation so everyone it is shared with sees it.
  const logIt = (ledger: string, resvId: string, what: WebLogWhat, note: string | null = null) =>
    appendLog(kv, ledger, resvId, {
      at: ids.nowIso(),
      by: actor,
      byName: user === null ? "不明" : displayLabel(user),
      what,
      note,
    });

  // Removals that leave one live entry in a candidate group make that one the choice (owner 2026-12-12).
  const settleLast = async (ledger: string, plan: string | null, ownerUser?: WebUser) => {
    const done = await settleLastInPlan(kv, ledger, plan, ids, actor);
    if (done === null) return;
    await logIt(ledger, done.id, "confirmed", "残りが1つになったので決定");
    mutated(done.id, ownerUser);
  };
  const othersOn = async (ownerUser: WebUser, resvId: string) =>
    [
      ...new Set([
        ownerUser.id,
        ...(await listMembers(kv, ownerUser.id, resvId)).map((m) => m.userId),
      ]),
    ]
      .filter((u) => u !== user?.id);
  const tell = async (to: string[], r: WebReservation, did: string, reason: string | null) => {
    const by = user === null ? "不明" : displayLabel(user);
    const z = toInstantOrNull(r.startsAt)?.toZonedDateTimeISO("Asia/Tokyo");
    const day = z ? `（${z.month}/${z.day}）` : ""; // the family's day, not the UTC one
    const text = `${by} さんが「${r.service}」${day}${did}${reason ? `（${reason}）` : ""}`;
    for (const u of to) await queueNotice(kv, u, ids.newId(), text);
  };
  // An idea nobody booked leaves the family's ledger at once; the others are told who removed it and why.
  const removeIdea = async (
    ledger: string,
    ownerUser: WebUser,
    r: WebReservation,
    reason: string | null,
  ) => {
    const others = await othersOn(ownerUser, r.id);
    if (!(await deleteReservation(kv, ledger, r.id))) return false;
    await recordGone(kv, others, {
      resvId: r.id,
      service: r.service,
      startsAt: r.startsAt,
      trip: r.trip,
      at: ids.nowIso(),
      byName: user === null ? "不明" : displayLabel(user),
      reason,
    });
    await cleanupReservationShares(kv, ownerUser.id, r.id);
    await tell(others, r, "を候補から消しました", reason);
    mutated(r.id, ownerUser);
    await settleLast(ledger, r.plan, ownerUser);
    return true;
  };
  // Only an idea nobody booked or decided on goes at once; a decided one is asked about, and kept when it has no rival (owner 2026-12-12).
  const isIdea = (r: WebReservation) => r.booked === false && r.status === "candidate";
  const decidedUnbooked = (r: WebReservation) => r.booked === false && r.status === "confirmed";
  // A rival is another live one in its candidate group, or one that overlaps it (same night, same ride, same parking days).
  const hasRival = async (ownerLedger: string, r: WebReservation) => {
    const nowMs = Temporal.Instant.from(ids.nowIso()).epochMilliseconds;
    const live = [
      ...(await listReservations(kv, ownerLedger)),
      ...(user !== null && user.ledgerId !== ownerLedger
        ? await listReservations(kv, user.ledgerId)
        : []),
    ].filter((x) =>
      (x.status === "candidate" || x.status === "confirmed") && !isFinished(x, nowMs)
    );
    if (r.plan !== null && live.some((x) => x.id !== r.id && x.plan === r.plan)) return true;
    // Same name in the same group is split bookings of one ride or inn, used together: not a rival.
    return findOverlaps(live).some((g) =>
      g.ids.includes(r.id) && live.some((x) => g.ids.includes(x.id) && x.service !== r.service)
    );
  };
  const keptDecided = (r: WebReservation, ownerUser: WebUser) =>
    json({
      error: "decided",
      message: `「${r.service}」は${
        displayLabel(ownerUser)
      }さんが決めた予約で、ほかに候補が無いのでそのまま残します。変えたいときは${
        displayLabel(ownerUser)
      }さんに伝えてください`,
    }, 409);

  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean); // ["api","reservations",id?,action?,sub?]

  // Policy templates are keyed by the ACTING ledger, so ownership needs no
  // extra check: a shared-reservation member calls with their own token and
  // reaches their own templates, never the owner's.
  // Fares: GET /api/fare-presets — the fares whose rules are known, with the
  // policy each gives in this ledger (the family's saved default wins).
  if (parts[1] === "fare-presets") {
    if (parts.length !== 2 || req.method !== "GET") {
      return json({ error: "method not allowed" }, 405);
    }
    const fares = [];
    for (const p of FARE_PRESETS) {
      const fp = await farePolicy(kv, token, p.label);
      fares.push({
        label: p.label,
        carrier: p.carrier,
        policy: fp?.policy ?? p.policy,
        saved: fp?.source === "saved",
        note: p.note,
        source: p.source,
        checked: p.checked,
      });
    }
    return json({ fares });
  }

  // Trips: PUT /api/trips/:name {people} — how many people go (null clears).
  // Listed with the reservations (GET /api/reservations → `trips`).
  // /api/trips/:name/members[/(me|:userId)] — the trip share (trip-share.ts).
  if (parts[1] === "trips") {
    if (parts.length < 3 || parts.length > 5) return json({ error: "not found" }, 404);
    let name: string;
    try {
      name = decodeURIComponent(parts[2]!).trim();
    } catch {
      return json({ error: "invalid", message: "旅行名が読めません" }, 400);
    }
    if (name === "" || name.length > 60) {
      return json({ error: "invalid", message: "旅行名は1〜60文字" }, 400);
    }
    if (parts.length === 3) {
      if (req.method !== "PUT") return json({ error: "method not allowed" }, 405);
      const parsed = tripPeopleSchema.safeParse(await readJson(req));
      if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
      const trip = await setSharedTripPeople(
        kv,
        owner,
        token,
        name,
        parsed.data.people,
        ids.nowIso(),
      );
      return json({ trip: trip ?? { name, people: null } });
    }
    if (parts[3] !== "members") return json({ error: "not found" }, 404);
    // Sharing needs a logged-in user acting on their own ledger, as for reservations.
    if (owner === null) return json({ error: "forbidden" }, 403);
    return await handleTripMembers(kv, req, ids, owner, name, parts[4]);
  }

  // 今日やることから外す（人ごと）: PUT /api/todo-off/:key {label, until, note} / DELETE
  if (parts[1] === "todo-off") {
    if (owner === null) return json({ error: "forbidden" }, 403);
    let key: string;
    try {
      key = decodeURIComponent(parts[2] ?? "");
    } catch {
      return json({ error: "invalid" }, 400);
    }
    if (parts.length !== 3 || !todoKeySchema.safeParse(key).success) {
      return json({ error: "not found" }, 404);
    }
    if (req.method === "PUT") {
      const parsed = todoOffInputSchema.safeParse(await readJson(req));
      if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
      return json({ todoOff: await setTodoOff(kv, owner.id, key, parsed.data, ids.nowIso()) });
    }
    if (req.method === "DELETE") {
      await clearTodoOff(kv, owner.id, key);
      return json({ ok: true });
    }
    return json({ error: "method not allowed" }, 405);
  }

  if (parts[1] === "policy-templates") {
    // A facility has no sub-resources, so a deeper path is not a route.
    if (parts.length > 3) return json({ error: "not found" }, 404);
    return await handlePolicyTemplates(kv, req, ids, token, parts[2], url);
  }

  const id = parts[2];
  const action = parts[3];
  const sub = parts[4];

  // Collection: /api/reservations
  if (id === undefined) {
    if (req.method === "GET") {
      const own = await listReservations(kv, token);
      // Merge reservations shared WITH this user (own ledger only). Own
      // reservations carry no `shared` field; shared ones carry the owner name.
      // A proposal goes out without the proposer's user id: the screen only
      // needs the name and whether it is the viewer's own (to offer 取り下げる).
      const viewerId = user?.id ?? null;
      // `== null`: a shared row is read raw from the owner's ledger (sharing.ts),
      // and one written before 2026-11-13 has no `suggestion` key at all. `=== null`
      // let it through and the whole list failed with a 500 in production.
      const withSuggestion = <T extends WebReservation>(r: T) => ({
        ...r,
        suggestion: r.suggestion == null ? null : {
          action: r.suggestion.action,
          byName: r.suggestion.byName,
          at: r.suggestion.at,
          notifiedAt: r.suggestion.notifiedAt,
          note: r.suggestion.note ?? null,
          mine: r.suggestion.byUserId === viewerId,
        },
      });
      if (owner !== null) {
        const shared = (await listSharedReservations(kv, owner.id)).map((s) => ({
          ...withSuggestion(s.reservation),
          shared: { ownerDisplayName: s.ownerDisplayName, role: s.role },
        }));
        return json({
          reservations: [...own.map(withSuggestion), ...shared],
          trips: await listTrips(kv, token),
          tripShares: await listTripShareViews(kv, owner.id),
          gone: await listGone(kv, owner.id, ids.nowIso()),
          todoOff: await listTodoOff(kv, owner.id, ids.nowIso()),
        });
      }
      return json({ reservations: own.map(withSuggestion), trips: await listTrips(kv, token) });
    }
    if (req.method === "POST") {
      const raw = await readJson(req);
      if (sourceWithoutPolicy(raw)) return sourceWithoutPolicyRefused();
      const parsed = webCreateSchema.safeParse(raw);
      if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
      // A start given as a bare date is a day whose time is not known yet.
      if (isBareDate(raw, "startsAt")) parsed.data.timeTentative = true;
      let outcome;
      try {
        outcome = await createReservationWithEffects(kv, token, parsed.data, ids, actor, checker);
      } catch (error) {
        if (error instanceof WebTransitionError) return transitionRefused(error);
        throw error;
      }
      const r = outcome.reservation;
      await logIt(token, r.id, "created");
      if (r.policyFrom !== null) await logIt(token, r.id, "policy_set", policyNote(r));
      mutated(r.id);
      if (owner !== null) await shareIfInTrip(kv, owner, r.trip, ids);
      // Where the policy came from, and a nudge when nobody knows it. The MCP
      // relays this JSON to the model verbatim, so the hint is the cue for it
      // to ask the user instead of leaving the deadline unwatched (issue #4).
      const fare = parsed.data.policy === "unknown" ? findFare(parsed.data.fare) : null;
      const policySource = parsed.data.policy !== "unknown"
        ? "explicit"
        : r.policy !== "unknown" && fare !== null
        ? "fare"
        : r.policy !== "unknown"
        ? "template"
        : "unknown";
      const past = pastStartWarning(r, ids, raw);
      const settled = planAlreadyConfirmedWarning(outcome.planAlreadyConfirmed);
      // One `hint` string: several nudges can apply to the same reservation.
      const hints = [
        past.hint,
        settled.hint,
        // Nothing is booked yet → there is no policy to ask about.
        policySource === "unknown" && r.booked
          ? "キャンセル規定が不明なので、キャンセル期限を見張れません。公式の規定ページや予約確認メールで確かめたら、" +
            "update_reservation の policy に入れ、どこで確かめたかを policyFrom に書いてください。" +
            "確かめられなければユーザーに聞いてください。"
          : undefined,
        // A fare's rules come from a table that the airline may change.
        policySource === "fare" && fare !== null
          ? `規定は運賃「${fare.label}」のものを入れました（${fare.note}）。運賃の規定は変わることがあるので、` +
            "予約の画面やメールと違えば policy で直してください。"
          : undefined,
      ].filter((h): h is string => h !== undefined);
      return json({
        reservation: r,
        policySource,
        ...(past.warning !== undefined
          ? { warning: past.warning }
          : settled.warning !== undefined
          ? { warning: settled.warning }
          : {}),
        ...(hints.length > 0 ? { hint: hints.join(" ") } : {}),
        ...(outcome.affected.length > 0 ? { affected: outcome.affected } : {}),
      }, 201);
    }
    return json({ error: "method not allowed" }, 405);
  }

  // Members (invite): /api/reservations/:id/members[/(me|:userId)]
  if (action === "members") {
    // List — visible to the owner OR any member of the reservation.
    if (sub === undefined && req.method === "GET") {
      let ownerUserId: string | null = null;
      if (owner !== null && (await getReservation(kv, token, id)) !== null) {
        ownerUserId = owner.id;
      } else if (user !== null) {
        const share = await findShare(kv, user.id, id);
        if (share !== null) ownerUserId = share.ownerUserId;
      }
      if (ownerUserId === null) return json({ error: "not found" }, 404);
      const members = [];
      for (const m of await listMembers(kv, ownerUserId, id)) {
        const u = await getUser(kv, m.userId);
        if (u !== null) members.push(memberView(u, m.role));
      }
      return json({ members });
    }
    // Invite — owner only. Self / duplicate are no-op successes.
    if (sub === undefined && req.method === "POST") {
      if (owner === null) return json({ error: "forbidden" }, 403);
      if ((await getReservation(kv, token, id)) === null) {
        return await memberGate(kv, user, id, "owner");
      }
      const parsed = inviteSchema.safeParse(await readJson(req));
      if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
      const target = await lookupUser(kv, parsed.data.q);
      if (target === null) return json({ error: "user_not_found" }, 404);
      // A share with oneself is a mistake, not a no-op: as a silent success a
      // model reported it as done (issue #5).
      if (target.id === owner.id) return json({ error: "cannot_share_with_self" }, 400);
      // A re-invite must not silently re-grade an existing member: the owner
      // changes a role through the explicit PATCH below.
      if (await isMember(kv, owner.id, id, target.id)) return json({ ok: true });
      await addMember(kv, owner.id, id, target.id, ids, parsed.data.role);
      return json({ ok: true, member: memberView(target, parsed.data.role) });
    }
    // Re-grade a member (編集を許可 / 閲覧のみ) — owner only.
    if (sub !== undefined && sub !== "me" && req.method === "PATCH") {
      if (owner === null) return json({ error: "forbidden" }, 403);
      if ((await getReservation(kv, token, id)) === null) {
        return await memberGate(kv, user, id, "owner");
      }
      const parsed = roleSchema.safeParse(await readJson(req));
      if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
      const updated = await setMemberRole(kv, owner.id, id, sub, parsed.data.role);
      if (updated === null) return json({ error: "not found" }, 404);
      const u = await getUser(kv, sub);
      if (u === null) return json({ error: "not found" }, 404);
      return json({ member: memberView(u, updated.role) });
    }
    // Leave — a member removes themselves.
    if (sub === "me" && req.method === "DELETE") {
      const share = user === null ? null : await findShare(kv, user.id, id);
      if (share === null || user === null) return json({ error: "not found" }, 404);
      await removeMember(kv, share.ownerUserId, id, user.id);
      return json({ ok: true });
    }
    // Remove — owner drops a member by userId.
    if (sub !== undefined && sub !== "me" && req.method === "DELETE") {
      if (owner === null) return json({ error: "forbidden" }, 403);
      if ((await getReservation(kv, token, id)) === null) {
        return await memberGate(kv, user, id, "owner");
      }
      await removeMember(kv, owner.id, id, sub);
      return json({ ok: true });
    }
    return json({ error: "method not allowed" }, 405);
  }

  // Item action: /api/reservations/:id/(confirm|cancel|restore) — settling a
  // shared reservation stays with its owner, whatever the member's role.
  if (action === "confirm" && req.method === "POST") {
    // The GUI posts no body; `{replace:true}` swaps the plan's winner (issue #6).
    const opts = confirmOptsSchema.safeParse((await readJson(req)) ?? {});
    if (!opts.success) return json({ error: "invalid", issues: opts.error.issues }, 400);
    let outcome;
    try {
      outcome = await confirmReservationWithEffects(kv, token, id, ids, actor, opts.data);
    } catch (error) {
      if (error instanceof WebTransitionError) return transitionRefused(error);
      throw error;
    }
    if (outcome) {
      const logged = await logIt(token, id, "confirmed");
      mutated(outcome.reservation.id);
      return json({ reservation: logged ?? outcome.reservation, affected: outcome.affected });
    }
    return await memberGate(kv, user, id, "owner");
  }
  if (action === "cancel" && req.method === "POST") {
    const was = (await getReservation(kv, token, id))?.status;
    const r = await cancelReservation(kv, token, id, ids, actor);
    if (r) {
      const logged = await logIt(token, id, "cancelled");
      mutated(r.id);
      // Only a live one leaving the group settles it; re-cancelling an old one must not pick a later idea.
      if (was === "candidate" || was === "confirmed") await settleLast(token, r.plan);
      return json({ reservation: logged ?? r });
    }
    // Any invited member records a cancellation they already made, and everyone else is told (owner 2026-12-10).
    const grant = await memberGate(kv, user, id, "member");
    if (grant instanceof Response) return grant;
    const cur = await getReservation(kv, grant.ledger, id);
    if (cur === null) return json({ error: "not found" }, 404);
    if (cur.booked === false || !["candidate", "confirmed", "to_cancel"].includes(cur.status)) {
      return json({
        error: "invalid",
        message: "キャンセル済みにできるのは、予約してあってまだ使っていない予約だけです",
      }, 400);
    }
    const done = await cancelReservation(kv, grant.ledger, id, ids, actor);
    if (done === null) return json({ error: "not found" }, 404);
    const logged = await logIt(grant.ledger, id, "cancelled");
    mutated(id, grant.ownerUser);
    await tell(await othersOn(grant.ownerUser, id), cur, "をキャンセルしました", null);
    await settleLast(grant.ledger, cur.plan, grant.ownerUser);
    return json({ reservation: logged ?? done });
  }
  // Merge: POST /api/reservations/:id/merge {from} — :id is kept, `from` is
  // folded into it and removed. `from` must be the caller's own (you may only
  // delete what is yours); :id may be the caller's own, or one shared with the
  // caller as an editor.
  if (action === "merge" && req.method === "POST") {
    const parsed = mergeSchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
    const from = parsed.data.from;
    if (from === id) {
      return json({ error: "invalid", message: "同じ予約どうしはまとめられません" }, 400);
    }
    const source = await getReservation(kv, token, from);
    if (source === null) return json({ error: "not found" }, 404);
    let targetLedger = token;
    let ledgerOwner: WebUser | undefined;
    if ((await getReservation(kv, token, id)) === null) {
      const grant = await memberGate(kv, user, id, "edit");
      if (grant instanceof Response) return grant;
      targetLedger = grant.ledger;
      ledgerOwner = grant.ownerUser;
    }
    const kept = await getReservation(kv, targetLedger, id);
    // Joined notes past the limit would be cut and the removed one deleted: its note would be lost.
    if (
      kept !== null && source.notes !== null && !(kept.notes ?? "").includes(source.notes) &&
      (kept.notes === null ? 0 : kept.notes.length + 1) + source.notes.length > 2000
    ) {
      return json({
        error: "invalid",
        message: "メモが長すぎてまとめられません。どちらかのメモを短くしてからまとめてください",
      }, 409);
    }
    // Who the removed one was shared with, read before it is gone.
    const carried = owner !== null ? await listMembers(kv, owner.id, from) : [];
    const outcome = await mergeReservations(
      kv,
      { ledger: targetLedger, id },
      { ledger: token, id: from },
      ids,
      actor,
    );
    if (outcome === null) return json({ error: "not found" }, 404);
    if (owner !== null) {
      // Within my own ledger the people it was shared with keep seeing the
      // booking — on the one that remains. Into someone else's, sharing is
      // theirs to decide.
      if (targetLedger === token) {
        for (const m of carried) {
          if (!(await isMember(kv, owner.id, id, m.userId))) {
            await addMember(kv, owner.id, id, m.userId, ids, m.role, m.trip);
          }
        }
      }
      await cleanupReservationShares(kv, owner.id, from);
    }
    mutated(from);
    mutated(id, ledgerOwner);
    return json(outcome);
  }

  // Drop: POST /api/reservations/:id/drop — step one booking down when more is
  // held than will be used (two flights of 2 seats for a party of 2). Own:
  // to_cancel (or simply out, if never booked), the call to the place stays the
  // user's. Shared: proposed to the owner, as everywhere else.
  if (action === "drop" && req.method === "POST") {
    const { reason, from } = dropSchema.parse((await readJson(req)) ?? {});
    const own = await getReservation(kv, token, id);
    if (own !== null && from !== undefined && own.status !== from) return changedMeanwhile();
    if (own !== null) {
      const affected = await markLost(kv, token, [id], ids, actor);
      await logIt(token, id, "dropped", reason);
      mutated(id);
      await settleLast(token, own.plan);
      return json({ reservation: await getReservation(kv, token, id), affected });
    }
    const share = user === null ? null : await findShare(kv, user.id, id);
    const ownerUser = share === null ? null : await getUser(kv, share.ownerUserId);
    if (share === null || ownerUser === null || user === null) {
      return json({ error: "not found" }, 404);
    }
    const theirs = await getReservation(kv, ownerUser.ledgerId, id);
    if (theirs !== null && from !== undefined && theirs.status !== from) return changedMeanwhile();
    if (theirs !== null && isIdea(theirs)) {
      await removeIdea(ownerUser.ledgerId, ownerUser, theirs, reason);
      return json({ removed: true, owner: displayLabel(ownerUser) });
    }
    if (
      theirs !== null && decidedUnbooked(theirs) && !(await hasRival(ownerUser.ledgerId, theirs))
    ) {
      return keptDecided(theirs, ownerUser);
    }
    const r = await setSuggestion(kv, ownerUser.ledgerId, id, {
      action: "cancel",
      byUserId: user.id,
      byName: displayLabel(user),
      at: ids.nowIso(),
      note: reason,
      notifiedAt: null,
    });
    if (r === null) return json({ error: "not found" }, 404);
    await logIt(ownerUser.ledgerId, id, "proposed_cancel", reason);
    mutated(id, ownerUser);
    return json({ suggested: true, owner: displayLabel(ownerUser) });
  }

  // Proposals (owner 2026-11-13): a member cannot settle a booking someone
  // shared with them — that stays the owner's — but can propose it.
  //   POST   /:id/suggest {action}  member (any role) proposes cancel / confirm
  //   DELETE /:id/suggest           the owner declines, or the proposer withdraws
  //   POST   /:id/suggest/accept    the owner does what was proposed
  // A proposal changes nothing by itself; the cron sweep tells the owner.
  if (action === "suggest") {
    // The owner answers the proposal they saw: one swapped in meanwhile must not be carried out instead.
    const proposalChanged = async (r: WebReservation) => {
      const want = z.object({
        at: z.string().optional(),
        action: z.enum(["cancel", "confirm"]).optional(),
      }).catch({}).parse((await readJson(req)) ?? {});
      return (want.at !== undefined && r.suggestion?.at !== want.at) ||
        (want.action !== undefined && r.suggestion?.action !== want.action);
    };
    const proposalChangedReply = () =>
      json({
        error: "changed",
        message: "聞かれていた内容が変わりました。もう一度読み込んでから答えてください",
      }, 409);
    if (sub === "accept" && req.method === "POST") {
      const cur = await getReservation(kv, token, id);
      if (cur === null) return await memberGate(kv, user, id, "owner");
      // Read raw from KV: an older record has no `suggestion` key at all.
      if (cur.suggestion == null) {
        return json({ error: "invalid", message: "聞かれていることはありません" }, 400);
      }
      if (await proposalChanged(cur)) return proposalChangedReply();
      const proposal = `${askedBy(cur.suggestion.action, cur.suggestion.byName)}${
        cur.suggestion.note ? `・${cur.suggestion.note}` : ""
      }`; // 記録では（）に入るので、かっこを重ねない
      if (cur.suggestion.action === "cancel" && isIdea(cur) && owner !== null) {
        await removeIdea(token, owner, cur, proposal);
        return json({ removed: true });
      }
      if (cur.suggestion.action === "cancel") {
        const affected = await markLost(kv, token, [id], ids, actor);
        await logIt(token, id, "accepted", proposal);
        mutated(id);
        await settleLast(token, cur.plan);
        return json({ reservation: await getReservation(kv, token, id), affected });
      }
      let outcome;
      try {
        outcome = await confirmReservationWithEffects(kv, token, id, ids, actor, { replace: true });
      } catch (error) {
        if (error instanceof WebTransitionError) return transitionRefused(error);
        throw error;
      }
      if (outcome === null) return json({ error: "not found" }, 404);
      const logged = await logIt(token, id, "accepted", proposal);
      mutated(id);
      return json({ reservation: logged ?? outcome.reservation, affected: outcome.affected });
    }
    if (sub !== undefined) return json({ error: "not found" }, 404);
    const own = await getReservation(kv, token, id);
    if (req.method === "DELETE") {
      if (own !== null) {
        if (await proposalChanged(own)) return proposalChangedReply();
        const was = own.suggestion;
        const r = await setSuggestion(kv, token, id, null, was?.at ?? null);
        if (r === null) return proposalChangedReply();
        if (was != null) {
          await logIt(
            token,
            id,
            "declined",
            askedBy(was.action, was.byName),
          );
        }
        mutated(id);
        return json({ reservation: r });
      }
      const share = user === null ? null : await findShare(kv, user.id, id);
      const ownerUser = share === null ? null : await getUser(kv, share.ownerUserId);
      if (share === null || ownerUser === null) return json({ error: "not found" }, 404);
      const theirs = await getReservation(kv, ownerUser.ledgerId, id);
      if (theirs?.suggestion?.byUserId !== user?.id) {
        return json({ error: "forbidden", reason: "not_yours" }, 403);
      }
      await setSuggestion(kv, ownerUser.ledgerId, id, null);
      mutated(id, ownerUser);
      return json({ ok: true });
    }
    if (req.method === "POST") {
      if (own !== null) {
        return json({
          error: "invalid",
          message: "自分の予約は、聞かずにそのまま確定・キャンセルできます",
        }, 400);
      }
      const parsed = suggestSchema.safeParse(await readJson(req));
      if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
      const share = user === null ? null : await findShare(kv, user.id, id);
      const ownerUser = share === null ? null : await getUser(kv, share.ownerUserId);
      if (share === null || ownerUser === null || user === null) {
        return json({ error: "not found" }, 404);
      }
      const theirs = await getReservation(kv, ownerUser.ledgerId, id);
      if (
        parsed.data.action === "cancel" && theirs !== null && decidedUnbooked(theirs) &&
        !(await hasRival(ownerUser.ledgerId, theirs))
      ) return keptDecided(theirs, ownerUser);
      const r = await setSuggestion(kv, ownerUser.ledgerId, id, {
        action: parsed.data.action,
        byUserId: user.id,
        byName: displayLabel(user),
        at: ids.nowIso(),
        note: parsed.data.note,
        notifiedAt: null,
      });
      if (r === null) return json({ error: "not found" }, 404);
      await logIt(
        ownerUser.ledgerId,
        id,
        parsed.data.action === "cancel" ? "proposed_cancel" : "proposed_confirm",
        parsed.data.note,
      );
      mutated(id, ownerUser);
      return json({ ok: true, suggestion: r.suggestion, owner: displayLabel(ownerUser) });
    }
    return json({ error: "method not allowed" }, 405);
  }

  // Choose: POST /api/reservations/:id/choose {over} — :id is the one taken,
  // `over` the ones given up for it (two inns on the same night; they need not
  // share a plan, nor an owner). Settling stays with each reservation's owner:
  // what is the caller's own is confirmed / turned to_cancel here, and what is
  // only shared with the caller is left as it is and named in `needsOwner`, so
  // the caller knows whom to ask.
  if (action === "choose" && req.method === "POST") {
    const parsed = chooseSchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
    const over = [...new Set(parsed.data.over)];
    if (over.includes(id)) {
      return json({ error: "invalid", message: "選ぶ予約と外す予約が同じです" }, 400);
    }
    const sharedRows = owner !== null ? await listSharedReservations(kv, owner.id) : [];
    const needsOwner: {
      id: string;
      service: string;
      ownerDisplayName: string;
      need: "confirm" | "cancel";
      /** True once a proposal was left on it for the owner. */
      suggested?: boolean;
      /** True when it was an idea nobody booked, and so was removed at once. */
      removed?: boolean;
    }[] = [];
    // Everything named must be visible to the caller before anything is written.
    const mine = new Map<string, WebReservation>();
    for (const rid of [id, ...over]) {
      const own = await getReservation(kv, token, rid);
      if (own !== null) {
        mine.set(rid, own);
        continue;
      }
      const s = sharedRows.find((x) => x.reservation.id === rid);
      if (s === undefined) return json({ error: "not found", id: rid }, 404);
      const live = s.reservation.status === "candidate" || s.reservation.status === "confirmed";
      if (rid === id ? s.reservation.status !== "confirmed" : live) {
        needsOwner.push({
          id: rid,
          service: s.reservation.service,
          ownerDisplayName: s.ownerDisplayName,
          need: rid === id ? "confirm" : "cancel",
        });
      }
    }
    const affected: AffectedReservation[] = [];
    let chosen = mine.get(id) ?? null;
    const because = `「${
      chosen?.service ?? sharedRows.find((x) => x.reservation.id === id)?.reservation.service ?? ""
    }」にしたので`;
    if (chosen !== null && chosen.status !== "confirmed") {
      let outcome;
      try {
        outcome = await confirmReservationWithEffects(kv, token, id, ids, actor, {
          replace: true,
        });
      } catch (error) {
        if (error instanceof WebTransitionError) return transitionRefused(error);
        throw error;
      }
      if (outcome === null) return json({ error: "not found", id }, 404);
      chosen = (await logIt(token, id, "confirmed")) ?? outcome.reservation;
      affected.push(...outcome.affected);
      mutated(id);
    }
    // What is only shared with the caller is proposed to its owner instead of
    // being left as a sentence to relay by hand (owner 2026-11-13).
    if (user !== null) {
      for (const n of needsOwner) {
        const share = await findShare(kv, user.id, n.id);
        const ownerUser = share === null ? null : await getUser(kv, share.ownerUserId);
        if (ownerUser === null) continue;
        const theirs = n.need === "cancel"
          ? await getReservation(kv, ownerUser.ledgerId, n.id)
          : null;
        if (theirs !== null && isIdea(theirs)) {
          n.removed = await removeIdea(ownerUser.ledgerId, ownerUser, theirs, because);
          continue;
        }
        const note = n.need === "cancel" ? because : null;
        const done = await setSuggestion(kv, ownerUser.ledgerId, n.id, {
          action: n.need,
          byUserId: user.id,
          byName: displayLabel(user),
          at: ids.nowIso(),
          note,
          notifiedAt: null,
        });
        if (done !== null) {
          await logIt(
            ownerUser.ledgerId,
            n.id,
            n.need === "cancel" ? "proposed_cancel" : "proposed_confirm",
            note,
          );
        }
        if (done !== null) {
          n.suggested = true;
          mutated(n.id, ownerUser);
        }
      }
    }
    const lost = await markLost(
      kv,
      token,
      over.filter((rid) => mine.has(rid) && !affected.some((a) => a.id === rid)),
      ids,
      actor,
    );
    for (const a of lost) {
      await logIt(token, a.id, "dropped");
      mutated(a.id);
    }
    affected.push(...lost);
    return json({ ...(chosen !== null ? { reservation: chosen } : {}), affected, needsOwner });
  }

  if (action === "restore" && req.method === "POST") {
    const from = z.object({ from: z.enum(["cancelled", "to_cancel"]).optional() }).catch({})
      .parse((await readJson(req)) ?? {}).from;
    const r = await restoreReservation(kv, token, id, ids, actor, from);
    if (r && from !== undefined && (r.status === "cancelled" || r.status === "to_cancel")) {
      return changedMeanwhile();
    }
    if (r) {
      const logged = await logIt(token, id, "restored");
      mutated(r.id);
      // Back into a plan that has since been settled: allowed, but said.
      const settled = planAlreadyConfirmedWarning(
        r.plan === null ? null : await findConfirmedInPlan(
          kv,
          token,
          r.plan,
          r.id,
          Temporal.Instant.from(ids.nowIso()).epochMilliseconds,
        ),
      );
      return json({ reservation: logged ?? r, ...settled });
    }
    return await memberGate(kv, user, id, "owner");
  }

  // Item: /api/reservations/:id
  if (action === undefined) {
    if (req.method === "PATCH") {
      const raw = await readJson(req);
      if (sourceWithoutPolicy(raw)) return sourceWithoutPolicyRefused();
      const parsed = webPatchSchema.safeParse(raw);
      if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
      // The same rule on edit: a bare date clears the time; a real time settles it
      // unless the caller says it is still a guess.
      if (parsed.data.startsAt !== undefined && parsed.data.timeTentative === undefined) {
        parsed.data.timeTentative = isBareDate(raw, "startsAt");
      }
      let r: WebReservation | null;
      // An editor member's edit is applied to the OWNER's ledger (no copy is
      // made in the member's) and reports the owner so the same post-write
      // calendar sync runs for THEIR Google/ICS.
      let ledgerOwner: WebUser | undefined;
      let ledger = token;
      let prev = await getReservation(kv, token, id);
      if (prev === null) {
        const keys = raw !== null && typeof raw === "object" ? Object.keys(raw) : [];
        const policyOnly = keys.length > 0 && keys.every((k) => POLICY_KEYS.has(k));
        const grant = await memberGate(kv, user, id, policyOnly ? "policy" : "edit");
        if (grant instanceof Response) return grant;
        ledgerOwner = grant.ownerUser;
        ledger = grant.ledger;
        prev = await getReservation(kv, ledger, id);
        if (prev === null) return json({ error: "not found" }, 404);
      }
      const writer = ledgerOwner ?? owner;
      // Before it leaves the trip: shares made when they did not carry the trip's mark get it here.
      if (parsed.data.trip !== undefined && writer !== null) {
        await shareIfInTrip(kv, writer, prev.trip, ids, false);
      }
      if (
        parsed.data.fare != null && parsed.data.policy === undefined && prev.policy === "unknown"
      ) {
        const fp = await farePolicy(kv, ledger, parsed.data.fare);
        if (fp !== null) parsed.data.policy = fp.policy;
      }
      // 「予約した」を押した人を、予約した人の欄が空なら入れる（誰に聞けばよいかが分かる）。
      const nowBooked = parsed.data.booked === true && prev.booked === false;
      if (
        nowBooked && prev.bookedBy === null && parsed.data.bookedBy === undefined && user !== null
      ) {
        parsed.data.bookedBy = displayLabel(user);
      }
      try {
        r = await patchReservation(kv, ledger, id, parsed.data, ids, actor, checker);
      } catch (error) {
        if (error instanceof WebTransitionError) return transitionRefused(error);
        throw error;
      }
      if (r === null) return json({ error: "not found" }, 404);
      if (nowBooked) r = (await logIt(ledger, id, "booked")) ?? r;
      // A changed policy or a new source is logged with who did it; a check is logged when it first lands.
      const was = prev.policyFrom, is = r.policyFrom;
      if (
        !samePolicy(prev.policy, r.policy) ||
        (is !== null && (was === null || was.text !== is.text || was.at !== is.at))
      ) {
        r = (await logIt(ledger, id, "policy_set", policyNote(r))) ?? r;
      } else if (is !== null && was !== null && was.checkedAt === null && is.checkedAt !== null) {
        r = (await logIt(ledger, id, "policy_checked")) ?? r;
      }
      mutated(r.id, ledgerOwner);
      if (parsed.data.trip != null && writer !== null) await shareIfInTrip(kv, writer, r.trip, ids);
      return json({
        reservation: r,
        ...(parsed.data.startsAt !== undefined ? pastStartWarning(r, ids, raw) : {}),
      });
    }
    if (req.method === "DELETE") {
      const { reason } = reasonSchema.parse((await readJson(req)) ?? {});
      const before = await getReservation(kv, token, id);
      const members = owner !== null && before !== null ? await listMembers(kv, owner.id, id) : [];
      const ok = await deleteReservation(kv, token, id);
      if (ok) {
        // Owner deleting their reservation: sweep its shares too, and tell the
        // members who deleted it and why (owner 2026-11-29「誰が消したか」).
        if (owner !== null && before !== null && members.length > 0) {
          await recordGone(kv, members.map((m) => m.userId), {
            resvId: id,
            service: before.service,
            startsAt: before.startsAt,
            trip: before.trip,
            at: ids.nowIso(),
            byName: displayLabel(owner),
            reason,
          });
        }
        if (owner !== null) await cleanupReservationShares(kv, owner.id, id);
        mutated(id);
        if (before !== null) await settleLast(token, before.plan);
        return json({ ok: true });
      }
      // A member may remove an idea nobody booked; a booked one is called off with the place instead.
      const grant = await memberGate(kv, user, id, "member");
      if (grant instanceof Response) return grant;
      const cur = await getReservation(kv, grant.ledger, id);
      if (cur === null) return json({ error: "not found" }, 404);
      if (!isIdea(cur)) {
        return json({
          error: "forbidden",
          reason: "booked",
          message: decidedUnbooked(cur)
            ? `「${cur.service}」は${
              displayLabel(grant.ownerUser)
            }さんが決めた予約なので消せません。ほかに候補があれば「キャンセルでどう？」で聞けます`
            : "予約してあるものは消せません。予約先にキャンセルの連絡をしたら「✓ キャンセルの連絡をした」を押してください",
        }, 403);
      }
      await removeIdea(grant.ledger, grant.ownerUser, cur, reason);
      return json({ ok: true });
    }
  }

  return json({ error: "not found" }, 404);
}

/** `/api/trips/:name/members[/(me|:userId)]` — the trip share, for `user`'s own ledger. */
async function handleTripMembers(
  kv: Deno.Kv,
  req: Request,
  ids: WebIds,
  user: WebUser,
  name: string,
  sub: string | undefined,
): Promise<Response> {
  const share = await findTripShare(kv, user.id, name);
  if (sub === undefined && req.method === "GET") {
    return json({ share: share === null ? null : await tripShareView(kv, share, user.id) });
  }
  if (sub === undefined && req.method === "POST") {
    const parsed = inviteSchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
    if (share === null && !(await hasTrip(kv, user, name))) {
      return json({ error: "trip_not_found", message: "この名前の旅行の予約がありません" }, 404);
    }
    const target = await lookupUser(kv, parsed.data.q);
    if (target === null) return json({ error: "user_not_found" }, 404);
    if (target.id === user.id) return json({ error: "cannot_share_with_self" }, 400);
    const outcome = await inviteToTrip(kv, user, name, target, parsed.data.role, ids);
    if (outcome.kind === "not_owner") {
      const o = await getUser(kv, outcome.ownerUserId);
      return json({
        error: "forbidden",
        reason: "not_trip_owner",
        message:
          `この旅行は ${o === null ? "共有ユーザー" : displayLabel(o)} さんが共有しています。` +
          "招待はその人に頼んでください",
      }, 403);
    }
    if (outcome.kind === "in_other_share") {
      return json({
        error: "conflict",
        reason: "in_other_share",
        message: "相手は同じ名前の旅行を別の人と共有しています",
      }, 409);
    }
    return json({
      ok: true,
      shared: outcome.kind === "added" ? outcome.shared : 0,
      share: await tripShareView(kv, outcome.share, user.id),
    });
  }
  if (share === null) return json({ error: "not found" }, 404);
  if (sub === "me" && req.method === "POST") {
    const agreed = await acceptTrip(kv, share, user.id, ids);
    if (agreed === null) return json({ error: "not found" }, 404);
    return json({
      ok: true,
      shared: agreed.shared,
      share: await tripShareView(kv, agreed.share, user.id),
    });
  }
  const isOwner = share.ownerUserId === user.id;
  if (sub === "me" && req.method === "DELETE") {
    if (isOwner) {
      return json({
        error: "invalid",
        message: "共有した本人は抜けられません。相手を外してください",
      }, 400);
    }
    await removeFromTrip(kv, share, user.id);
    return json({ ok: true });
  }
  if (sub === undefined || sub === "me") return json({ error: "method not allowed" }, 405);
  if (!isOwner) return json({ error: "forbidden", reason: "not_trip_owner" }, 403);
  if (req.method === "PATCH") {
    const parsed = roleSchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
    if (!(await setTripRole(kv, share, sub, parsed.data.role))) {
      return json({ error: "not found" }, 404);
    }
    const next = await findTripShare(kv, user.id, name);
    return json({ share: next === null ? null : await tripShareView(kv, next, user.id) });
  }
  if (req.method === "DELETE") {
    if (!(await removeFromTrip(kv, share, sub))) return json({ error: "not found" }, 404);
    const next = await findTripShare(kv, user.id, name);
    return json({ ok: true, share: next === null ? null : await tripShareView(kv, next, user.id) });
  }
  return json({ error: "method not allowed" }, 405);
}

/**
 * `/api/policy-templates…` — the per-ledger library of facility base policies.
 *
 * Deliberately NOT folded into reservation create/patch as a
 * `saveAsTemplate` flag: the effective policy of a PATCH is only known after
 * merging with the stored record, so the flag could only be honoured after the
 * reservation write had already committed — a rejected template ("unknown")
 * would then have to either fail a request whose main effect already happened
 * or be dropped silently. Two explicit calls keep the failure modes honest.
 */
async function handlePolicyTemplates(
  kv: Deno.Kv,
  req: Request,
  ids: WebIds,
  token: string,
  segment: string | undefined,
  url: URL,
): Promise<Response> {
  if (segment === undefined) {
    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
    return json({ templates: await listTemplates(kv, token) });
  }

  // Pre-fill lookup for the add/edit form. Exact normalized-key match ONLY —
  // no fuzzy/prefix matching in this slice, because a near miss quietly
  // pre-filling the wrong fee table is worse than no pre-fill at all.
  // "lookup" is therefore a reserved GET segment; a facility actually named
  // "lookup" stays reachable through PUT/DELETE, which never take this path.
  if (segment === "lookup" && req.method === "GET") {
    const service = url.searchParams.get("service") ?? "";
    if (service.trim() === "") return json({ template: null });
    return json({ template: await getTemplate(kv, token, service) });
  }

  let facility: string;
  try {
    facility = decodeURIComponent(segment);
  } catch {
    return json({ error: "invalid facility name" }, 400);
  }

  if (req.method === "PUT") {
    const named = facilitySchema.safeParse(facility);
    if (!named.success) return json({ error: "invalid", issues: named.error.issues }, 400);
    const parsed = policyTemplateBodySchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
    return json({ template: await saveTemplate(kv, token, named.data, parsed.data.policy, ids) });
  }
  if (req.method === "DELETE") {
    await deleteTemplate(kv, token, facility);
    return new Response(null, { status: 204 });
  }
  return json({ error: "method not allowed" }, 405);
}

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}
