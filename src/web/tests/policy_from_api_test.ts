// The API side of a policy's source: refusing a source without a policy, the log, checking, sharing.
import { assertEquals } from "jsr:@std/assert@^1.0.19";
import { handleWebApi } from "../api.ts";
import { getOrCreateUserByEmail, type WebUser } from "../users.ts";
import { makeAuthIds } from "./users_test.ts";

type Ids = ReturnType<typeof makeAuthIds>;
const BASE = "/api/reservations";
const SRC = "JR東日本 払戻し: 発車前まで手数料340円 https://www.jreast.co.jp/";

async function withKv(fn: (kv: Deno.Kv) => Promise<void>) {
  const kv = await Deno.openKv(":memory:");
  try {
    await fn(kv);
  } finally {
    kv.close();
  }
}

function asUser(
  kv: Deno.Kv,
  ids: Ids,
  user: WebUser,
  method: string,
  path: string,
  body?: unknown,
) {
  const req = new Request(`http://localhost${path}`, {
    method,
    ...(body !== undefined
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
  return handleWebApi(kv, req, ids, { user, ledger: user.ledgerId });
}

async function owner(kv: Deno.Kv, ids: Ids): Promise<WebUser> {
  return { ...(await getOrCreateUserByEmail(kv, "o@x.jp", ids)), displayName: "本人" };
}

async function create(kv: Deno.Kv, ids: Ids, u: WebUser, extra: Record<string, unknown> = {}) {
  const res = await asUser(kv, ids, u, "POST", BASE, {
    service: "北陸新幹線",
    startsAt: "2026-12-15T07:00:00+09:00",
    amount: 8180,
    confirmed: true,
    ...extra,
  });
  return { status: res.status, body: await res.json() };
}

Deno.test("policy_from: a source without a policy is refused on create and on edit", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    assertEquals((await create(kv, ids, u, { policyFrom: SRC })).status, 400);
    const r = (await create(kv, ids, u)).body.reservation;
    const res = await asUser(kv, ids, u, "PATCH", `${BASE}/${r.id}`, { policyFrom: SRC });
    assertEquals(res.status, 400);
  });
});

Deno.test("policy_from: a policy with a source is stored and logged as policy_set", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    const r = (await create(kv, ids, u)).body.reservation;
    const res = await asUser(kv, ids, u, "PATCH", `${BASE}/${r.id}`, {
      policy: { stages: [{ h: 0, pct: 4 }] },
      policyFrom: SRC,
    });
    const after = (await res.json()).reservation;
    assertEquals(after.policyFrom.text, SRC);
    assertEquals(after.policyFrom.checkedAt, null);
    assertEquals(after.log.at(-1).what, "policy_set");
    assertEquals(after.log.at(-1).note, `いつでも4% / 出典：${SRC}`);
  });
});

Deno.test("policy_from: a create with a source logs policy_set after created", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    const r = (await create(kv, ids, u, { policy: "none", policyFrom: SRC })).body.reservation;
    const list = (await (await asUser(kv, ids, u, "GET", BASE)).json()).reservations;
    const got = list.find((x: { id: string }) => x.id === r.id);
    assertEquals(got.policyFrom.text, SRC);
    assertEquals(got.log.some((e: { what: string }) => e.what === "created"), true);
    assertEquals(got.log.at(-1).what, "policy_set");
  });
});

Deno.test("policy_from: the edit screen's save (same policy, other fields) keeps the source", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    const r = (await create(kv, ids, u, { policy: "none", policyFrom: SRC })).body.reservation;
    const before = (await (await asUser(kv, ids, u, "GET", BASE)).json()).reservations[0];
    const res = await asUser(kv, ids, u, "PATCH", `${BASE}/${r.id}`, {
      policy: "none",
      amount: 9000,
    });
    const after = (await res.json()).reservation;
    assertEquals(after.policyFrom.text, SRC);
    assertEquals(after.log.length, before.log.length); // the save logs nothing
  });
});

Deno.test("policy_from: a different policy without a source drops it", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    const r = (await create(kv, ids, u, { policy: "none", policyFrom: SRC })).body.reservation;
    const res = await asUser(kv, ids, u, "PATCH", `${BASE}/${r.id}`, { policy: "free24" });
    assertEquals((await res.json()).reservation.policyFrom, null);
  });
});

Deno.test("policy_from: a fare that fills the policy brings no source", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    const r = (await create(kv, ids, u)).body.reservation;
    const res = await asUser(kv, ids, u, "PATCH", `${BASE}/${r.id}`, {
      fare: "JAL スペシャルセイバー",
    });
    const after = (await res.json()).reservation;
    assertEquals(after.policy === "unknown", false);
    assertEquals(after.policyFrom, null);
  });
});

Deno.test("policy_from: checking records who checked, once", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    const r = (await create(kv, ids, u, { policy: "none", policyFrom: SRC })).body.reservation;
    const first =
      (await (await asUser(kv, ids, u, "PATCH", `${BASE}/${r.id}`, { policyChecked: true })).json())
        .reservation;
    assertEquals(first.policyFrom.checkedBy, "本人");
    assertEquals(first.log.at(-1).what, "policy_checked");
    const again =
      (await (await asUser(kv, ids, u, "PATCH", `${BASE}/${r.id}`, { policyChecked: true })).json())
        .reservation;
    assertEquals(again.log.length, first.log.length);
  });
});

Deno.test("policy_from: an editing family member checks the owner's record; a viewer may too (owner 2026-12-07)", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    const editor = { ...(await getOrCreateUserByEmail(kv, "e@x.jp", ids)), displayName: "母" };
    const viewer = { ...(await getOrCreateUserByEmail(kv, "v@x.jp", ids)), displayName: "父" };
    const r = (await create(kv, ids, u, { policy: "none", policyFrom: SRC })).body.reservation;
    await asUser(kv, ids, u, "POST", `${BASE}/${r.id}/members`, { q: "e@x.jp", role: "editor" });
    await asUser(kv, ids, u, "POST", `${BASE}/${r.id}/members`, { q: "v@x.jp" });

    const ok = await asUser(kv, ids, editor, "PATCH", `${BASE}/${r.id}`, { policyChecked: true });
    assertEquals(ok.status, 200);
    const again = await asUser(kv, ids, viewer, "PATCH", `${BASE}/${r.id}`, {
      policyChecked: true,
    });
    assertEquals(again.status, 200);
    const mine = (await (await asUser(kv, ids, u, "GET", BASE)).json()).reservations[0];
    assertEquals(mine.policyFrom.checkedBy, "母");
  });
});

Deno.test("policy_from: merge copies the source with the policy", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    const keep = (await create(kv, ids, u)).body.reservation;
    const from = (await create(kv, ids, u, { policy: "none", policyFrom: SRC })).body.reservation;
    const res = await asUser(kv, ids, u, "POST", `${BASE}/${keep.id}/merge`, { from: from.id });
    assertEquals(res.status, 200);
    const list = (await (await asUser(kv, ids, u, "GET", BASE)).json()).reservations;
    assertEquals(list.length, 1);
    assertEquals(list[0].policyFrom.text, SRC);
  });
});

Deno.test("policy_from: a source with a tag and line breaks is stored as one line, as typed", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    const r = (await create(kv, ids, u, {
      policy: "none",
      policyFrom: "<script>alert(1)</script>\n\njavascript:alert(1)",
    })).body.reservation;
    assertEquals(r.policyFrom.text, "<script>alert(1)</script> javascript:alert(1)");
  });
});

Deno.test("policy_from: a source sent with an unknown policy is not attached to a fare's policy", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    const res = await create(kv, ids, u, {
      fare: "JAL スペシャルセイバー",
      policy: "unknown",
      policyFrom: "関係のないページ",
    });
    assertEquals(res.body.policySource, "fare");
    assertEquals(res.body.reservation.policyFrom, null);
    const list = (await (await asUser(kv, ids, u, "GET", BASE)).json()).reservations;
    assertEquals(list[0].log.some((e: { what: string }) => e.what === "policy_set"), false);
  });
});

Deno.test("policy log: a policy changed without a source is logged with what it now says", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await owner(kv, ids);
    const res = await create(kv, ids, u, { policy: "unknown" });
    const id = res.body.reservation.id;
    await asUser(kv, ids, u, "PATCH", `${BASE}/${id}`, { policy: "free24" });
    const got = (await (await asUser(kv, ids, u, "GET", BASE)).json()).reservations[0];
    assertEquals(got.log.at(-1).what, "policy_set");
    assertEquals(got.log.at(-1).note, "前日まで無料 → 当日100%");
  });
});
