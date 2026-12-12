import { assertEquals, assertStringIncludes } from "jsr:@std/assert@^1.0.19";
import { handleWebApi, isApiPath } from "../api.ts";
import type { WebIds } from "../store.ts";

function makeIds(): WebIds {
  let n = 0;
  return { newId: () => `R${++n}`, nowIso: () => "2026-07-16T00:00:00.000Z" };
}

const BASE = "/api/reservations";
function reqOf(method: string, path: string, token: string | null, body?: unknown): Request {
  const headers: Record<string, string> = {};
  if (token !== null) headers["x-plancel-token"] = token;
  return new Request(`http://localhost${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function withKv(fn: (kv: Deno.Kv) => Promise<void>) {
  const kv = await Deno.openKv(":memory:");
  try {
    await fn(kv);
  } finally {
    kv.close();
  }
}

Deno.test("isApiPath matches the routes handleWebApi serves only", () => {
  assertEquals(isApiPath("/api/reservations"), true);
  assertEquals(isApiPath("/api/reservations/R1/confirm"), true);
  assertEquals(isApiPath("/api/policy-templates"), true);
  assertEquals(isApiPath("/api/policy-templates/lookup"), true);
  assertEquals(isApiPath("/api/parse"), false);
  assertEquals(isApiPath("/"), false);
  assertEquals(isApiPath("/healthz"), false);
});

Deno.test("web api: missing token -> 400", async () => {
  await withKv(async (kv) => {
    const res = await handleWebApi(kv, reqOf("GET", "/api/reservations", null), makeIds());
    assertEquals(res.status, 400);
  });
});

Deno.test("web api: create then list is scoped to the token", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const create = await handleWebApi(
      kv,
      reqOf("POST", "/api/reservations", "tok-A", {
        service: "〇〇",
        startsAt: "2026-08-01T19:00:00+09:00",
        amount: 8000,
        policy: "free24",
      }),
      ids,
    );
    assertEquals(create.status, 201);

    const listA = await (await handleWebApi(kv, reqOf("GET", "/api/reservations", "tok-A"), ids))
      .json();
    assertEquals(listA.reservations.length, 1);
    assertEquals(listA.reservations[0].service, "〇〇");
    assertEquals(listA.reservations[0].status, "candidate");

    // Different token sees nothing (per-user isolation).
    const listB = await (await handleWebApi(kv, reqOf("GET", "/api/reservations", "tok-B"), ids))
      .json();
    assertEquals(listB.reservations.length, 0);
  });
});

// 任意段階のキャンセル規定（オーナー 2026-07-27: 5日前も選べること）が
// create / patch を素通りし、正規形で保存されること。
Deno.test("web api: create and patch accept an arbitrary policy stage table", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const fiveDay = { stages: [{ h: 120, pct: 0 }, { h: 72, pct: 30 }, { h: 0, pct: 100 }] };
    const create = await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        service: "翠嶺館",
        startsAt: "2026-08-20T15:00:00+09:00",
        amount: 40000,
        policy: fiveDay,
      }),
      ids,
    );
    assertEquals(create.status, 201);
    const r = (await create.json()).reservation;
    assertEquals(r.policy, fiveDay);

    // Unsorted input comes back canonical (h descending, one stage per h).
    const patched = await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${r.id}`, "t", {
        policy: { stages: [{ h: 0, pct: 100 }, { h: 240, pct: 0 }] },
      }),
      ids,
    );
    assertEquals(patched.status, 200);
    assertEquals((await patched.json()).reservation.policy, {
      stages: [{ h: 240, pct: 0 }, { h: 0, pct: 100 }],
    });
  });
});

Deno.test("web api: a malformed policy is rejected with 400", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const base = { service: "宿", startsAt: "2026-08-20T15:00:00+09:00" };
    // No 当日 (h=0) stage: the model refuses to guess the closing rate.
    const bad = await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", { ...base, policy: { stages: [{ h: 120, pct: 0 }] } }),
      ids,
    );
    assertEquals(bad.status, 400);
    assertEquals((await bad.json()).error, "invalid");

    const created = await handleWebApi(kv, reqOf("POST", BASE, "t", base), ids);
    const id = (await created.json()).reservation.id;
    const badPatch = await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${id}`, "t", { policy: { stages: [{ h: 0, pct: 130 }] } }),
      ids,
    );
    assertEquals(badPatch.status, 400);
  });
});

Deno.test("web api: confirm settles siblings in the same plan -> to_cancel", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const mk = (service: string) =>
      handleWebApi(
        kv,
        reqOf("POST", "/api/reservations", "t", {
          plan: "8月の宿",
          service,
          startsAt: "2026-08-20T15:00:00+09:00",
          policy: "unknown",
        }),
        ids,
      );
    const a = (await (await mk("宿A")).json()).reservation;
    await mk("宿B");

    const confirmed =
      (await (await handleWebApi(kv, reqOf("POST", `${BASE}/${a.id}/confirm`, "t"), ids)).json())
        .reservation;
    assertEquals(confirmed.status, "confirmed");

    const list =
      (await (await handleWebApi(kv, reqOf("GET", "/api/reservations", "t"), ids)).json())
        .reservations;
    const b = list.find((r: { service: string }) => r.service === "宿B");
    assertEquals(b.status, "to_cancel");
  });
});

Deno.test("web api: confirm leaves a sibling whose day has passed alone", async () => {
  await withKv(async (kv) => {
    const ids = makeIds(); // 時計は 2026-07-16
    const mk = (service: string, startsAt: string) =>
      handleWebApi(
        kv,
        reqOf("POST", "/api/reservations", "t", {
          plan: "夏の宿",
          service,
          startsAt,
          policy: "unknown",
        }),
        ids,
      );
    await mk("先週の宿", "2026-07-10T15:00:00+09:00"); // もう終わっている候補
    const winner = (await (await mk("来月の宿", "2026-08-20T15:00:00+09:00")).json()).reservation;

    await handleWebApi(kv, reqOf("POST", `${BASE}/${winner.id}/confirm`, "t"), ids);

    const list =
      (await (await handleWebApi(kv, reqOf("GET", "/api/reservations", "t"), ids)).json())
        .reservations;
    // 終わった候補に to_cancel を書くと、履歴が「要キャンセルのまま放置した」と
    // 言い出す。もう電話するところは無いので候補のまま残す。
    assertEquals(
      list.find((r: { service: string }) => r.service === "先週の宿").status,
      "candidate",
    );
  });
});

Deno.test("web api: confirm rejects cancelled and to_cancel transitions", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const mk = async (service: string) =>
      (await (await handleWebApi(
        kv,
        reqOf("POST", BASE, "t", {
          plan: "排他的な候補",
          service,
          startsAt: "2026-08-20T15:00:00+09:00",
          policy: "unknown",
        }),
        ids,
      )).json()).reservation;
    const a = await mk("宿A");
    const b = await mk("宿B");

    assertEquals(
      (await handleWebApi(kv, reqOf("POST", `${BASE}/${a.id}/confirm`, "t"), ids)).status,
      200,
    );
    const toCancel = await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${b.id}/confirm`, "t"),
      ids,
    );
    assertEquals(toCancel.status, 409);
    assertEquals((await toCancel.json()).error, "invalid_transition");

    await handleWebApi(kv, reqOf("POST", `${BASE}/${a.id}/cancel`, "t"), ids);
    const cancelled = await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${a.id}/confirm`, "t"),
      ids,
    );
    assertEquals(cancelled.status, 409);
    assertEquals((await cancelled.json()).error, "invalid_transition");
  });
});

Deno.test("web api: concurrent confirms leave exactly one plan winner", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const mk = async (service: string) =>
      (await (await handleWebApi(
        kv,
        reqOf("POST", BASE, "t", {
          plan: "同時確定プラン",
          service,
          startsAt: "2026-08-20T15:00:00+09:00",
          policy: "unknown",
        }),
        ids,
      )).json()).reservation;
    const a = await mk("宿A");
    const b = await mk("宿B");

    const results = await Promise.all([
      handleWebApi(kv, reqOf("POST", `${BASE}/${a.id}/confirm`, "t"), ids),
      handleWebApi(kv, reqOf("POST", `${BASE}/${b.id}/confirm`, "t"), ids),
    ]);
    assertEquals(results.map((r) => r.status).sort(), [200, 409]);

    const list = (await (await handleWebApi(kv, reqOf("GET", BASE, "t"), ids)).json()).reservations;
    assertEquals(list.filter((r: { status: string }) => r.status === "confirmed").length, 1);
    assertEquals(list.filter((r: { status: string }) => r.status === "to_cancel").length, 1);
  });
});

Deno.test("web api: concurrent create-with-confirmed also leaves one winner", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const createConfirmed = (service: string) =>
      handleWebApi(
        kv,
        reqOf("POST", BASE, "t", {
          plan: "作成時確定プラン",
          service,
          startsAt: "2026-08-20T15:00:00+09:00",
          policy: "unknown",
          confirmed: true,
        }),
        ids,
      );

    const results = await Promise.all([createConfirmed("宿A"), createConfirmed("宿B")]);
    assertEquals(results.map((r) => r.status).sort(), [201, 409]);

    const list = (await (await handleWebApi(kv, reqOf("GET", BASE, "t"), ids)).json()).reservations;
    assertEquals(list.length, 1);
    assertEquals(list[0].status, "confirmed");
  });
});

Deno.test("web api: stale plan guard does not block a restored candidate", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const mk = async (service: string) =>
      (await (await handleWebApi(
        kv,
        reqOf("POST", BASE, "t", {
          plan: "再選択プラン",
          service,
          startsAt: "2026-08-20T15:00:00+09:00",
          policy: "unknown",
        }),
        ids,
      )).json()).reservation;
    const a = await mk("宿A");
    const b = await mk("宿B");

    await handleWebApi(kv, reqOf("POST", `${BASE}/${a.id}/confirm`, "t"), ids);
    await handleWebApi(kv, reqOf("POST", `${BASE}/${a.id}/cancel`, "t"), ids);
    await handleWebApi(kv, reqOf("POST", `${BASE}/${b.id}/restore`, "t"), ids);
    assertEquals(
      (await handleWebApi(kv, reqOf("POST", `${BASE}/${b.id}/confirm`, "t"), ids)).status,
      200,
    );

    const list = (await (await handleWebApi(kv, reqOf("GET", BASE, "t"), ids)).json()).reservations;
    assertEquals(list.find((r: { id: string }) => r.id === a.id).status, "cancelled");
    assertEquals(list.find((r: { id: string }) => r.id === b.id).status, "confirmed");
  });
});

Deno.test("web api: patch edits fields; delete removes", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const r = (await (await handleWebApi(
      kv,
      reqOf("POST", "/api/reservations", "t", {
        service: "旧名",
        startsAt: "2026-09-01T12:00:00+09:00",
        policy: "unknown",
      }),
      ids,
    )).json()).reservation;

    const edited = (await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${r.id}`, "t", { service: "新名", amount: 12000 }),
      ids,
    )).json()).reservation;
    assertEquals(edited.service, "新名");
    assertEquals(edited.amount, 12000);

    const del = await handleWebApi(kv, reqOf("DELETE", `${BASE}/${r.id}`, "t"), ids);
    assertEquals(del.status, 200);
    const list =
      (await (await handleWebApi(kv, reqOf("GET", "/api/reservations", "t"), ids)).json())
        .reservations;
    assertEquals(list.length, 0);
  });
});

Deno.test("web api: location is optional, stored, and editable", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const created = (await (await handleWebApi(
      kv,
      reqOf("POST", "/api/reservations", "t", {
        service: "宿",
        startsAt: "2026-09-01T15:00:00+09:00",
        policy: "unknown",
      }),
      ids,
    )).json()).reservation;
    assertEquals(created.location, null); // omitted -> null, not required

    const edited = (await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${created.id}`, "t", { location: "諏訪湖畔" }),
      ids,
    )).json()).reservation;
    assertEquals(edited.location, "諏訪湖畔");
  });
});

Deno.test("web api: endsAt is optional, stored, and editable", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const created = (await (await handleWebApi(
      kv,
      reqOf("POST", "/api/reservations", "t", {
        service: "宿",
        startsAt: "2026-09-01T15:00:00+09:00",
        policy: "unknown",
      }),
      ids,
    )).json()).reservation;
    // 省略時は null。連泊でない予約に終了日を強制しない（判定は開始日に落ちる）。
    assertEquals(created.endsAt, null);

    const edited = (await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${created.id}`, "t", { endsAt: "2026-09-03T10:00:00+09:00" }),
      ids,
    )).json()).reservation;
    // 保存形は正規形（同じ瞬間）。読む側で解釈が分かれない形にそろえる。
    assertEquals(edited.endsAt, "2026-09-03T01:00:00.000Z");

    // オフセットの無い値・読めない値は保存時にそろえる（./instant.ts）。
    // ブラウザと サーバで「終わった予約」の判定が分かれるのを入口で止める。
    const loose = (await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${created.id}`, "t", { endsAt: "2026-09-03T10:00" }),
      ids,
    )).json()).reservation;
    assertEquals(loose.endsAt, "2026-09-03T01:00:00.000Z");
    // 読めない値は入口で弾く（issue #2）。黙って null にすると「終了日を入れたつもり」
    // が消えたことに気づけない。保存されている値はそのまま。
    const junk = await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${created.id}`, "t", { endsAt: "来週の金曜" }),
      ids,
    );
    assertEquals(junk.status, 400);
    const kept = (await (await handleWebApi(kv, reqOf("GET", BASE, "t"), ids)).json())
      .reservations[0];
    assertEquals(kept.endsAt, "2026-09-03T01:00:00.000Z");

    // 日程が縮んだときに終了日だけ消せる（null で明示できる）。
    const cleared = (await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${created.id}`, "t", { endsAt: null }),
      ids,
    )).json()).reservation;
    assertEquals(cleared.endsAt, null);
  });
});

Deno.test("web api: confirmed reservation cannot move to another plan", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const created = (await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        plan: "元のプラン",
        service: "確定済みの宿",
        startsAt: "2026-09-01T15:00:00+09:00",
        policy: "unknown",
        confirmed: true,
      }),
      ids,
    )).json()).reservation;

    const moved = await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${created.id}`, "t", { plan: "別のプラン" }),
      ids,
    );
    assertEquals(moved.status, 409);
    assertEquals((await moved.json()).error, "invalid_transition");

    const unchanged = (await (await handleWebApi(
      kv,
      reqOf("GET", BASE, "t"),
      ids,
    )).json()).reservations[0];
    assertEquals(unchanged.plan, "元のプラン");
  });
});

Deno.test("web api: キャンセルをやめると、元の状態（確定なら確定）に戻る", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const r = (await (await handleWebApi(
      kv,
      reqOf("POST", "/api/reservations", "t", {
        service: "宿",
        startsAt: "2026-09-01T15:00:00+09:00",
        policy: "unknown",
        confirmed: true,
      }),
      ids,
    )).json()).reservation;

    await handleWebApi(kv, reqOf("POST", `${BASE}/${r.id}/cancel`, "t"), ids);
    const restored = (await (await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${r.id}/restore`, "t"),
      ids,
    )).json()).reservation;
    assertEquals(restored.status, "confirmed");

    // restore on a reservation that is not cancelled is a harmless no-op
    const again = (await (await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${r.id}/restore`, "t"),
      ids,
    )).json()).reservation;
    assertEquals(again.status, "confirmed");

    // A candidate comes back a candidate.
    const c = (await (await handleWebApi(
      kv,
      reqOf("POST", "/api/reservations", "t", {
        service: "案",
        startsAt: "2026-09-02T15:00:00+09:00",
        policy: "unknown",
      }),
      ids,
    )).json()).reservation;
    await handleWebApi(kv, reqOf("POST", `${BASE}/${c.id}/cancel`, "t"), ids);
    // A page that still shows it as to-cancel must not undo the cancellation recorded since.
    const stale = await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${c.id}/restore`, "t", { from: "to_cancel" }),
      ids,
    );
    assertEquals(stale.status, 409);
    const back = (await (await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${c.id}/restore`, "t", { from: "cancelled" }),
      ids,
    )).json())
      .reservation;
    assertEquals(back.status, "candidate");
  });
});

Deno.test("web api: patch/confirm/delete on unknown id -> 404", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    assertEquals(
      (await handleWebApi(kv, reqOf("POST", `${BASE}/nope/confirm`, "t"), ids)).status,
      404,
    );
    assertEquals(
      (await handleWebApi(kv, reqOf("PATCH", `${BASE}/nope`, "t", { service: "x" }), ids)).status,
      404,
    );
    assertEquals((await handleWebApi(kv, reqOf("DELETE", `${BASE}/nope`, "t"), ids)).status, 404);
  });
});

Deno.test("web api: an unreadable startsAt is refused on create and edit (issue #2)", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    // 「10月27日 19時」 is what a model writes; "2026/10/27 19:00" is the nasty one —
    // the browser's Date.parse reads it, so the phone shows a normal row while the
    // server can neither sort it nor compute its cancellation deadline.
    for (const startsAt of ["10月27日 19時", "来週の金曜", "2026/10/27 19:00"]) {
      const res = await handleWebApi(
        kv,
        reqOf("POST", BASE, "t", { service: "宿", startsAt }),
        ids,
      );
      assertEquals(res.status, 400, `${startsAt} は 400`);
      const body = await res.json();
      assertEquals(body.error, "invalid");
      assertEquals(body.issues[0].path, ["startsAt"]);
      assertStringIncludes(body.issues[0].message, "2026-10-27T19:00:00+09:00");
    }
    // endsAt is optional but, when given, must be readable too.
    const badEnd = await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        service: "宿",
        startsAt: "2026-10-27T15:00:00+09:00",
        endsAt: "翌日",
      }),
      ids,
    );
    assertEquals(badEnd.status, 400);
    assertEquals((await badEnd.json()).issues[0].path, ["endsAt"]);

    // An offset-less ISO string is JST, stored in canonical form.
    const created = await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", { service: "宿", startsAt: "2026-10-26T19:00" }),
      ids,
    );
    assertEquals(created.status, 201);
    const { reservation } = await created.json();
    assertEquals(reservation.startsAt, "2026-10-26T10:00:00.000Z");

    // Edit: the same gate, and the stored value is untouched by a refused edit.
    const edit = await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${reservation.id}`, "t", { startsAt: "来週の金曜" }),
      ids,
    );
    assertEquals(edit.status, 400);
    assertEquals((await edit.json()).issues[0].path, ["startsAt"]);
    const list = await (await handleWebApi(kv, reqOf("GET", BASE, "t"), ids)).json();
    assertEquals(list.reservations[0].startsAt, "2026-10-26T10:00:00.000Z");
    assertEquals(list.reservations.length, 1);
  });
});

Deno.test("web api: amount must be a whole number of yen, zero or more (issue #5)", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const base = { service: "宿", startsAt: "2026-10-27T15:00:00+09:00" };
    for (const amount of [-500, 1.5]) {
      const res = await handleWebApi(kv, reqOf("POST", BASE, "t", { ...base, amount }), ids);
      assertEquals(res.status, 400, `${amount} は 400`);
      assertEquals((await res.json()).issues[0].path, ["amount"]);
    }
    const ok = await handleWebApi(kv, reqOf("POST", BASE, "t", { ...base, amount: 0 }), ids);
    assertEquals(ok.status, 201);
    const { reservation } = await ok.json();
    const bad = await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${reservation.id}`, "t", { amount: -1 }),
      ids,
    );
    assertEquals(bad.status, 400);
  });
});

Deno.test("web api: a start in the past is accepted with warning past_start (issue #5)", async () => {
  await withKv(async (kv) => {
    const ids = makeIds(); // now = 2026-07-16
    const past = await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", { service: "宿", startsAt: "2025-01-01T15:00:00+09:00" }),
      ids,
    );
    assertEquals(past.status, 201);
    const pastBody = await past.json();
    assertEquals(pastBody.warning, "past_start");
    assertStringIncludes(pastBody.hint, "過去");

    const future = await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", { service: "宿", startsAt: "2026-10-27T15:00:00+09:00" }),
      ids,
    );
    const futureBody = await future.json();
    assertEquals(futureBody.warning, undefined);

    // Moving a reservation into the past warns the same way.
    const moved = await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${futureBody.reservation.id}`, "t", {
        startsAt: "2025-01-01T15:00:00+09:00",
      }),
      ids,
    );
    assertEquals(moved.status, 200);
    assertEquals((await moved.json()).warning, "past_start");
  });
});

// ---- issue #6: confirming inside a plan ----

async function planTrio(kv: Deno.Kv, ids: WebIds) {
  const mk = async (service: string) =>
    (await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        plan: "忘年会",
        service,
        startsAt: "2026-12-20T19:00:00+09:00",
        policy: "free24",
      }),
      ids,
    )).json()).reservation;
  return { a: await mk("A"), b: await mk("B") };
}

Deno.test("web api: confirm reports the siblings it turned to_cancel (issue #6)", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const { a, b } = await planTrio(kv, ids);
    const res = await (await handleWebApi(kv, reqOf("POST", `${BASE}/${a.id}/confirm`, "t"), ids))
      .json();
    assertEquals(res.reservation.status, "confirmed");
    assertEquals(res.affected, [{ id: b.id, service: "B", status: "to_cancel" }]);

    // Create-with-confirmed settles the plan the same way and says so.
    const c = await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        plan: "新年会",
        service: "C",
        startsAt: "2027-01-10T19:00:00+09:00",
      }),
      ids,
    )).json();
    const d = await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        plan: "新年会",
        service: "D",
        startsAt: "2027-01-11T19:00:00+09:00",
        confirmed: true,
      }),
      ids,
    )).json();
    assertEquals(d.reservation.status, "confirmed");
    assertEquals(d.affected, [{ id: c.reservation.id, service: "C", status: "to_cancel" }]);
  });
});

Deno.test("web api: a plan that is already confirmed says so on add and restore, and the refusal names the next step (issue #6)", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const { a, b } = await planTrio(kv, ids);
    await handleWebApi(kv, reqOf("POST", `${BASE}/${a.id}/confirm`, "t"), ids);

    // Adding another candidate to a settled plan is allowed, but flagged.
    const c = await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        plan: "忘年会",
        service: "C",
        startsAt: "2026-12-21T19:00:00+09:00",
      }),
      ids,
    )).json();
    assertEquals(c.reservation.status, "candidate");
    assertEquals(c.warning, "plan_already_confirmed");
    assertStringIncludes(c.hint, "A");

    // Confirming it is refused with the blocking reservation and what to do.
    const refused = await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${c.reservation.id}/confirm`, "t"),
      ids,
    );
    assertEquals(refused.status, 409);
    const body = await refused.json();
    assertEquals(body.error, "invalid_transition");
    assertEquals(body.blockingId, a.id);
    assertStringIncludes(body.hint, "replace");

    // Restoring the loser back into the settled plan is flagged the same way.
    const restored = await (await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${b.id}/restore`, "t"),
      ids,
    )).json();
    assertEquals(restored.reservation.status, "candidate");
    assertEquals(restored.warning, "plan_already_confirmed");

    // A refusal for the wrong status also says what to do next.
    const fromToCancel = await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${a.id}/confirm`, "t"),
      ids,
    );
    assertEquals(fromToCancel.status, 409);
    assertStringIncludes((await fromToCancel.json()).hint, "確定");
  });
});

Deno.test("web api: confirm with replace swaps the plan's confirmed reservation in one step (issue #6)", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const { a, b } = await planTrio(kv, ids);
    await handleWebApi(kv, reqOf("POST", `${BASE}/${a.id}/confirm`, "t"), ids);
    // b is to_cancel now; a plain replace of a candidate c:
    const c = (await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        plan: "忘年会",
        service: "C",
        startsAt: "2026-12-22T19:00:00+09:00",
      }),
      ids,
    )).json()).reservation;
    const res = await (await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${c.id}/confirm`, "t", { replace: true }),
      ids,
    )).json();
    assertEquals(res.reservation.status, "confirmed");
    assertEquals(res.affected, [{ id: a.id, service: "A", status: "to_cancel" }]);
    const list = (await (await handleWebApi(kv, reqOf("GET", BASE, "t"), ids)).json())
      .reservations as { id: string; status: string }[];
    const st = (id: string) => list.find((r) => r.id === id)?.status;
    assertEquals([st(a.id), st(b.id), st(c.id)], ["to_cancel", "to_cancel", "confirmed"]);
  });
});

Deno.test("web api: replace confirms the reservation the first choice turned to_cancel, in one step", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const { a, b } = await planTrio(kv, ids);
    await handleWebApi(kv, reqOf("POST", `${BASE}/${a.id}/confirm`, "t"), ids);
    // 「やっぱり B にする」: B is to_cancel now. Without replace the refusal says how.
    const refused = await handleWebApi(kv, reqOf("POST", `${BASE}/${b.id}/confirm`, "t"), ids);
    assertEquals(refused.status, 409);
    assertStringIncludes((await refused.json()).hint, "replace: true");
    // With replace it is one call, not restore + confirm.
    const res = await (await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${b.id}/confirm`, "t", { replace: true }),
      ids,
    )).json();
    assertEquals(res.reservation.status, "confirmed");
    assertEquals(res.affected, [{ id: a.id, service: "A", status: "to_cancel" }]);
    // A cancelled reservation still has to be restored first.
    await handleWebApi(kv, reqOf("POST", `${BASE}/${a.id}/cancel`, "t"), ids);
    const cancelled = await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${a.id}/confirm`, "t", { replace: true }),
      ids,
    );
    assertEquals(cancelled.status, 409);
  });
});

// ---- notes / tentative time / trip (first real Codex run, 2026-11-12) ----

Deno.test("web api: notes, trip and timeTentative are stored, edited, and default for old rows", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const full = await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        service: "別府の宿",
        startsAt: "2026-12-19T15:30:00+09:00",
        endsAt: "2026-12-20",
        notes: "  夕朝食付き。税込・家族4人合計。連絡なし不泊は100%  ",
        trip: " 別府旅行 ",
        timeTentative: true,
      }),
      ids,
    )).json();
    assertEquals(full.reservation.notes, "夕朝食付き。税込・家族4人合計。連絡なし不泊は100%");
    assertEquals(full.reservation.trip, "別府旅行");
    assertEquals(full.reservation.timeTentative, true);

    const bare = await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", { service: "鮨", startsAt: "2026-12-05T18:00:00+09:00", notes: "" }),
      ids,
    )).json();
    assertEquals(
      [bare.reservation.notes, bare.reservation.trip, bare.reservation.timeTentative],
      [null, null, false],
    );

    // Edit: confirm the time, move it to another trip, clear the note.
    const edited = await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${full.reservation.id}`, "t", {
        timeTentative: false,
        trip: "九州旅行",
        notes: null,
      }),
      ids,
    )).json();
    assertEquals(
      [edited.reservation.notes, edited.reservation.trip, edited.reservation.timeTentative],
      [null, "九州旅行", false],
    );
    // An edit that does not mention them leaves them alone.
    const untouched = await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${full.reservation.id}`, "t", { amount: 50000 }),
      ids,
    )).json();
    assertEquals(untouched.reservation.trip, "九州旅行");

    // Bounds.
    const tooLong = await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        service: "宿",
        startsAt: "2026-12-19T15:00:00+09:00",
        notes: "あ".repeat(2001),
      }),
      ids,
    );
    assertEquals(tooLong.status, 400);
    assertEquals((await tooLong.json()).issues[0].path, ["notes"]);

    // A row written before these fields existed still loads, with the defaults.
    await kv.set(["web", "t", "resv", "OLD"], {
      id: "OLD",
      plan: null,
      service: "昔の宿",
      startsAt: "2026-12-30T06:00:00.000Z",
      amount: null,
      policy: "unknown",
      status: "candidate",
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    });
    const list = (await (await handleWebApi(kv, reqOf("GET", BASE, "t"), ids)).json())
      .reservations as Record<string, unknown>[];
    const old = list.find((r) => r.id === "OLD")!;
    assertEquals([old.notes, old.trip, old.timeTentative], [null, null, false]);
  });
});

// ---- booked or not (2026-11-12) ----

Deno.test("web api: an alternative that was never booked is dropped, not left to cancel", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const mk = async (service: string, booked?: boolean) =>
      (await (await handleWebApi(
        kv,
        reqOf("POST", BASE, "t", {
          plan: "宿",
          service,
          startsAt: "2026-12-20T15:00:00+09:00",
          policy: "free24",
          ...(booked === undefined ? {} : { booked }),
        }),
        ids,
      )).json()).reservation;
    const held = await mk("押さえた宿"); // default: booked
    const idea = await mk("まだ取っていない宿", false);
    const pick = await mk("決めた宿", false);
    assertEquals([held.booked, idea.booked], [true, false]);

    const res = await (await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${pick.id}/confirm`, "t"),
      ids,
    )).json();
    // The held one needs a call; the idea needs nothing and is simply out.
    const by = Object.fromEntries(
      (res.affected as { id: string; status: string }[]).map((a) => [a.id, a.status]),
    );
    assertEquals(by, { [held.id]: "to_cancel", [idea.id]: "cancelled" });
    // Chosen but not yet booked: confirmed, and still says so.
    assertEquals([res.reservation.status, res.reservation.booked], ["confirmed", false]);

    // 「予約した」: the flag is an ordinary edit.
    const booked = await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${pick.id}`, "t", { booked: true }),
      ids,
    )).json();
    assertEquals(booked.reservation.booked, true);

    // Replacing a winner that was never booked drops it the same way.
    await handleWebApi(kv, reqOf("POST", `${BASE}/${held.id}/restore`, "t"), ids);
    await handleWebApi(kv, reqOf("PATCH", `${BASE}/${pick.id}`, "t", { booked: false }), ids);
    const swap = await (await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${held.id}/confirm`, "t", { replace: true }),
      ids,
    )).json();
    assertEquals(swap.affected, [{ id: pick.id, service: "決めた宿", status: "cancelled" }]);
  });
});

// ---- any kind of reservation in a trip (2026-11-12) ----

Deno.test("web api: kind, route and who booked it are stored and edited", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const flight = await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        service: "JAL 661便",
        kind: "flight",
        from: " 羽田 ",
        to: "大分",
        bookedBy: "母",
        startsAt: "2026-12-19T08:05:00+09:00",
        endsAt: "2026-12-19T09:45:00+09:00",
        trip: "別府旅行",
      }),
      ids,
    )).json();
    const r = flight.reservation;
    assertEquals([r.kind, r.from, r.to, r.bookedBy], ["flight", "羽田", "大分", "母"]);

    const plain = await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", { service: "鮨", startsAt: "2026-12-05T18:00:00+09:00" }),
      ids,
    )).json();
    assertEquals(
      [
        plain.reservation.kind,
        plain.reservation.from,
        plain.reservation.to,
        plain.reservation.bookedBy,
      ],
      [null, null, null, null],
    );
    const edited = await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${plain.reservation.id}`, "t", { kind: "meal", bookedBy: "" }),
      ids,
    )).json();
    assertEquals([edited.reservation.kind, edited.reservation.bookedBy], ["meal", null]);

    const bad = await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        service: "x",
        startsAt: "2026-12-05T18:00:00+09:00",
        kind: "spaceship",
      }),
      ids,
    );
    assertEquals(bad.status, 400);
  });
});

Deno.test("web api: kind parking is accepted and stored with its entry and exit", async () => {
  await withKv(async (kv) => {
    const out = await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", {
        service: "羽田空港 P2",
        kind: "parking",
        location: "羽田空港第2ターミナル",
        startsAt: "2026-12-19T06:00:00+09:00",
        endsAt: "2026-12-21T20:00:00+09:00",
      }),
      makeIds(),
    )).json();
    const r = out.reservation;
    assertEquals([r.kind, r.location, r.startsAt, r.endsAt], [
      "parking",
      "羽田空港第2ターミナル",
      "2026-12-18T21:00:00.000Z",
      "2026-12-21T11:00:00.000Z",
    ]);
  });
});

Deno.test("web api: a start given as a bare date is a day with no time yet", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const bus = await (await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", { service: "空港バス", startsAt: "2026-12-19", booked: false }),
      ids,
    )).json();
    // Stored at midnight (there is nowhere else to put it) and flagged, so no
    // reader takes it for a 0:00 departure.
    assertEquals(bus.reservation.startsAt, "2026-12-18T15:00:00.000Z");
    assertEquals(bus.reservation.timeTentative, true);
    // Not booked, so there is no policy to ask about: no hint.
    assertEquals(bus.hint, undefined);

    const moved = await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${bus.reservation.id}`, "t", { startsAt: "2026-12-20" }),
      ids,
    )).json();
    assertEquals(moved.reservation.timeTentative, true);
    // Giving a time settles it, unless the caller says it is still a guess.
    const timed = await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${bus.reservation.id}`, "t", {
        startsAt: "2026-12-20T09:55:00+09:00",
      }),
      ids,
    )).json();
    assertEquals(timed.reservation.timeTentative, false);
    const guess = await (await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${bus.reservation.id}`, "t", {
        startsAt: "2026-12-20T10:00:00+09:00",
        timeTentative: true,
      }),
      ids,
    )).json();
    assertEquals(guess.reservation.timeTentative, true);
  });
});

Deno.test("web api: notes are kept to 200 characters on write, and a longer stored note survives other edits", async () => {
  await withKv(async (kv) => {
    const ids = makeIds();
    const post = (notes: string) =>
      handleWebApi(
        kv,
        reqOf("POST", BASE, "tok-A", {
          service: "宿",
          startsAt: "2026-12-19T15:00:00+09:00",
          notes,
        }),
        ids,
      );
    // 200 characters fit; 201 are refused with the reason, before anything is stored.
    assertEquals((await post("あ".repeat(200))).status, 201);
    const tooLong = await post("あ".repeat(201));
    assertEquals(tooLong.status, 400);
    assertStringIncludes(await tooLong.text(), "メモは200字まで");
    // A note stored before the limit stays when other fields are edited.
    const made = await (await post("短い")).json();
    const id = made.reservation?.id ?? made.id;
    const key = (await Array.fromAsync(kv.list({ prefix: [] }))).find((e) =>
      Array.isArray(e.key) && e.key.includes(id) && typeof e.value === "object" &&
      e.value !== null &&
      (e.value as { id?: string }).id === id
    )!;
    await kv.set(key.key, { ...(key.value as object), notes: "い".repeat(300) });
    const edit = await handleWebApi(
      kv,
      reqOf("PATCH", `${BASE}/${id}`, "tok-A", { amount: 9000 }),
      ids,
    );
    assertEquals(edit.status, 200);
    const after = (await kv.get(key.key)).value as { notes: string; amount: number };
    assertEquals([after.notes.length, after.amount], [300, 9000]);
  });
});

Deno.test("web api: a past trip's confirmed reservation in a same-named group does not block the next trip", async () => {
  await withKv(async (kv) => {
    const ids = makeIds(); // 時計は 2026-07-16
    const mk = (service: string, startsAt: string, confirmed: boolean) =>
      handleWebApi(
        kv,
        reqOf("POST", "/api/reservations", "t", {
          plan: "羽田の駐車場",
          service,
          startsAt,
          policy: "unknown",
          confirmed,
        }),
        ids,
      );
    await mk("先月の羽田P2", "2026-06-20T08:30:00+09:00", true); // 前の旅行で決めた駐車場（もう終わった）
    const a = await (await mk("来月の羽田P2", "2026-08-20T08:30:00+09:00", false)).json();
    assertEquals(a.planAlreadyConfirmed ?? null, null);
    const b =
      (await (await mk("来月のタイムズ", "2026-08-20T08:30:00+09:00", false)).json()).reservation;

    const res = await handleWebApi(
      kv,
      reqOf("POST", `${BASE}/${a.reservation.id}/confirm`, "t"),
      ids,
    );
    assertEquals(res.status, 200);

    const list =
      (await (await handleWebApi(kv, reqOf("GET", "/api/reservations", "t"), ids)).json())
        .reservations;
    const st = (s: string) => list.find((r: { service: string }) => r.service === s).status;
    assertEquals(st("先月の羽田P2"), "confirmed"); // 過去の決定は書き換えない
    assertEquals(st("来月の羽田P2"), "confirmed");
    assertEquals(st("来月のタイムズ"), "to_cancel");
    assertEquals(b.status, "candidate");
  });
});

Deno.test("web api: a reservation dated today by date only gets no past_start warning", async () => {
  await withKv(async (kv) => {
    const ids = makeIds(); // now = 2026-07-16 09:00 JST
    const today = await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", { service: "宿", startsAt: "2026-07-16" }),
      ids,
    );
    assertEquals(today.status, 201);
    assertEquals((await today.json()).warning, undefined);
    const yesterday = await handleWebApi(
      kv,
      reqOf("POST", BASE, "t", { service: "宿", startsAt: "2026-07-15" }),
      ids,
    );
    assertEquals((await yesterday.json()).warning, "past_start");
  });
});
