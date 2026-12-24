/**
 * Web ledger cancellation-deadline notifications (owner 2026-07-25).
 *
 * When a reservation's FREE-cancellation deadline is within the next 24 hours
 * (and still in the future), the ledger owner gets one notification so they can
 * decide before free cancellation lapses. Delivery is a LINE push to the
 * ledger owner's OWN linked LINE account (`user.lineUserId`, owner 2026-07-27)
 * when they have one, and e-mail/console otherwise. This is the web-store
 * analogue of the core domain's `fee_boundary_24h` trigger, but it reads the plain
 * per-user reservation records (src/web/store.ts) directly — the core
 * notifier (src/notify/) is event-sourced and is NOT reused here.
 *
 * Deadline math is NOT re-implemented here: `freeDeadlineMs` from ./policy.ts
 * is the single source (mirrored by web/index.html `freeDeadline`). Policies
 * with no free window to lose — "unknown", always-free, paid from the outset —
 * yield a null deadline and never notify.
 *
 * ONE MESSAGE PER USER PER SWEEP (owner 2026-07-27, 「知人優先で枠を使いたい」):
 * every reservation that crossed the boundary in this sweep is bundled into a
 * single mail/push, and email delivery is additionally capped per JST day
 * (`deps.emailDailyCap`). Reminders are the only bulk consumer of Resend's free
 * tier (100/day), and that quota belongs to the 保証リスト, not to system noise.
 *
 * QUEUE-FREE (Deno Deploy KV Connect has no queues): this is swept from the
 * existing 15-minute cron, alongside sweepDirtySync. Idempotency is a KV
 * marker `["web_notified", userId, resvId, "boundary24"]` (expireIn 60d) — one
 * notification per reservation, and a deleted reservation never re-notifies
 * because the marker survives it. No direct system-clock reads — time is
 * injected via `deps.nowMs` (FR-008).
 */
import { logger } from "../lib/log.ts";
import { toInstantOrNull } from "./instant.ts";
import { mayPushExtra } from "./limits.ts";
import { isFinished } from "./lifecycle.ts";
import { freeDeadlineMs, maxLossYen } from "./policy.ts";
import { listSharedReservations } from "./sharing.ts";
import { listReservations, setSuggestion, type WebReservation, type WebStatus } from "./store.ts";
import { type WebUser, webUserSchema } from "./users.ts";

const USER = "webuser";
const NOTIFIED = "web_notified";
const BOUNDARY = "boundary24";
const EMAIL_QUOTA = "email_quota";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const NOTIFIED_TTL_MS = 60 * 24 * 60 * 60 * 1000; // 60 days
/** The counter only has to outlive its own JST day; 3 days covers any skew. */
const EMAIL_QUOTA_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const TOKYO_OFFSET = "+09:00";
/** Keeps the per-sweep warning about unreadable starts to one bounded line. */
const MAX_LOGGED_UNREADABLE = 20;

/**
 * Default daily EMAIL ceiling. Resend's free tier stops accepting past
 * 100/day, so the guard sits deliberately under it: a burst degrades into
 * "goes out tomorrow" instead of an HTTP failure. Env-overridable via
 * PLANCEL_EMAIL_DAILY_CAP (read in src/deploy/main.ts, never here).
 */
export const EMAIL_DAILY_CAP_DEFAULT = 90;

/** Nobody guaranteed — the 保証リスト defaults to empty, not to "everyone". */
const NO_ALLOWED_EMAILS: ReadonlySet<string> = new Set<string>();

/** Statuses that still warrant a deadline nudge (cancelled ones do not). */
const ACTIVE_STATUSES: ReadonlySet<WebStatus> = new Set<WebStatus>([
  "candidate",
  "confirmed",
  "to_cancel",
]);

export interface NotifyDeps {
  kv: Deno.Kv;
  /** Snapshot of "now" (epoch ms) for the whole sweep — injected (FR-008). */
  nowMs: number;
  /** Link the e-mail points at (PLANCEL_BASE_URL or the production URL). */
  baseUrl: string;
  /** Mail sink (Resend), injected so tests can capture. Null when this server has no mail set up. */
  send: ((email: string, subject: string, text: string) => Promise<void>) | null;
  /**
   * LINE push route (LINE v2 #1). Present whenever a channel token is
   * configured — the target is per user: a ledger owner with a linked LINE
   * account (`user.lineUserId`) is pushed to and bypasses `send`; everyone
   * else keeps the email route.
   */
  line?: { push: (lineUserId: string, text: string) => Promise<void> };
  /**
   * Ceiling on EMAIL deliveries per JST day. LINE pushes have their own quota
   * and never touch Resend, so they are not counted and not capped. Defaults
   * to EMAIL_DAILY_CAP_DEFAULT.
   */
  emailDailyCap?: number;
  /**
   * 保証リスト = PLANCEL_ALLOWED_EMAILS, normalized lowercase (the same set the
   * signup capacity check consults). These users are swept FIRST, so a sweep
   * that exhausts the daily cap has already served them.
   */
  allowedEmails?: ReadonlySet<string>;
  /** Log sink; defaults to console.log via logger(). */
  logWrite?: (line: string) => void;
}

const p2 = (n: number) => String(n).padStart(2, "0");

/** ミリ秒単位の時刻を `YYYY/MM/DD(曜) HH:MM（日本時間）` の書式にする。 */
function fmtJst(ms: number): string {
  const z = Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(TOKYO_OFFSET);
  const dow = "日月火水木金土"[z.dayOfWeek % 7];
  return `${z.year}/${p2(z.month)}/${p2(z.day)}(${dow}) ${p2(z.hour)}:${p2(z.minute)}（日本時間）`;
}

/**
 * `YYYY-MM-DD` in Asia/Tokyo — the bucket a send counts against. Derived from
 * the injected clock via TOKYO_OFFSET (never the host's zone), so a sweep just
 * after 00:00 JST starts a fresh day even though UTC is still on the previous.
 */
function tokyoDate(nowMs: number): string {
  const z = Temporal.Instant.fromEpochMilliseconds(nowMs).toZonedDateTimeISO(TOKYO_OFFSET);
  return `${z.year}-${p2(z.month)}-${p2(z.day)}`;
}

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

/** A reservation that crossed the boundary in this sweep, with its deadline. */
interface Due {
  resv: WebReservation;
  deadlineMs: number;
  /** The lead times (days) this announcement covers; all are marked once it is sent. */
  leads: number[];
  /** Set when the reservation is someone else's, shared with this user: the owner's name. */
  sharedFrom: string | null;
}

// Wording is shared vocabulary, not prose: 「無料キャンセル期限」 for the date and
// 「最大キャンセル料」 for `maxLossYen` are the terms the app screen and the LINE
// replies use for the same two numbers (2026-07-28 terminology pass).
function subjectFor(count: number): string {
  return count === 1
    ? "[plancel] 無料キャンセル期限が近づいています"
    : `[plancel] 無料キャンセル期限が近い予約が${count}件あります`;
}

/** One line per reservation: サービス / 開始 / 無料キャンセル期限 / 期限後の金額. */
function dueLine(d: Due): string {
  // A deadline implies a readable start (freeDeadlineMs), but the line is built
  // from the stored string again, so it is read the same forgiving way.
  const start = toInstantOrNull(d.resv.startsAt);
  // ¥0 would read as "free to drop"; an unpriced reservation says so instead (a fixed fee needs no price).
  const max = maxLossYen(d.resv.policy, d.resv.amount);
  const loss = d.resv.amount === null && max === 0
    ? "金額未登録"
    : `期限後の最大キャンセル料 ${yen(max)}`;
  // Whose it is, when it is not the reader's own: that is who to ask or remind.
  const shared = d.sharedFrom !== null ? `（共有: ${d.sharedFrom}）` : "";
  return `・${d.resv.service}${shared} / 開始 ${
    start === null ? "日時不明" : fmtJst(start.epochMilliseconds)
  } / ◆無料キャンセル期限 ${fmtJst(d.deadlineMs)} / ${loss}`;
}

function buildBody(due: readonly Due[], baseUrl: string): string {
  // Singular gets a sentence, not 「1件あります」.
  const head = due.length === 1
    ? "無料キャンセル期限が近い予約があります。"
    : `無料キャンセル期限が近い予約が${due.length}件あります。`;
  return [head, "", ...due.map(dueLine), "", `plancel で確認: ${baseUrl}`].join("\n");
}

/**
 * The marker for one lead time. The 1-day lead keeps the key it has always had
 * (`boundary24`), so nobody is told again about what they were already told.
 */
function markerKey(userId: string, resvId: string, leadDays = 1): Deno.KvKey {
  return [NOTIFIED, userId, resvId, leadDays === 1 ? BOUNDARY : `lead${leadDays}d`];
}

/**
 * Which of the user's lead times a deadline has entered and not yet been
 * announced for — empty when there is nothing to say now.
 *
 * Every lead whose window the deadline is inside counts as covered by one
 * message: a reservation first seen ten hours before its deadline is inside the
 * 7-day, 3-day and 1-day windows at once, and gets one notice, not three.
 */
async function leadsToAnnounce(
  kv: Deno.Kv,
  user: WebUser,
  resvId: string,
  deadlineMs: number,
  nowMs: number,
): Promise<number[]> {
  if (deadlineMs <= nowMs) return [];
  const entered = user.notifyLeadDays.filter((d) => deadlineMs <= nowMs + d * DAY_MS);
  if (entered.length === 0) return [];
  // Announce only when the most urgent entered lead has not been announced yet.
  const nearest = Math.min(...entered);
  if ((await kv.get(markerKey(user.id, resvId, nearest))).value !== null) return [];
  return entered;
}

async function listUsers(kv: Deno.Kv): Promise<WebUser[]> {
  const out: WebUser[] = [];
  for await (const e of kv.list({ prefix: [USER] })) {
    const parsed = webUserSchema.safeParse(e.value);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

const byId = (a: WebUser, b: WebUser) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * 保証リスト first (owner: 「知人優先で枠を使いたい」). The daily email cap can
 * bind mid-sweep, and whoever is left unsent waits a day — so the guaranteed
 * addresses must already have been served when it does. Within each group the
 * order is by user id: deterministic rather than dependent on KV listing
 * order, which is what makes a capped sweep reproducible.
 */
function orderUsers(users: WebUser[], allowedEmails: ReadonlySet<string>): WebUser[] {
  const guaranteed = (u: WebUser) =>
    allowedEmails.has(u.email) || (u.altEmail !== null && allowedEmails.has(u.altEmail));
  return [...users].sort((a, b) => Number(guaranteed(b)) - Number(guaranteed(a)) || byId(a, b));
}

/** What one user's ledger holds for this sweep. */
interface Collected {
  /** Every not-yet-notified reservation crossing the boundary now. */
  due: Due[];
  /** Ids of active reservations whose start cannot be read (no deadline to compute). */
  unreadable: string[];
}

async function collectDue(deps: NotifyDeps, user: WebUser): Promise<Collected> {
  const due: Due[] = [];
  const unreadable: string[] = [];
  for (const resv of await listReservations(deps.kv, user.ledgerId)) {
    if (!ACTIVE_STATUSES.has(resv.status)) continue;
    // Not booked yet: there is no reservation to cancel, so no deadline to miss.
    if (resv.booked === false) continue;
    if (toInstantOrNull(resv.startsAt) === null) {
      unreadable.push(resv.id);
      continue;
    }
    const deadlineMs = freeDeadlineMs(resv.policy, resv.startsAt);
    if (deadlineMs === null) continue;
    const leads = await leadsToAnnounce(deps.kv, user, resv.id, deadlineMs, deps.nowMs);
    if (leads.length === 0) continue;
    due.push({ resv, deadlineMs, leads, sharedFrom: null });
  }
  // Reservations other people shared with this user (owner 2026-11-12: the one
  // who booked it and the family should both hear). Opt-out per account.
  if (user.notifyShared) {
    for (const s of await listSharedReservations(deps.kv, user.id)) {
      const resv = s.reservation;
      if (!ACTIVE_STATUSES.has(resv.status) || resv.booked === false) continue;
      if (toInstantOrNull(resv.startsAt) === null) continue; // the owner's sweep logs it
      const deadlineMs = freeDeadlineMs(resv.policy, resv.startsAt);
      if (deadlineMs === null) continue;
      const leads = await leadsToAnnounce(deps.kv, user, resv.id, deadlineMs, deps.nowMs);
      if (leads.length === 0) continue;
      due.push({ resv, deadlineMs, leads, sharedFrom: s.ownerDisplayName });
    }
  }
  // Soonest deadline first so the bundle reads as a to-do list; the id
  // tiebreak keeps identical deadlines in a fixed order.
  due.sort((a, b) =>
    a.deadlineMs - b.deadlineMs ||
    (a.resv.id < b.resv.id ? -1 : a.resv.id > b.resv.id ? 1 : 0)
  );
  return { due, unreadable };
}

/**
 * True when `user` has no LINE link and this server sends no mail. The sweeps
 * leave everything as untold then, so linking LINE later still delivers it.
 */
const outOfReach = (deps: NotifyDeps, user: WebUser): boolean =>
  deps.send === null && (deps.line === undefined || user.lineUserId === null);

async function readEmailCount(kv: Deno.Kv, date: string): Promise<number> {
  const v = (await kv.get([EMAIL_QUOTA, date])).value;
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Sweeps every web user's own ledger (never the `::demo` namespace — a distinct
 * KV token, so `listReservations(ledgerId)` excludes it) and sends ONE bundled
 * deadline notification per user, listing every reservation whose free-cancel
 * deadline crossed into the next 24 hours. Idempotent via the `web_notified`
 * marker, written for every bundled reservation only after that single delivery
 * succeeds: a failed send retries the whole bundle next sweep, and a partial
 * success cannot silently drop a member.
 *
 * Returns the number of MESSAGES delivered (one per user), not reservations.
 */
export async function sweepDeadlineNotifications(deps: NotifyDeps): Promise<number> {
  const log = logger(
    "web.notify",
    deps.logWrite !== undefined ? { write: deps.logWrite } : {},
  );
  const cap = deps.emailDailyCap ?? EMAIL_DAILY_CAP_DEFAULT;
  const date = tokyoDate(deps.nowMs);
  // Single-writer counter: the 15-minute cron never overlaps itself, so a
  // read-modify-write is enough for a best-effort ceiling (and the cap already
  // sits under Resend's real limit).
  let emailsToday = await readEmailCount(deps.kv, date);
  let sent = 0;
  let unreached = 0;
  const unreadable: { userId: string; resvId: string }[] = [];
  const users = orderUsers(await listUsers(deps.kv), deps.allowedEmails ?? NO_ALLOWED_EMAILS);
  for (const user of users) {
    // A failure stays in this user's turn; whatever it left undone retries next sweep.
    try {
      const { due, unreadable: skipped } = await collectDue(deps, user);
      for (const resvId of skipped) unreadable.push({ userId: user.id, resvId });
      if (due.length === 0) continue;
      if (outOfReach(deps, user)) {
        unreached++;
        continue;
      }

      // Own LINE linked → push there; everyone else → email. Same
      // markers on both routes: the channel never changes idempotency.
      const line = deps.line;
      const lineUserId = user.lineUserId;
      const viaLine = line !== undefined && lineUserId !== null;
      if (!viaLine && emailsToday >= cap) {
        // No markers → these reservations are picked up again by the first sweep
        // of the next JST day, which starts a fresh counter bucket.
        log.warn("daily email cap reached; deferring to the next JST day", {
          userId: user.id,
          date,
          cap,
          deferred: due.length,
        });
        continue;
      }

      const body = buildBody(due, deps.baseUrl);
      try {
        if (line !== undefined && lineUserId !== null) await line.push(lineUserId, body);
        else await deps.send!(user.email, subjectFor(due.length), body);
      } catch (err) {
        // Leave every marker unset so the next sweep retries the whole bundle.
        log.warn("deadline notification send failed; will retry", {
          userId: user.id,
          resvIds: due.map((d) => d.resv.id),
          channel: viaLine ? "line" : "email",
          err: String(err),
        });
        continue;
      }
      if (!viaLine) {
        emailsToday++;
        await deps.kv.set([EMAIL_QUOTA, date], emailsToday, { expireIn: EMAIL_QUOTA_TTL_MS });
      }
      for (const d of due) {
        for (const lead of d.leads) {
          await deps.kv.set(markerKey(user.id, d.resv.id, lead), { at: deps.nowMs }, {
            expireIn: NOTIFIED_TTL_MS,
          });
        }
      }
      sent++;
    } catch (err) {
      log.warn("deadline sweep skipped a user after an error", {
        userId: user.id,
        err: String(err),
      });
    }
  }
  if (unreached > 0) {
    log.warn("deadline notices are waiting: no LINE link, and no mail set up", {
      users: unreached,
    });
  }
  if (unreadable.length > 0) {
    // Ids only — the stored value is the user's own text.
    log.warn("reservations with an unreadable start were skipped", {
      count: unreadable.length,
      reservations: unreadable.slice(0, MAX_LOGGED_UNREADABLE),
    });
  }
  return sent;
}

/** Formats an instant as `MM/DD(曜)` in JST, or null when it is unreadable. */
function shortDay(value: string): string | null {
  const at = toInstantOrNull(value);
  if (at === null) return null;
  const z = at.toZonedDateTimeISO(TOKYO_OFFSET);
  return `${z.month}/${z.day}(${"日月火水木金土"[z.dayOfWeek % 7]})`;
}

const NOTICE = "web_notice";
/** One nobody could be told of goes stale: linking LINE months later must not deliver the lot. */
const NOTICE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** Queues one line to tell `userId` at the next sweep (a member's cancellation, owner 2026-12-10). */
export async function queueNotice(kv: Deno.Kv, userId: string, noticeId: string, text: string) {
  await kv.set([NOTICE, userId, noticeId], text, { expireIn: NOTICE_TTL_MS });
}

/** Sends queued notices, one message per user like proposals; deleted only after the send, so a failure retries. */
export async function sweepNotices(deps: NotifyDeps): Promise<number> {
  const log = logger("web.notify", deps.logWrite !== undefined ? { write: deps.logWrite } : {});
  const cap = deps.emailDailyCap ?? EMAIL_DAILY_CAP_DEFAULT;
  const date = tokyoDate(deps.nowMs);
  let emailsToday = await readEmailCount(deps.kv, date);
  let sent = 0;
  const nowIso = Temporal.Instant.fromEpochMilliseconds(deps.nowMs).toString();
  for (const user of await listUsers(deps.kv)) {
    try {
      const pending: { key: Deno.KvKey; text: string }[] = [];
      for await (const e of deps.kv.list<string>({ prefix: [NOTICE, user.id] })) {
        pending.push({ key: e.key, text: e.value });
      }
      if (pending.length === 0 || outOfReach(deps, user)) continue;
      const line = deps.line;
      const lineUserId = user.lineUserId;
      const viaLine = line !== undefined && lineUserId !== null;
      if (!viaLine && emailsToday >= cap) {
        log.warn("daily email cap reached; deferring notices", { userId: user.id, date, cap });
        continue;
      }
      // Past it they stay queued and go out together tomorrow.
      if (viaLine && !await mayPushExtra(deps.kv, user.id, nowIso)) continue;
      const title = "plancel: 共有している予約が変わりました";
      const body = [title, ...pending.map((p) => `・${p.text}`), "", deps.baseUrl].join("\n");
      try {
        if (line !== undefined && lineUserId !== null) await line.push(lineUserId, body);
        else await deps.send!(user.email, title, body);
      } catch (err) {
        log.warn("notice send failed; will retry", { userId: user.id, err: String(err) });
        continue;
      }
      if (!viaLine) {
        emailsToday++;
        await deps.kv.set([EMAIL_QUOTA, date], emailsToday, { expireIn: EMAIL_QUOTA_TTL_MS });
      }
      for (const p of pending) await deps.kv.delete(p.key);
      sent++;
    } catch (err) {
      // One user's failure must not stop the rest; a notice kept for the next sweep is retried.
      log.warn("notice sweep skipped a user after an error", { userId: user.id, err: String(err) });
    }
  }
  return sent;
}

/**
 * Tells each owner about proposals members left on their reservations
 * (owner 2026-11-13: how to recommend cancelling a booking someone invited you
 * to). One bundled message per owner per sweep, by the same route as the
 * deadline notice — the owner's LINE when linked, e-mail otherwise, and e-mail
 * counts against the same daily cap. A proposal is told once: `notifiedAt` is
 * stamped on it after the send, so a failed send is retried by the next sweep.
 *
 * Returns the number of MESSAGES delivered (one per owner).
 */
export async function sweepSuggestionNotifications(deps: NotifyDeps): Promise<number> {
  const log = logger(
    "web.notify",
    deps.logWrite !== undefined ? { write: deps.logWrite } : {},
  );
  const cap = deps.emailDailyCap ?? EMAIL_DAILY_CAP_DEFAULT;
  const date = tokyoDate(deps.nowMs);
  let emailsToday = await readEmailCount(deps.kv, date);
  let sent = 0;
  const nowIso = Temporal.Instant.fromEpochMilliseconds(deps.nowMs).toString();
  for (const user of await listUsers(deps.kv)) {
    try {
      const pending = (await listReservations(deps.kv, user.ledgerId)).filter((r) =>
        r.suggestion !== null && r.suggestion.notifiedAt === null &&
        (r.status === "candidate" || r.status === "confirmed") &&
        !isFinished(r, deps.nowMs) // one that waited for a LINE link past the day itself
      );
      if (pending.length === 0 || outOfReach(deps, user)) continue;
      const line = deps.line;
      const lineUserId = user.lineUserId;
      const viaLine = line !== undefined && lineUserId !== null;
      if (!viaLine && emailsToday >= cap) {
        log.warn("daily email cap reached; deferring proposals", { userId: user.id, date, cap });
        continue;
      }
      // Past it they stay queued and go out together tomorrow.
      if (viaLine && !await mayPushExtra(deps.kv, user.id, nowIso)) continue;
      const lines = pending.map((r) => {
        const s = r.suggestion!;
        const day = shortDay(r.startsAt);
        const asked = s.action === "cancel"
          ? "「キャンセルでどう？」と聞いています"
          : "「これにしよう」と伝えています";
        return `・${s.byName} さんが「${r.service}」${day ? `（${day}）` : ""}について${asked}${
          s.note ? `（理由: ${s.note}）` : ""
        }`;
      });
      const body = [
        "plancel: 共有している予約について、家族から連絡があります",
        ...lines,
        "",
        "どうするかは、台帳の「今日やること」から選べます。",
        deps.baseUrl,
      ].join("\n");
      try {
        if (line !== undefined && lineUserId !== null) await line.push(lineUserId, body);
        else await deps.send!(user.email, "plancel: 予約について家族から連絡があります", body);
      } catch (err) {
        log.warn("proposal notification send failed; will retry", {
          userId: user.id,
          resvIds: pending.map((r) => r.id),
          err: String(err),
        });
        continue;
      }
      if (!viaLine) {
        emailsToday++;
        await deps.kv.set([EMAIL_QUOTA, date], emailsToday, { expireIn: EMAIL_QUOTA_TTL_MS });
      }
      for (const r of pending) {
        await setSuggestion(
          deps.kv,
          user.ledgerId,
          r.id,
          { ...r.suggestion!, notifiedAt: nowIso },
          r.suggestion!.at,
        );
      }
      sent++;
    } catch (err) {
      log.warn("proposal sweep skipped a user after an error", {
        userId: user.id,
        err: String(err),
      });
    }
  }
  return sent;
}
