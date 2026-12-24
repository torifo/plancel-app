import { assertEquals, assertStringIncludes } from "jsr:@std/assert@^1.0.19";
import {
  handleAdminReportsApi,
  handleBeaconApi,
  handleReportsApi,
  isAdminReportsPath,
  isBeaconPath,
  isReportsPath,
  listReports,
  recordSystemReport,
  REPORT_DAILY_CAP,
  reportPushText,
  type ReportsDeps,
  WISH_PUSH_DAILY_CAP,
  WISH_PUSH_PER_PERSON,
} from "../reports.ts";
import { getOrCreateUserByEmail, type WebUser } from "../users.ts";
import { makeAuthIds } from "./users_test.ts";

async function withKv(fn: (kv: Deno.Kv) => Promise<void>) {
  const kv = await Deno.openKv(":memory:");
  try {
    await fn(kv);
  } finally {
    kv.close();
  }
}

function makeDeps(kv: Deno.Kv, lines: string[] = []): ReportsDeps {
  let n = 0;
  return {
    kv,
    ids: {
      // Zero-padded so KV's byte order is the report order.
      ulid: () => `REP${String(++n).padStart(23, "0")}`,
      nowIso: () => "2026-08-20T06:00:00.000Z",
    },
    adminEmails: new Set(["dev@a.jp"]),
    logWrite: (line) => lines.push(line),
  };
}

const post = (body: unknown) =>
  new Request("http://localhost/api/reports", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const adminGet = (query = "") =>
  new Request(`http://localhost/api/admin/reports${query}`, { method: "GET" });

const user = (kv: Deno.Kv, email: string): Promise<WebUser> =>
  getOrCreateUserByEmail(kv, email, makeAuthIds());

Deno.test("reports: paths", () => {
  assertEquals(isReportsPath("/api/reports"), true);
  assertEquals(isReportsPath("/api/reports/x"), false);
  assertEquals(isAdminReportsPath("/api/admin/reports"), true);
  assertEquals(isAdminReportsPath("/api/reports"), false);
});

Deno.test("reports: an error report is stored with note and sample masked again", async () => {
  await withKv(async (kv) => {
    const lines: string[] = [];
    const deps = makeDeps(kv, lines);
    const u = await user(kv, "mom@b.jp");

    const res = await handleReportsApi(
      post({
        kind: "error",
        action: "読み取りに進めませんでした。",
        code: "unavailable",
        path: "/api/parse",
        build: "e1t9q8x8tgja",
        note: "予約を貼ったら出た。連絡先は 090-1234-5678",
        sample: "【ご予約確認】鮨さいとう 8/15 19:00 お電話 03-1234-5678 mail@example.com",
      }),
      deps,
      { user: u, ledger: u.ledgerId },
    );
    assertEquals(res.status, 201);
    const { id } = await res.json() as { id: string };

    const [stored] = await listReports(kv);
    assertEquals(stored?.id, id);
    assertEquals(stored?.kind, "error");
    assertEquals(stored?.userId, u.id);
    assertEquals(stored?.code, "unavailable");
    assertEquals(stored?.build, "e1t9q8x8tgja");
    // The browser is not trusted to have masked anything.
    assertEquals(stored?.note?.includes("090-1234-5678"), false);
    assertEquals(stored?.sample?.includes("03-1234-5678"), false);
    assertEquals(stored?.sample?.includes("mail@example.com"), false);
    assertStringIncludes(stored?.sample ?? "", "鮨さいとう");

    // The log says where, never what was typed.
    const record = JSON.parse(lines[0]!) as { msg: string; code: string; note?: unknown };
    assertEquals(record.msg, "report received");
    assertEquals(record.code, "unavailable");
    assertEquals(record.note, undefined);
  });
});

Deno.test("reports: a note typed afterwards refers to the earlier report", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const u = await user(kv, "mom@b.jp");
    const who = { user: u, ledger: u.ledgerId };
    const first = await handleReportsApi(post({ kind: "error", code: "unavailable" }), deps, who);
    const { id } = await first.json() as { id: string };
    const note = await handleReportsApi(
      post({ kind: "error", ref: id, note: "貼り付けたら出た" }),
      deps,
      who,
    );
    assertEquals(note.status, 201);
    const [latest, original] = await listReports(kv);
    assertEquals(latest?.ref, id);
    assertEquals(latest?.note, "貼り付けたら出た");
    assertEquals(original?.ref, null);
  });
});

Deno.test("reports: a browser cannot file a system report", async () => {
  await withKv(async (kv) => {
    const u = await user(kv, "mom@b.jp");
    const res = await handleReportsApi(
      post({ kind: "system", code: "x" }),
      makeDeps(kv),
      { user: u, ledger: u.ledgerId },
    );
    assertEquals(res.status, 400);
    assertEquals(await listReports(kv), []);
  });
});

Deno.test("reports: a wish from the help page is kind request", async () => {
  await withKv(async (kv) => {
    const u = await user(kv, "mom@b.jp");
    const res = await handleReportsApi(
      post({ kind: "request", view: "help", note: "終了した予約も一覧に残してほしい" }),
      makeDeps(kv),
      { user: u, ledger: u.ledgerId },
    );
    assertEquals(res.status, 201);
    const [stored] = await listReports(kv);
    assertEquals(stored?.kind, "request");
    assertEquals(stored?.note, "終了した予約も一覧に残してほしい");
  });
});

/** The wish push is not awaited by the handler, so tests wait for its log line. */
async function logged(lines: string[], msg: string, times = 1) {
  for (let i = 0; i < 200; i++) {
    if (lines.filter((l) => l.includes(msg)).length >= times) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`never logged: ${msg}`);
}

Deno.test("reports: a wish is pushed, an error is not, and one person cannot use up the day's pushes", async () => {
  await withKv(async (kv) => {
    const lines: string[] = [];
    const pushed: string[] = [];
    const deps: ReportsDeps = {
      ...makeDeps(kv, lines),
      notify: (r) => {
        pushed.push(`${r.kind}:${r.note}`);
        return Promise.resolve(1);
      },
    };
    const ids = makeAuthIds();
    const file = async (email: string, body: unknown) => {
      const u = await getOrCreateUserByEmail(kv, email, ids);
      return (await handleReportsApi(post(body), deps, { user: u, ledger: u.ledgerId })).status;
    };
    await file("mom@b.jp", { kind: "error", note: "動かない" });
    for (let i = 1; i <= WISH_PUSH_PER_PERSON + 2; i++) {
      assertEquals(await file("mom@b.jp", { kind: "request", note: `mom${i}` }), 201);
      if (i <= WISH_PUSH_PER_PERSON) await logged(lines, '"wish pushed"', i);
      else await logged(lines, "wish push cap reached", i - WISH_PUSH_PER_PERSON);
    }
    assertEquals(pushed, ["request:mom1", "request:mom2"]);

    // The rest of the day's pushes are still there for the others — up to everyone's cap.
    for (let i = WISH_PUSH_PER_PERSON + 1; i <= WISH_PUSH_DAILY_CAP; i++) {
      await file(`p${i}@b.jp`, { kind: "request", note: `p${i}` });
      await logged(lines, '"wish pushed"', i);
    }
    assertEquals(await file("late@b.jp", { kind: "request", note: "late" }), 201);
    await logged(lines, "wish push cap reached", 3);
    assertEquals(pushed.length, WISH_PUSH_DAILY_CAP);
    // Past either cap a wish is still stored.
    assertEquals((await listReports(kv, "request")).length, WISH_PUSH_DAILY_CAP + 3);
  });
});

Deno.test("reports: a wish is stored and answered 201 even when the push fails", async () => {
  await withKv(async (kv) => {
    const u = await user(kv, "mom@b.jp");
    const lines: string[] = [];
    const deps: ReportsDeps = {
      ...makeDeps(kv, lines),
      notify: () => Promise.reject(new Error("line down")),
    };
    const res = await handleReportsApi(
      post({ kind: "request", view: "profile", note: "ひみつの中身" }),
      deps,
      { user: u, ledger: u.ledgerId },
    );
    assertEquals(res.status, 201);
    await logged(lines, "wish push failed");
    assertEquals((await listReports(kv)).length, 1);
    assertEquals(lines.some((l) => l.includes("ひみつの中身")), false);
  });
});

Deno.test("reports: the pushed text says who wrote a wish, and a fault keeps its code", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const fault = await recordSystemReport(deps, { code: "boot", path: "/", detail: "died" });
    assertEquals(
      reportPushText(fault, null),
      "⚠ plancel: boot\n場所: /\ndied\nマイページ →「届いた報告」に全文があります。",
    );
    const wish = { ...fault, kind: "request" as const, note: "大きい字がいい" };
    assertEquals(
      reportPushText(wish, "母"),
      "plancel: 母 からご意見・ご要望が届きました。\n大きい字がいい\nマイページ →「届いた報告」でも読めます。",
    );
    assertStringIncludes(reportPushText(wish, null), "plancel: ご意見・ご要望が届きました。");
  });
});

Deno.test("reports: bad bodies and wrong methods are refused", async () => {
  await withKv(async (kv) => {
    const u = await user(kv, "mom@b.jp");
    const who = { user: u, ledger: u.ledgerId };
    const deps = makeDeps(kv);
    assertEquals(
      (await handleReportsApi(new Request("http://localhost/api/reports"), deps, who)).status,
      405,
    );
    assertEquals(
      (await handleReportsApi(
        new Request("http://localhost/api/reports", { method: "POST", body: "{" }),
        deps,
        who,
      )).status,
      400,
    );
    assertEquals((await handleReportsApi(post({ kind: "oops" }), deps, who)).status, 400);
    assertEquals((await handleReportsApi(post({}), deps, who)).status, 400);
  });
});

Deno.test("reports: the daily cap stops a browser stuck in a loop", async () => {
  await withKv(async (kv) => {
    const lines: string[] = [];
    const deps = makeDeps(kv, lines);
    const u = await user(kv, "mom@b.jp");
    const who = { user: u, ledger: u.ledgerId };
    for (let i = 0; i < REPORT_DAILY_CAP; i += 1) {
      assertEquals(
        (await handleReportsApi(post({ kind: "error", code: "x" }), deps, who)).status,
        201,
      );
    }
    const over = await handleReportsApi(post({ kind: "error", code: "x" }), deps, who);
    assertEquals(over.status, 429);
    assertEquals((await over.json() as { error: string }).error, "rate limited");
    assertEquals((await listReports(kv)).length, REPORT_DAILY_CAP);
    assertEquals(
      lines.some((l) => (JSON.parse(l) as { msg: string }).msg === "report cap reached; dropped"),
      true,
    );
  });
});

Deno.test("reports: a caller without a user or ledger is not accepted", async () => {
  await withKv(async (kv) => {
    const res = await handleReportsApi(post({ kind: "error" }), makeDeps(kv), {
      user: null,
      ledger: null,
    });
    assertEquals(res.status, 401);
  });
});

Deno.test("reports: the app's own faults are kind system, with no person and no cap", async () => {
  await withKv(async (kv) => {
    const lines: string[] = [];
    const deps = makeDeps(kv, lines);
    const r = await recordSystemReport(deps, {
      code: "provider_unavailable",
      detail: "groq http 404: model_not_found",
      path: "canary",
    });
    assertEquals(r.kind, "system");
    assertEquals(r.userId, null);
    const [stored] = await listReports(kv);
    assertEquals(stored?.id, r.id);
    assertEquals(stored?.note, "groq http 404: model_not_found");
    const record = JSON.parse(lines[0]!) as { level: string; msg: string };
    assertEquals(record.level, "error");
    assertEquals(record.msg, "system fault recorded");
  });
});

Deno.test("reports: only an admin email may read the list, newest first", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const mom = await user(kv, "mom@b.jp");
    const dev = await user(kv, "Dev@A.jp"); // case must not matter
    const who = { user: mom, ledger: mom.ledgerId };
    await handleReportsApi(post({ kind: "error", code: "first" }), deps, who);
    await handleReportsApi(post({ kind: "request", note: "second" }), deps, who);
    await recordSystemReport(deps, { code: "third" });

    const denied = await handleAdminReportsApi(adminGet(), deps, who);
    assertEquals(denied.status, 403);
    const anon = await handleAdminReportsApi(adminGet(), deps, { user: null, ledger: "t" });
    assertEquals(anon.status, 403);

    const ok = await handleAdminReportsApi(adminGet(), deps, { user: dev, ledger: dev.ledgerId });
    assertEquals(ok.status, 200);
    const { reports } = await ok.json() as { reports: { code: string | null; kind: string }[] };
    assertEquals(reports.map((r) => r.kind), ["system", "request", "error"]);

    const only = await handleAdminReportsApi(adminGet("?kind=request"), deps, {
      user: dev,
      ledger: dev.ledgerId,
    });
    const filtered = await only.json() as { reports: { kind: string }[] };
    assertEquals(filtered.reports.map((r) => r.kind), ["request"]);

    const wrongMethod = await handleAdminReportsApi(
      new Request("http://localhost/api/admin/reports", { method: "POST" }),
      deps,
      { user: dev, ledger: dev.ledgerId },
    );
    assertEquals(wrongMethod.status, 405);
  });
});

// ---- what reaches the developer without a page or a login (2026-09-14) ----

const beacon = (body: unknown) =>
  new Request("http://localhost/api/beacon", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

Deno.test("beacon: a page that failed to boot is stored as a system fault, without login", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const res = await handleBeaconApi(
      beacon({
        message: "Cannot access 'q' before initialization",
        where: "https://plancel-app.torifo.deno.net/:2774:5",
        stack: "ReferenceError: ...",
        ua: "Mozilla/5.0 (iPhone)",
      }),
      deps,
    );
    assertEquals(res.status, 201);
    const [stored] = await listReports(kv);
    assertEquals(stored?.kind, "system");
    assertEquals(stored?.code, "boot");
    assertEquals(stored?.userId, null);
    assertStringIncludes(stored?.note ?? "", "Cannot access 'q'");
    assertStringIncludes(stored?.note ?? "", ":2774:5");
    assertEquals(stored?.ua, "Mozilla/5.0 (iPhone)");
    assertEquals(isBeaconPath("/api/beacon"), true);
  });
});

Deno.test("beacon: the same failure from many phones is one report a day", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const same = { message: "boom", where: "/:1:1" };
    assertEquals((await handleBeaconApi(beacon(same), deps)).status, 201);
    assertEquals((await handleBeaconApi(beacon(same), deps)).status, 202);
    assertEquals((await handleBeaconApi(beacon({ ...same, ua: "other" }), deps)).status, 202);
    // A different place is a different fault.
    assertEquals(
      (await handleBeaconApi(beacon({ message: "boom", where: "/:2:2" }), deps)).status,
      201,
    );
    assertEquals((await listReports(kv)).length, 2);
  });
});

Deno.test("beacon: shapes it does not know are refused, and nothing is stored", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    assertEquals((await handleBeaconApi(beacon({}), deps)).status, 400);
    assertEquals((await handleBeaconApi(beacon({ message: "x".repeat(301) }), deps)).status, 400);
    assertEquals(
      (await handleBeaconApi(new Request("http://localhost/api/beacon"), deps)).status,
      405,
    );
    assertEquals(await listReports(kv), []);
  });
});

Deno.test("beacon: a body past a few KB is refused before it is parsed", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const res = await handleBeaconApi(beacon({ message: "boom", pad: "x".repeat(20_000) }), deps);
    assertEquals(res.status, 413);
    assertEquals(await listReports(kv), []);
    // The most the page itself ever sends still fits.
    const full = {
      message: "起".repeat(300),
      where: "w".repeat(200),
      stack: "動".repeat(1500),
      ua: "u".repeat(300),
    };
    assertEquals((await handleBeaconApi(beacon(full), deps)).status, 201);
  });
});

Deno.test("beacon: repeats of one failure do not use up the day's count for a new one", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    for (let i = 0; i < 250; i++) await handleBeaconApi(beacon({ message: "same" }), deps);
    assertEquals((await handleBeaconApi(beacon({ message: "new" }), deps)).status, 201);
    assertEquals((await listReports(kv)).length, 2);
  });
});

Deno.test("beacon: different failures stop being stored at the daily ceiling", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const statuses: number[] = [];
    for (let i = 0; i < 230; i += 10) {
      statuses.push(
        ...await Promise.all(Array.from({ length: 10 }, async (_, j) => {
          const body = beacon({ message: `failure ${i + j}` });
          return (await handleBeaconApi(body, deps)).status;
        })),
      );
    }
    assertEquals(statuses.filter((status) => status === 201).length, 200);
  });
});

Deno.test("system reports: a fault is pushed once a day per code, and a failing push is swallowed", async () => {
  await withKv(async (kv) => {
    const lines: string[] = [];
    const pushed: string[] = [];
    let fail = false;
    const deps: ReportsDeps = {
      ...makeDeps(kv, lines),
      notify: (r) => {
        if (fail) return Promise.reject(new Error("line down"));
        pushed.push(r.code ?? "");
        return Promise.resolve(1);
      },
    };
    await recordSystemReport(deps, { code: "provider_unavailable", detail: "groq 404" });
    await recordSystemReport(deps, { code: "provider_unavailable", detail: "groq 404 again" });
    await recordSystemReport(deps, { code: "boot", detail: "page died" });
    assertEquals(pushed, ["provider_unavailable", "boot"]);
    assertEquals((await listReports(kv)).length, 3);

    fail = true;
    await recordSystemReport(deps, { code: "canary_other", detail: "x" });
    assertEquals((await listReports(kv)).length, 4);
    assertEquals(
      lines.some((l) => (JSON.parse(l) as { msg: string }).msg === "system fault push failed"),
      true,
    );
  });
});

Deno.test("system reports: without a notify channel nothing is pushed and nothing breaks", async () => {
  await withKv(async (kv) => {
    const r = await recordSystemReport(makeDeps(kv), { code: "x" });
    assertEquals(r.kind, "system");
  });
});

Deno.test("system reports: a channel that reaches nobody is logged as a warning, not a success", async () => {
  await withKv(async (kv) => {
    const lines: string[] = [];
    const deps: ReportsDeps = { ...makeDeps(kv, lines), notify: () => Promise.resolve(0) };
    await recordSystemReport(deps, { code: "boot", detail: "x" });
    const msgs = lines.map((l) => (JSON.parse(l) as { msg: string; level: string }));
    assertEquals(
      msgs.some((m) => m.msg.startsWith("system fault pushed to nobody") && m.level === "warn"),
      true,
    );
    assertEquals(msgs.some((m) => m.msg === "system fault pushed"), false);
  });
});

Deno.test("beacon: however many ways the page fails to boot, the admins are told once a day", async () => {
  await withKv(async (kv) => {
    const pushed: string[] = [];
    const deps: ReportsDeps = {
      ...makeDeps(kv),
      notify: (r) => {
        pushed.push(r.note ?? "");
        return Promise.resolve(1);
      },
    };
    await handleBeaconApi(beacon({ message: "first failure", where: "/:1:1" }), deps);
    await handleBeaconApi(beacon({ message: "second failure", where: "/:9:9" }), deps);
    assertEquals(pushed.length, 1);
    assertStringIncludes(pushed[0]!, "first failure");
    // Each one is still in the list.
    assertEquals((await listReports(kv, "system")).length, 2);
  });
});
