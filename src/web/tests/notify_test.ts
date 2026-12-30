import { assertEquals } from "jsr:@std/assert@^1.0.19";
import {
  type NotifyDeps,
  queueNotice,
  sweepDeadlineNotifications,
  sweepNotices,
  sweepSuggestionNotifications,
} from "../notify.ts";
import { boundaryMs, freeDeadlineMs } from "../policy.ts";
import { saveTemplate } from "../policy-template.ts";
import {
  deleteAccount,
  getOrCreateUserByEmail,
  linkLineUser,
  updateUser,
  type WebUser,
} from "../users.ts";
import { addMember } from "../sharing.ts";
import {
  confirmReservation,
  createReservation,
  setSuggestion,
  type WebPolicy,
  type WebReservation,
  type WebStatus,
} from "../store.ts";
import { setTripPeople } from "../trips.ts";
import { makeAuthIds } from "./users_test.ts";

const H = 3_600_000;
const NOW = Temporal.Instant.from("2026-08-01T00:00:00Z").epochMilliseconds;
const iso = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms).toString();

interface Sent {
  email: string;
  subject: string;
  text: string;
}

/** Quota / priority knobs — injected, never read from env by notify.ts. */
interface QuotaOpts {
  emailDailyCap?: number;
  allowedEmails?: ReadonlySet<string>;
  logWrite?: (line: string) => void;
}

function makeDeps(
  kv: Deno.Kv,
  sent: Sent[],
  nowMs = NOW,
  opts: QuotaOpts = {},
): NotifyDeps {
  return {
    kv,
    nowMs,
    baseUrl: "https://plancel.test",
    send: (email, subject, text) => {
      sent.push({ email, subject, text });
      return Promise.resolve();
    },
    ...(opts.emailDailyCap !== undefined ? { emailDailyCap: opts.emailDailyCap } : {}),
    ...(opts.allowedEmails !== undefined ? { allowedEmails: opts.allowedEmails } : {}),
    ...(opts.logWrite !== undefined ? { logWrite: opts.logWrite } : {}),
  };
}

/** True when the `boundary24` idempotency marker exists for this reservation. */
async function notified(kv: Deno.Kv, userId: string, resvId: string): Promise<boolean> {
  return (await kv.get(["web_notified", userId, resvId, "boundary24"])).value !== null;
}

const quotaAt = (kv: Deno.Kv, date: string) => kv.get(["email_quota", date]);

/** Adds the per-user LINE push route to a deps object (LINE v2 #1). */
function withLine(
  deps: NotifyDeps,
  pushed: { to: string; text: string }[],
  fail = false,
): NotifyDeps {
  return {
    ...deps,
    line: {
      push: (to, text) => {
        if (fail) return Promise.reject(new Error("line push failed"));
        pushed.push({ to, text });
        return Promise.resolve();
      },
    },
  };
}

/** Writes a reservation record straight into a ledger's KV namespace. */
async function putResv(
  kv: Deno.Kv,
  ledger: string,
  id: string,
  policy: WebPolicy,
  status: WebStatus,
  startMs: number,
): Promise<void> {
  const r: WebReservation = {
    id,
    plan: null,
    service: `svc-${id}`,
    startsAt: iso(startMs),
    endsAt: null,
    amount: 10000,
    location: null,
    notes: null,
    policyFrom: null,
    timeTentative: false,
    trip: null,
    booked: true,
    kind: null,
    from: null,
    to: null,
    bookedBy: null,
    rank: null,
    people: null,
    ref: null,
    fare: null,
    suggestion: null,
    opensAt: null,
    log: [],
    policy,
    status,
    created_at: iso(NOW),
    updated_at: iso(NOW),
    updated_by: null,
  };
  await kv.set(["web", ledger, "resv", id], r);
}

/**
 * A record whose start the ledger cannot read (issue #2). Writes now refuse
 * one, so it is put straight into KV, the way older records already sit there.
 */
async function putUnreadable(
  kv: Deno.Kv,
  ledger: string,
  id: string,
  policy: WebPolicy,
  startsAt: string,
): Promise<void> {
  await putResv(kv, ledger, id, policy, "candidate", NOW + 36 * H);
  const cur = (await kv.get<WebReservation>(["web", ledger, "resv", id])).value;
  await kv.set(["web", ledger, "resv", id], { ...cur, startsAt });
}

async function withKv(fn: (kv: Deno.Kv) => Promise<void>) {
  const kv = await Deno.openKv(":memory:");
  try {
    await fn(kv);
  } finally {
    kv.close();
  }
}

// ① a free24 reservation whose free deadline is inside the next 24h → 1 mail.
// free24 (「前日まで無料」) の無料期限は start − 24h（最後の pct==0 ステージ、
// 2026-07-25 の期限バグ修正後の正）。start = now+36h → deadline = now+12h。
Deno.test("notifies once for a free24 deadline within 24h", async () => {
  await withKv(async (kv) => {
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", makeAuthIds());
    await putResv(kv, u.ledgerId, "R1", "free24", "candidate", NOW + 36 * H);
    const sent: Sent[] = [];
    const count = await sweepDeadlineNotifications(makeDeps(kv, sent));
    assertEquals(count, 1);
    assertEquals(sent.length, 1);
    assertEquals(sent[0]?.email, "a@b.jp");
    assertEquals(sent[0]?.subject, "[plancel] 無料キャンセル期限が近づいています");
    assertEquals(sent[0]?.text.includes("svc-R1"), true);
    assertEquals(sent[0]?.text.includes("plancel で確認: https://plancel.test"), true);
  });
});

// An unreadable start (issue #2) on a policy that HAS a deadline: the sweep must
// still reach every other reservation of the same user and every later user.
Deno.test("an unreadable start does not stop the sweep for anyone else", async () => {
  await withKv(async (kv) => {
    // One ids source for both users, or they share an id. Users are swept in id
    // order, so `a` — the one holding the unreadable records — goes first.
    const ids = makeAuthIds();
    const a = await getOrCreateUserByEmail(kv, "a@b.jp", ids);
    const b = await getOrCreateUserByEmail(kv, "c@d.jp", ids);
    await putUnreadable(kv, a.ledgerId, "BAD1", "free24", "2026/10/27 19:00");
    await putUnreadable(kv, a.ledgerId, "BAD2", "staged", "10月27日 19時");
    await putResv(kv, a.ledgerId, "OK-A", "staged", "candidate", NOW + 7 * 24 * H);
    await putResv(kv, b.ledgerId, "OK-B", "free24", "confirmed", NOW + 36 * H);

    const sent: Sent[] = [];
    const logs: string[] = [];
    const count = await sweepDeadlineNotifications(
      makeDeps(kv, sent, NOW, { logWrite: (l) => logs.push(l) }),
    );

    assertEquals(count, 2);
    assertEquals(sent.map((s) => s.email).sort(), ["a@b.jp", "c@d.jp"]);
    const mailA = sent.find((s) => s.email === "a@b.jp")?.text ?? "";
    assertEquals(mailA.includes("svc-OK-A"), true);
    assertEquals(mailA.includes("svc-BAD"), false);
    assertEquals(await notified(kv, a.id, "OK-A"), true);
    assertEquals(await notified(kv, b.id, "OK-B"), true);
    assertEquals(await notified(kv, a.id, "BAD1"), false);

    // The skipped records are named once per sweep (ids only, never the value),
    // so the developer can find them in the logs.
    const warns = logs.map((l) => JSON.parse(l)).filter((l) =>
      l.msg === "reservations with an unreadable start were skipped"
    );
    assertEquals(warns.length, 1);
    assertEquals(warns[0].level, "warn");
    assertEquals(warns[0].count, 2);
    const named = warns[0].reservations as { userId: string; resvId: string }[];
    assertEquals(named.sort((x, y) => x.resvId.localeCompare(y.resvId)), [
      { userId: a.id, resvId: "BAD1" },
      { userId: a.id, resvId: "BAD2" },
    ]);
    assertEquals(logs.some((l) => l.includes("10月27日")), false);
  });
});

/** `kv`, except that listing one ledger's reservations throws. */
function failingLedger(kv: Deno.Kv, ledger: string): Deno.Kv {
  return new Proxy(kv, {
    get(target, prop) {
      if (prop === "list") {
        return (selector: Deno.KvListSelector, options?: Deno.KvListOptions) => {
          if ("prefix" in selector && selector.prefix[1] === ledger) {
            throw new Error("ledger read failed");
          }
          return target.list(selector, options);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// Whatever goes wrong inside one user's turn stays in that turn: it is logged,
// the next user is still swept, and the failed user is retried next sweep.
Deno.test("a failure inside one user's turn does not end the sweep", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const a = await getOrCreateUserByEmail(kv, "a@b.jp", ids);
    const b = await getOrCreateUserByEmail(kv, "c@d.jp", ids);
    await putResv(kv, a.ledgerId, "RA", "free24", "candidate", NOW + 36 * H);
    await putResv(kv, b.ledgerId, "RB", "free24", "candidate", NOW + 36 * H);

    const sent: Sent[] = [];
    const logs: string[] = [];
    const deps = makeDeps(kv, sent, NOW, { logWrite: (l) => logs.push(l) });
    assertEquals(
      await sweepDeadlineNotifications({ ...deps, kv: failingLedger(kv, a.ledgerId) }),
      1,
    );
    assertEquals(sent.map((s) => s.email), ["c@d.jp"]);
    const warn = logs.map((l) => JSON.parse(l)).find((l) =>
      l.msg === "deadline sweep skipped a user after an error"
    );
    assertEquals(warn?.level, "warn");
    assertEquals(warn?.userId, a.id);
    assertEquals(warn?.err, "Error: ledger read failed");

    // Nothing was marked for `a`, so the next healthy sweep delivers it.
    assertEquals(await sweepDeadlineNotifications(deps), 1);
    assertEquals(sent.map((s) => s.email), ["c@d.jp", "a@b.jp"]);
  });
});

// ② re-running the sweep sends nothing more (idempotent marker).
Deno.test("does not re-notify on a second sweep", async () => {
  await withKv(async (kv) => {
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", makeAuthIds());
    await putResv(kv, u.ledgerId, "R1", "free24", "confirmed", NOW + 36 * H);
    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 1);
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 0);
    assertEquals(sent.length, 1);

    // The marker also survives the reservation being deleted → still no re-notify.
    await kv.delete(["web", u.ledgerId, "resv", "R1"]);
    await putResv(kv, u.ledgerId, "R1", "free24", "confirmed", NOW + 36 * H);
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 0);
    assertEquals(sent.length, 1);
  });
});

// ③ far-future / past / cancelled / unknown are all out of scope.
Deno.test("skips far-future, past, cancelled and unknown-policy reservations", async () => {
  await withKv(async (kv) => {
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", makeAuthIds());
    // free24 deadline = start−24h; start = now+100h → deadline = now+76h → too far.
    await putResv(kv, u.ledgerId, "FAR", "free24", "candidate", NOW + 100 * H);
    // deadline = now−1h → past (not future).
    await putResv(kv, u.ledgerId, "PAST", "free24", "candidate", NOW + 1 * H); // deadline は過去
    // in-window shape but cancelled.
    await putResv(kv, u.ledgerId, "CANC", "free24", "cancelled", NOW + 36 * H);
    // in-window shape but policy unknown → no deadline.
    await putResv(kv, u.ledgerId, "UNK", "unknown", "candidate", NOW + 12 * H);
    // in-window shape but policy none → no paid stage.
    await putResv(kv, u.ledgerId, "NONE", "none", "candidate", NOW + 12 * H);
    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 0);
    assertEquals(sent.length, 0);
  });
});

// ④ staged deadline math matches the canonical client `freeDeadline`: the
// staged (「7日前まで無料」) の無料期限は start − 168h（最後の pct==0 ステージ）。
Deno.test("staged free deadline is start − 168h (last free stage) and notifies in-window", async () => {
  await withKv(async (kv) => {
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", makeAuthIds());
    const start = NOW + 180 * H; // deadline = start − 168h = now+12h (in window)
    assertEquals(freeDeadlineMs("staged", iso(start)), boundaryMs(start, 168));
    await putResv(kv, u.ledgerId, "S1", "staged", "to_cancel", start);
    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 1);
    assertEquals(sent.length, 1);
  });
});

// ⑤ an arbitrary (non-preset) policy is swept on ITS own boundary — the whole
// point of the 2026-07-27 model change: 「5日前まで無料」 = start − 120h.
Deno.test("notifies on a custom 5日前 policy boundary", async () => {
  await withKv(async (kv) => {
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", makeAuthIds());
    const policy = { stages: [{ h: 120, pct: 0 }, { h: 72, pct: 30 }, { h: 0, pct: 100 }] };
    const start = NOW + 132 * H; // deadline = start − 120h = now+12h (in window)
    assertEquals(freeDeadlineMs(policy, iso(start)), boundaryMs(start, 120));
    await putResv(kv, u.ledgerId, "C1", policy, "candidate", start);
    // A second reservation with the same policy but a deadline 6 days out.
    await putResv(kv, u.ledgerId, "C2", policy, "candidate", NOW + 264 * H);
    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 1);
    assertEquals(sent[0]?.text.includes("svc-C1"), true);
  });
});

// ⑥ the ::demo ledger namespace is never swept.
Deno.test("ignores the ::demo ledger", async () => {
  await withKv(async (kv) => {
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", makeAuthIds());
    await putResv(kv, `${u.ledgerId}::demo`, "D1", "free24", "candidate", NOW + 36 * H);
    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 0);
    assertEquals(sent.length, 0);
  });
});

// ⑦ a user with their OWN linked LINE account is pushed to — never mailed.
Deno.test("pushes to the ledger owner's own linked LINE account", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await getOrCreateUserByEmail(kv, "owner@b.jp", ids);
    await linkLineUser(kv, u.id, "U-owner", ids);
    await putResv(kv, u.ledgerId, "R1", "free24", "candidate", NOW + 36 * H);
    const sent: Sent[] = [];
    const pushed: { to: string; text: string }[] = [];
    const deps = withLine(makeDeps(kv, sent), pushed);
    assertEquals(await sweepDeadlineNotifications(deps), 1);
    assertEquals(sent.length, 0);
    assertEquals(pushed.length, 1);
    assertEquals(pushed[0]?.to, "U-owner");
    assertEquals(pushed[0]?.text.includes("svc-R1"), true);
    assertEquals(pushed[0]?.text.includes("plancel で確認: https://plancel.test"), true);
    // Same marker regardless of channel → no second push.
    assertEquals(await sweepDeadlineNotifications(deps), 0);
    assertEquals(pushed.length, 1);
  });
});

// ⑧ two users, one linked: each reminder goes to its own owner's channel.
Deno.test("routes per user: linked → LINE, unlinked → email, in one sweep", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const a = await getOrCreateUserByEmail(kv, "a@b.jp", ids);
    const b = await getOrCreateUserByEmail(kv, "b@b.jp", ids);
    await linkLineUser(kv, b.id, "U-b", ids);
    await putResv(kv, a.ledgerId, "RA", "free24", "candidate", NOW + 36 * H);
    await putResv(kv, b.ledgerId, "RB", "free24", "candidate", NOW + 36 * H);
    const sent: Sent[] = [];
    const pushed: { to: string; text: string }[] = [];
    assertEquals(await sweepDeadlineNotifications(withLine(makeDeps(kv, sent), pushed)), 2);
    assertEquals(sent.length, 1);
    assertEquals(sent[0]?.email, "a@b.jp");
    assertEquals(sent[0]?.text.includes("svc-RA"), true);
    assertEquals(pushed.length, 1);
    assertEquals(pushed[0]?.to, "U-b");
    assertEquals(pushed[0]?.text.includes("svc-RB"), true);
  });
});

// ⑨ no LINE channel configured at all → everyone keeps the email route.
Deno.test("keeps the email route when no LINE channel is wired", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await getOrCreateUserByEmail(kv, "other@b.jp", ids);
    await linkLineUser(kv, u.id, "U-other", ids);
    await putResv(kv, u.ledgerId, "R1", "free24", "candidate", NOW + 36 * H);
    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 1);
    assertEquals(sent.length, 1);
    assertEquals(sent[0]?.email, "other@b.jp");
  });
});

// ⑩ a failing push leaves the marker unset, so the next sweep retries.
Deno.test("retries on the next sweep when the LINE push fails", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await getOrCreateUserByEmail(kv, "owner@b.jp", ids);
    await linkLineUser(kv, u.id, "U-owner", ids);
    await putResv(kv, u.ledgerId, "R1", "free24", "candidate", NOW + 36 * H);
    const sent: Sent[] = [];
    const pushed: { to: string; text: string }[] = [];
    const base = makeDeps(kv, sent);
    assertEquals(await sweepDeadlineNotifications(withLine(base, pushed, true)), 0);
    assertEquals(sent.length, 0);
    assertEquals(pushed.length, 0);
    // Marker never written → the recovered push goes through next sweep.
    assertEquals(await sweepDeadlineNotifications(withLine(base, pushed)), 1);
    assertEquals(pushed.length, 1);
    assertEquals(pushed[0]?.to, "U-owner");
  });
});

// ---- bundling + daily email cap (owner 2026-07-27, 「知人優先で枠を使いたい」) ----

// ⑪ three reservations crossing in ONE sweep cost ONE Resend send, and every
// one of them gets its marker.
Deno.test("bundles every reservation crossing in one sweep into a single message", async () => {
  await withKv(async (kv) => {
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", makeAuthIds());
    // free24 の無料期限は「前日の終わり」。3件とも開始が 8/2(JST) なので期限は
    // 8/1 23:59 に揃い、まとめて次の24時間に入る。
    await putResv(kv, u.ledgerId, "R1", "free24", "candidate", NOW + 36 * H);
    await putResv(kv, u.ledgerId, "R2", "free24", "confirmed", NOW + 30 * H);
    await putResv(kv, u.ledgerId, "R3", "free24", "to_cancel", NOW + 24 * H);
    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 1);
    assertEquals(sent.length, 1);
    assertEquals(sent[0]?.subject, "[plancel] 無料キャンセル期限が近い予約が3件あります");
    for (const id of ["R1", "R2", "R3"]) {
      assertEquals(sent[0]?.text.includes(`svc-${id}`), true);
      assertEquals(await notified(kv, u.id, id), true);
    }
    // One bundle, not three concatenated mails: the link appears exactly once.
    assertEquals(sent[0]?.text.split("plancel で確認").length, 2);
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 0);
    assertEquals(sent.length, 1);
  });
});

// ⑫ one reservation still reads as a sentence — never 「1件あります」.
Deno.test("a single crossing reservation keeps the singular phrasing", async () => {
  await withKv(async (kv) => {
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", makeAuthIds());
    await putResv(kv, u.ledgerId, "R1", "free24", "candidate", NOW + 36 * H);
    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 1);
    assertEquals(sent[0]?.subject, "[plancel] 無料キャンセル期限が近づいています");
    assertEquals(sent[0]?.text.includes("無料キャンセル期限が近い予約があります。"), true);
    assertEquals(sent[0]?.text.includes("1件"), false);
    // free24 の最大料率は 100% → amount 10000 の期限後は ¥10,000。
    assertEquals(sent[0]?.text.includes("期限後の最大キャンセル料 ¥10,000"), true);
    assertEquals(await notified(kv, u.id, "R1"), true);
  });
});

// ⑬ a failed bundle leaves NO marker behind — a partial success must never
// drop a member of the bundle silently.
Deno.test("a failed bundled send writes no markers and retries the whole bundle", async () => {
  await withKv(async (kv) => {
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", makeAuthIds());
    await putResv(kv, u.ledgerId, "R1", "free24", "candidate", NOW + 36 * H);
    await putResv(kv, u.ledgerId, "R2", "free24", "candidate", NOW + 30 * H);
    const sent: Sent[] = [];
    const lines: string[] = [];
    const failing: NotifyDeps = {
      ...makeDeps(kv, sent, NOW, { logWrite: (l) => lines.push(l) }),
      send: () => Promise.reject(new Error("resend 429")),
    };
    assertEquals(await sweepDeadlineNotifications(failing), 0);
    assertEquals(await notified(kv, u.id, "R1"), false);
    assertEquals(await notified(kv, u.id, "R2"), false);
    assertEquals(lines.some((l) => l.includes("will retry")), true);
    // A failed send also spends none of the day's quota.
    assertEquals((await quotaAt(kv, "2026-08-01")).value, null);
    // The recovered send takes both in one message next sweep.
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 1);
    assertEquals(sent.length, 1);
    assertEquals(sent[0]?.text.includes("svc-R1"), true);
    assertEquals(sent[0]?.text.includes("svc-R2"), true);
    assertEquals(await notified(kv, u.id, "R1"), true);
    assertEquals(await notified(kv, u.id, "R2"), true);
  });
});

// ⑭ cap=1, two email users → only the first is served; the second keeps no
// marker and goes out on the first sweep of the next JST day.
// 23:00 JST → 01:00 JST の2時間だけ進める（24h 進めると期限が窓の外に出る）。
const CAP_NOW = Temporal.Instant.from("2026-08-01T14:00:00Z").epochMilliseconds;
const CAP_NEXT_JST_DAY = Temporal.Instant.from("2026-08-01T16:00:00Z").epochMilliseconds;

Deno.test("the daily email cap serves the first user and defers the rest a day", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const a = await getOrCreateUserByEmail(kv, "a@b.jp", ids);
    const b = await getOrCreateUserByEmail(kv, "b@b.jp", ids);
    // CAP_NOW は 8/1 23:00(JST)。開始を 8/2 にすると無料期限は 8/1 23:59 で、
    // ちょうど次の24時間に入る（期限は日付の変わり目に揃う）。
    await putResv(kv, a.ledgerId, "RA", "free24", "candidate", CAP_NOW + 12 * H);
    await putResv(kv, b.ledgerId, "RB", "free24", "candidate", CAP_NOW + 12 * H);
    const sent: Sent[] = [];
    const lines: string[] = [];
    const opts: QuotaOpts = { emailDailyCap: 1, logWrite: (l) => lines.push(l) };
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent, CAP_NOW, opts)), 1);
    assertEquals(sent.length, 1);
    assertEquals(sent[0]?.email, "a@b.jp");
    assertEquals(await notified(kv, a.id, "RA"), true);
    assertEquals(await notified(kv, b.id, "RB"), false);
    assertEquals(lines.some((l) => l.includes("daily email cap reached")), true);
    assertEquals((await quotaAt(kv, "2026-08-01")).value, 1);
    // Same JST day → still capped.
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent, CAP_NOW, opts)), 0);
    assertEquals(sent.length, 1);
    // Next JST day → fresh bucket. RB2 の期限は 8/2 の終わりなのでこの窓に入る。
    await putResv(kv, b.ledgerId, "RB2", "free24", "candidate", CAP_NOW + 36 * H);
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent, CAP_NEXT_JST_DAY, opts)), 1);
    assertEquals(sent.length, 2);
    assertEquals(sent[1]?.email, "b@b.jp");
    assertEquals(await notified(kv, b.id, "RB2"), true);
    // RB は上限で送れないまま日付をまたぎ、期限（8/1 の終わり）が過ぎたので二度と
    // 送られない。期限が日付の変わり目に揃う以上、上限に当たった当日分は翌日には
    // 救えない — 上限は 100通/日 なので実際に起きるのは利用者が100人を超えてから。
    assertEquals(await notified(kv, b.id, "RB"), false);
    assertEquals((await quotaAt(kv, "2026-08-02")).value, 1);
  });
});

// ⑮ 知人優先: the 保証リスト user sorts AFTER the stranger by id, and still
// takes the single available send.
Deno.test("保証リスト users are served first when the daily cap binds", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const stranger = await getOrCreateUserByEmail(kv, "stranger@b.jp", ids);
    const known = await getOrCreateUserByEmail(kv, "friend@b.jp", ids);
    assertEquals(stranger.id < known.id, true); // id order would serve the stranger
    await putResv(kv, stranger.ledgerId, "RS", "free24", "candidate", NOW + 36 * H);
    await putResv(kv, known.ledgerId, "RK", "free24", "candidate", NOW + 36 * H);
    const sent: Sent[] = [];
    const lines: string[] = [];
    const deps = makeDeps(kv, sent, NOW, {
      emailDailyCap: 1,
      allowedEmails: new Set(["friend@b.jp"]),
      logWrite: (l) => lines.push(l),
    });
    assertEquals(await sweepDeadlineNotifications(deps), 1);
    assertEquals(sent.length, 1);
    assertEquals(sent[0]?.email, "friend@b.jp");
    assertEquals(await notified(kv, known.id, "RK"), true);
    assertEquals(await notified(kv, stranger.id, "RS"), false);
  });
});

// ⑯ LINE push has its own quota: it neither consumes the email cap nor is
// blocked by an exhausted one.
Deno.test("LINE-linked users bypass the email daily cap", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const a = await getOrCreateUserByEmail(kv, "a@b.jp", ids);
    const b = await getOrCreateUserByEmail(kv, "b@b.jp", ids);
    await linkLineUser(kv, b.id, "U-b", ids);
    await putResv(kv, a.ledgerId, "RA", "free24", "candidate", NOW + 36 * H);
    await putResv(kv, b.ledgerId, "RB", "free24", "candidate", NOW + 36 * H);
    const sent: Sent[] = [];
    const pushed: { to: string; text: string }[] = [];
    // cap=1 is spent by a (id-first); b is pushed to anyway.
    const deps = withLine(makeDeps(kv, sent, NOW, { emailDailyCap: 1 }), pushed);
    assertEquals(await sweepDeadlineNotifications(deps), 2);
    assertEquals(sent.length, 1);
    assertEquals(pushed.length, 1);
    assertEquals(pushed[0]?.to, "U-b");
    assertEquals(await notified(kv, b.id, "RB"), true);
    // Only the mail was counted.
    assertEquals((await quotaAt(kv, "2026-08-01")).value, 1);
  });
});

// ⑰ 15:30Z is already 00:30 the NEXT day in JST — the counter must follow the
// Asia/Tokyo date, or a late-evening burst would keep spending yesterday's quota.
Deno.test("the email quota bucket is the Asia/Tokyo date, not the UTC date", async () => {
  await withKv(async (kv) => {
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", makeAuthIds());
    const at = Temporal.Instant.from("2026-08-01T15:30:00Z").epochMilliseconds;
    await putResv(kv, u.ledgerId, "R1", "free24", "candidate", at + 36 * H);
    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent, at)), 1);
    assertEquals((await quotaAt(kv, "2026-08-02")).value, 1);
    assertEquals((await quotaAt(kv, "2026-08-01")).value, null);
  });
});

Deno.test("a reservation that was never booked has no deadline to warn about", async () => {
  await withKv(async (kv) => {
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", makeAuthIds());
    await putResv(kv, u.ledgerId, "R1", "free24", "candidate", NOW + 36 * H);
    const cur = (await kv.get<WebReservation>(["web", u.ledgerId, "resv", "R1"])).value;
    await kv.set(["web", u.ledgerId, "resv", "R1"], { ...cur, booked: false });
    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 0);
    assertEquals(sent.length, 0);
  });
});

// ---- who is told, and how early (2026-11-12) ----

Deno.test("an earlier reminder goes to those who asked for one, once per lead", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const early = await getOrCreateUserByEmail(kv, "early@b.jp", ids);
    const plain = await getOrCreateUserByEmail(kv, "plain@b.jp", ids);
    await updateUser(kv, early.id, (u) => ({ ...u, notifyLeadDays: [1, 3] }), ids);
    // Deadline between 2 and 3 days out for both.
    await putResv(kv, early.ledgerId, "E1", "free24", "candidate", NOW + 72 * H);
    await putResv(kv, plain.ledgerId, "P1", "free24", "candidate", NOW + 72 * H);
    const deadline = freeDeadlineMs("free24", iso(NOW + 72 * H))!;

    const first: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, first)), 1);
    assertEquals(first.map((s) => s.email), ["early@b.jp"]);
    // Not again for the same lead.
    const again: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, again)), 0);

    // The day before: both hear — the early one a second time, for the 1-day lead.
    const dayBefore: Sent[] = [];
    await sweepDeadlineNotifications(makeDeps(kv, dayBefore, deadline - 12 * H));
    assertEquals(dayBefore.map((s) => s.email).sort(), ["early@b.jp", "plain@b.jp"]);
    const done: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, done, deadline - 11 * H)), 0);
  });
});

Deno.test("a reservation first seen close to its deadline is announced once, not once per lead", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await getOrCreateUserByEmail(kv, "a@b.jp", ids);
    await updateUser(kv, u.id, (x) => ({ ...x, notifyLeadDays: [1, 3, 7] }), ids);
    await putResv(kv, u.ledgerId, "R1", "free24", "candidate", NOW + 36 * H);
    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 1);
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent, NOW + H)), 0);
    assertEquals(sent.length, 1);
  });
});

Deno.test("someone a reservation is shared with is told too, unless they turned it off", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const owner = await getOrCreateUserByEmail(kv, "mom@b.jp", ids);
    await updateUser(kv, owner.id, (u) => ({ ...u, displayName: "母" }), ids);
    const member = await getOrCreateUserByEmail(kv, "me@b.jp", ids);
    const quiet = await getOrCreateUserByEmail(kv, "quiet@b.jp", ids);
    await updateUser(kv, quiet.id, (u) => ({ ...u, notifyShared: false }), ids);
    await putResv(kv, owner.ledgerId, "R1", "free24", "confirmed", NOW + 36 * H);
    await addMember(kv, owner.id, "R1", member.id, ids);
    await addMember(kv, owner.id, "R1", quiet.id, ids);

    const sent: Sent[] = [];
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, sent)), 2);
    assertEquals(sent.map((s) => s.email).sort(), ["me@b.jp", "mom@b.jp"]);
    const mine = sent.find((s) => s.email === "me@b.jp")!;
    // Whose it is, so the reader knows whom to ask.
    assertEquals(mine.text.includes("共有: 母"), true);
    assertEquals(sent.find((s) => s.email === "mom@b.jp")!.text.includes("共有:"), false);
    // Once each.
    assertEquals(await sweepDeadlineNotifications(makeDeps(kv, [], NOW + H)), 0);
  });
});

Deno.test("proposals: the owner is told once, by LINE when linked, and the next sweep is quiet", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const ids = makeAuthIds();
    const mom = await getOrCreateUserByEmail(kv, "mom@x.jp", ids);
    await putResv(kv, mom.ledgerId, "R1", "free24", "candidate", NOW + 30 * 24 * H);
    await putResv(kv, mom.ledgerId, "R2", "free24", "cancelled", NOW + 30 * 24 * H);
    for (const id of ["R1", "R2"]) {
      await setSuggestion(kv, mom.ledgerId, id, {
        action: "cancel",
        byUserId: "ME",
        byName: "@toriforiumu",
        at: iso(NOW),
        notifiedAt: null,
        note: null,
      });
    }
    const sent: Sent[] = [];
    assertEquals(await sweepSuggestionNotifications(makeDeps(kv, sent)), 1);
    // Only the live one is told; a cancelled one has nothing left to decide.
    assertEquals(sent.length, 1);
    assertEquals(sent[0]!.email, "mom@x.jp");
    assertEquals(sent[0]!.text.includes("@toriforiumu さんが「svc-R1」"), true);
    assertEquals(sent[0]!.text.includes("svc-R2"), false);
    assertEquals(await sweepSuggestionNotifications(makeDeps(kv, sent)), 0);
    assertEquals(sent.length, 1);

    // Linked to LINE: pushed there instead of mailed.
    await linkLineUser(kv, mom.id, "U-mom", ids);
    await setSuggestion(kv, mom.ledgerId, "R1", {
      action: "confirm",
      byUserId: "ME",
      byName: "@toriforiumu",
      at: iso(NOW),
      notifiedAt: null,
      note: null,
    });
    const pushed: { to: string; text: string }[] = [];
    assertEquals(await sweepSuggestionNotifications(withLine(makeDeps(kv, sent), pushed)), 1);
    assertEquals([pushed.length, pushed[0]?.to, sent.length], [1, "U-mom", 1]);
    assertEquals(pushed[0]!.text.includes("「これにしよう」と伝えています"), true);
  } finally {
    kv.close();
  }
});

Deno.test("notices: one bundled message per user, sent once, retried after a failed send", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const ids = makeAuthIds();
    const a = await getOrCreateUserByEmail(kv, "a@x.jp", ids);
    await linkLineUser(kv, a.id, "U-a", ids);
    await queueNotice(kv, a.id, "01", "母 さんが「宿」（2026/12/19）をキャンセルしました");
    await queueNotice(kv, a.id, "02", "母 さんが「車」（2026/12/19）をキャンセルしました");
    assertEquals(await sweepNotices(withLine(makeDeps(kv, []), [], true)), 0);
    const pushed: { to: string; text: string }[] = [];
    assertEquals(await sweepNotices(withLine(makeDeps(kv, []), pushed)), 1);
    assertEquals(pushed.map((p) => p.to), ["U-a"]);
    assertEquals(pushed[0]!.text.includes("「宿」") && pushed[0]!.text.includes("「車」"), true);
    assertEquals(await sweepNotices(withLine(makeDeps(kv, []), pushed)), 0);
  } finally {
    kv.close();
  }
});

// A server without mail cannot tell someone who has no LINE. Marking it told would lose the notice for good.
Deno.test("no mail set up: an unlinked user's notices wait, and go out once they link LINE", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await getOrCreateUserByEmail(kv, "mom@x.jp", ids);
    await putResv(kv, u.ledgerId, "R1", "free24", "candidate", NOW + 36 * H);
    await setSuggestion(kv, u.ledgerId, "R1", {
      action: "cancel",
      byUserId: "ME",
      byName: "@toriforiumu",
      at: iso(NOW),
      notifiedAt: null,
      note: null,
    });
    // Asked about a booking that is over by the time LINE is linked: nothing left to decide.
    await putResv(kv, u.ledgerId, "OLD", "free24", "confirmed", NOW - 72 * H);
    await setSuggestion(kv, u.ledgerId, "OLD", {
      action: "cancel",
      byUserId: "ME",
      byName: "@toriforiumu",
      at: iso(NOW - 90 * H),
      notifiedAt: null,
      note: null,
    });
    await queueNotice(kv, u.id, "01", "母 さんが「宿」（2026/12/19）をキャンセルしました");
    const pushed: { to: string; text: string }[] = [];
    const deps = withLine({ ...makeDeps(kv, []), send: null }, pushed);
    const sweepAll = async () => [
      await sweepDeadlineNotifications(deps),
      await sweepNotices(deps),
      await sweepSuggestionNotifications(deps),
    ];
    assertEquals(await sweepAll(), [0, 0, 0]);
    await linkLineUser(kv, u.id, "U-mom", ids);
    assertEquals(await sweepAll(), [1, 1, 1]);
    assertEquals(pushed.map((p) => p.to), ["U-mom", "U-mom", "U-mom"]);
    assertEquals(pushed[2]!.text.includes("svc-R1") && !pushed[2]!.text.includes("svc-OLD"), true);
    assertEquals(await sweepAll(), [0, 0, 0]);
  });
});

// 退会 says it deletes every record: what is kept beside the reservations counts too.
Deno.test("退会 leaves nothing stored for that person, and everybody else's as it was", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const gone = await getOrCreateUserByEmail(kv, "gone@x.jp", ids);
    const stays = await getOrCreateUserByEmail(kv, "stays@x.jp", ids);
    for (const u of [gone, stays]) {
      for (const ledger of [u.ledgerId, `${u.ledgerId}::demo`]) {
        const { id } = await createReservation(kv, ledger, {
          plan: "宿の候補",
          service: "宿A",
          startsAt: iso(NOW + 36 * H),
          endsAt: null,
          amount: null,
          location: null,
          policy: "free24",
          confirmed: false,
        }, ids);
        await confirmReservation(kv, ledger, id, ids);
        await setTripPeople(kv, ledger, "沖縄", 4, ids.nowIso());
        await saveTemplate(kv, ledger, "宿A", "free24", ids);
      }
      await queueNotice(kv, u.id, "01", "「宿」をキャンセルしました");
    }
    await sweepDeadlineNotifications(makeDeps(kv, []));
    const storedFor = async (u: WebUser) => {
      const own: unknown[] = [u.id, u.ledgerId, `${u.ledgerId}::demo`];
      const all = await Array.fromAsync(kv.list({ prefix: [] }));
      return all.filter((e) => own.includes(e.value) || e.key.some((part) => own.includes(part)))
        .map((e) => e.key);
    };
    const kept = await storedFor(stays);
    await deleteAccount(kv, gone.id, ids);
    assertEquals(await storedFor(gone), []);
    assertEquals(await storedFor(stays), kept);
  });
});

// LINE's free 200 a month carry everybody's deadlines, so nothing else may use them up.
Deno.test("notices and proposals: LINE carries three a day per person, the rest wait for tomorrow", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const ids = makeAuthIds();
    const a = await getOrCreateUserByEmail(kv, "a@x.jp", ids);
    await linkLineUser(kv, a.id, "U-a", ids);
    await putResv(kv, a.ledgerId, "R1", "free24", "candidate", NOW + 30 * 24 * H);
    const pushed: { to: string; text: string }[] = [];
    const sweep = async (at: number) => {
      const deps = withLine(makeDeps(kv, [], at), pushed);
      return await sweepNotices(deps) + await sweepSuggestionNotifications(deps);
    };
    for (let i = 0; i < 6; i++) {
      await queueNotice(kv, a.id, `${i}`, `${i} 件目`);
      await setSuggestion(kv, a.ledgerId, "R1", {
        action: "cancel",
        byUserId: "ME",
        byName: "@toriforiumu",
        at: iso(NOW),
        notifiedAt: null,
        note: null,
      });
      await sweep(NOW + i * 60_000);
    }
    assertEquals(pushed.length, 3);
    assertEquals(await sweep(NOW + 24 * H), 2);
    assertEquals(pushed[3]!.text.includes("5 件目"), true);
  } finally {
    kv.close();
  }
});

Deno.test("notices: one user's failure does not stop the next user", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const ids = makeAuthIds();
    const a = await getOrCreateUserByEmail(kv, "a@x.jp", ids);
    const b = await getOrCreateUserByEmail(kv, "b@x.jp", ids);
    await queueNotice(kv, a.id, "01", "A の通知");
    await queueNotice(kv, b.id, "01", "B の通知");
    const broken = new Proxy(kv, {
      get(t, p) {
        if (p === "list") {
          return (sel: { prefix?: Deno.KvKey }, o?: Deno.KvListOptions) => {
            if (sel.prefix?.[1] === a.id) throw new Error("kv list failed");
            return t.list(sel as Deno.KvListSelector, o);
          };
        }
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const sent: Sent[] = [];
    assertEquals(await sweepNotices(makeDeps(broken, sent)), 1);
    assertEquals(sent.map((s) => s.email), ["b@x.jp"]);
  } finally {
    kv.close();
  }
});
