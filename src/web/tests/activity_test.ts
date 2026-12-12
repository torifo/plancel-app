import { assertEquals } from "jsr:@std/assert@^1.0.19";
import { handleWebApi } from "../api.ts";
import { getOrCreateUserByEmail, updateUser, type WebUser } from "../users.ts";
import { makeAuthIds } from "./users_test.ts";
import { appendLog, getReservation, rewordOldProposalNotes } from "../store.ts";

async function withKv(fn: (kv: Deno.Kv) => Promise<void>) {
  const kv = await Deno.openKv(":memory:");
  try {
    await fn(kv);
  } finally {
    kv.close();
  }
}

type Ids = ReturnType<typeof makeAuthIds>;

async function call(
  kv: Deno.Kv,
  ids: Ids,
  user: WebUser,
  method: string,
  path: string,
  body?: unknown,
) {
  const res = await handleWebApi(
    kv,
    new Request(`http://localhost${path}`, {
      method,
      ...(body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    }),
    ids,
    { user, ledger: user.ledgerId },
  );
  return { status: res.status, body: await res.json().catch(() => null) };
}

type Row = {
  id: string;
  service: string;
  status: string;
  bookedBy: string | null;
  log: { byName: string; what: string; note: string | null }[];
  suggestion: { action: string; note: string | null; at: string } | null;
  shared?: unknown;
};

async function rows(kv: Deno.Kv, ids: Ids, user: WebUser) {
  const b = (await call(kv, ids, user, "GET", "/api/reservations")).body;
  return b as {
    reservations: Row[];
    gone: { service: string; byName: string; reason: string | null }[];
  };
}

async function family(kv: Deno.Kv, ids: Ids, role: "viewer" | "editor" = "editor") {
  const owner = await getOrCreateUserByEmail(kv, "o@x.jp", ids);
  const member = await getOrCreateUserByEmail(kv, "m@x.jp", ids);
  await updateUser(kv, owner.id, (u) => ({ ...u, displayName: "母" }), ids);
  await updateUser(kv, member.id, (u) => ({ ...u, displayName: "父" }), ids);
  const o = { ...owner, displayName: "母" };
  const m = { ...member, displayName: "父" };
  const created = await call(kv, ids, o, "POST", "/api/reservations", {
    service: "タイムズカー",
    startsAt: "2026-12-19T15:00:00+09:00",
    trip: "別府",
    booked: false,
    confirmed: true,
  });
  await call(kv, ids, o, "POST", "/api/trips/%E5%88%A5%E5%BA%9C/members", { q: "m@x.jp", role });
  return { owner: o, member: m, id: created.body.reservation.id as string };
}

Deno.test("log: who registered and who booked; the booker fills 予約した人 when it is empty", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member, id } = await family(kv, ids);
    const res = await call(kv, ids, member, "PATCH", `/api/reservations/${id}`, { booked: true });
    assertEquals(res.status, 200);
    const r = (await rows(kv, ids, owner)).reservations.find((x) => x.id === id)!;
    assertEquals(r.bookedBy, "父");
    assertEquals(r.log.map((e) => [e.byName, e.what]), [["母", "created"], ["父", "booked"]]);
    // The member sees the same log on the shared row.
    const seen = (await rows(kv, ids, member)).reservations.find((x) => x.id === id)!;
    assertEquals(seen.log.length, 2);
  });
});

Deno.test("log: a member's いらなくなった removes an unbooked idea and leaves who and why", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member, id } = await family(kv, ids, "viewer");
    // What the owner decided, with nothing to choose it against, stays (owner 2026-12-12).
    const kept = await call(kv, ids, member, "POST", `/api/reservations/${id}/drop`, {
      reason: "バスで行けるので不要",
    });
    assertEquals([kept.status, kept.body.error], [409, "decided"]);
    assertEquals((await rows(kv, ids, owner)).reservations.some((x) => x.id === id), true);
    // A rival at the same time makes it something to ask about instead.
    await call(kv, ids, owner, "PATCH", `/api/reservations/${id}`, { kind: "train" });
    const bus = await call(kv, ids, owner, "POST", "/api/reservations", {
      service: "路線バス",
      kind: "bus",
      startsAt: "2026-12-19T15:00:00+09:00",
      trip: "別府",
      booked: false,
    });
    const idea = bus.body.reservation.id as string;
    const asked = await call(kv, ids, member, "POST", `/api/reservations/${id}/drop`, {
      reason: "バスにするので",
    });
    assertEquals(asked.body.suggested, true);
    // An idea nobody decided on goes at once, with who and why.
    const res = await call(kv, ids, member, "POST", `/api/reservations/${idea}/drop`, {
      reason: "タイムズカーにするので",
    });
    assertEquals(res.body.removed, true);
    const after = await rows(kv, ids, owner);
    assertEquals(after.reservations.some((x) => x.id === idea), false);
    assertEquals([after.gone[0]?.byName, after.gone[0]?.reason], ["父", "タイムズカーにするので"]);
  });
});

Deno.test("log: a booked one is asked about, and accepting turns it to_cancel with the request kept", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member, id } = await family(kv, ids, "viewer");
    await call(kv, ids, owner, "PATCH", `/api/reservations/${id}`, { booked: true });
    const proposed = await call(kv, ids, member, "POST", `/api/reservations/${id}/drop`, {
      reason: "バスで行けるので不要",
    });
    assertEquals(proposed.body.suggested, true);
    let r = (await rows(kv, ids, owner)).reservations.find((x) => x.id === id)!;
    assertEquals([r.log.at(-1)?.byName, r.log.at(-1)?.what], ["父", "proposed_cancel"]);
    const stale = await call(kv, ids, owner, "POST", `/api/reservations/${id}/suggest/accept`, {
      at: "x",
    });
    assertEquals(stale.status, 409);
    // An AI that read "confirm" must not carry out the "cancel" now there.
    const swapped = await call(kv, ids, owner, "POST", `/api/reservations/${id}/suggest/accept`, {
      action: "confirm",
    });
    assertEquals(swapped.status, 409);
    const accepted = await call(kv, ids, owner, "POST", `/api/reservations/${id}/suggest/accept`, {
      at: r.suggestion!.at,
    });
    assertEquals(accepted.body.reservation.log.at(-1).what, "accepted");
    r = (await rows(kv, ids, owner)).reservations.find((x) => x.id === id)!;
    assertEquals(r.status, "to_cancel");
    assertEquals([r.log.at(-1)?.what, r.log.at(-1)?.note], [
      "accepted",
      "キャンセルでどう？ by 父・バスで行けるので不要",
    ]);
  });
});

Deno.test("log: the owner's own いらなくなった with a reason", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, id } = await family(kv, ids);
    const res = await call(kv, ids, owner, "POST", `/api/reservations/${id}/drop`, {
      reason: "日程が変わった",
    });
    assertEquals(res.status, 200);
    const r = (await rows(kv, ids, owner)).reservations.find((x) => x.id === id)!;
    assertEquals(r.status, "cancelled");
    assertEquals([r.log.at(-1)?.what, r.log.at(-1)?.note], ["dropped", "日程が変わった"]);
  });
});

Deno.test("gone: a deleted shared reservation leaves who deleted it and why with the member", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member, id } = await family(kv, ids);
    const res = await call(kv, ids, owner, "DELETE", `/api/reservations/${id}`, {
      reason: "入れ間違い",
    });
    assertEquals(res.status, 200);
    const m = await rows(kv, ids, member);
    assertEquals(m.reservations.filter((r) => r.shared), []);
    assertEquals(m.gone.map((g) => [g.service, g.byName, g.reason]), [[
      "タイムズカー",
      "母",
      "入れ間違い",
    ]]);
    // The one who deleted it is not told about their own deletion.
    assertEquals((await rows(kv, ids, owner)).gone, []);
  });
});

Deno.test("gone: deleting without a body still works and records no reason", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member, id } = await family(kv, ids);
    assertEquals((await call(kv, ids, owner, "DELETE", `/api/reservations/${id}`)).status, 200);
    assertEquals((await rows(kv, ids, member)).gone.map((g) => g.reason), [null]);
  });
});

Deno.test("shared rows carry everything the member's screen shows: times, opensAt, log, reason", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member, id } = await family(kv, ids);
    await call(kv, ids, owner, "PATCH", `/api/reservations/${id}`, {
      kind: "train",
      endsAt: "2026-12-19T17:30:00+09:00",
      opensAt: "2026-12-05T17:30:00+09:00",
    });
    // A decided one can be asked about only when it has a rival (owner 2026-12-12).
    await call(kv, ids, owner, "POST", "/api/reservations", {
      service: "路線バス",
      kind: "bus",
      startsAt: "2026-12-19T15:00:00+09:00",
      trip: "別府",
      booked: false,
    });
    await call(kv, ids, member, "POST", `/api/reservations/${id}/suggest`, {
      action: "cancel",
      note: "レンタカーにする",
    });
    const seen = (await call(kv, ids, member, "GET", "/api/reservations")).body.reservations
      .find((r: { id: string }) => r.id === id);
    assertEquals(seen.shared.role, "editor");
    assertEquals(Date.parse(seen.endsAt), Date.parse("2026-12-19T17:30:00+09:00"));
    assertEquals(Date.parse(seen.opensAt), Date.parse("2026-12-05T17:30:00+09:00"));
    assertEquals(seen.suggestion.note, "レンタカーにする");
    assertEquals(seen.suggestion.mine, true);
    assertEquals(seen.log.map((e: { what: string }) => e.what), ["created", "proposed_cancel"]);
  });
});

Deno.test("log: an old 「〜さんのキャンセルの提案」 note is reworded once, the way the family says it now", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, id } = await family(kv, ids);
    await appendLog(kv, owner.ledgerId, id, {
      at: "2026-12-12T08:41:37Z",
      by: owner.id,
      byName: "母",
      what: "declined",
      note: "@tomosaburoさんのキャンセルの提案",
    });
    assertEquals(await rewordOldProposalNotes(kv), 1);
    const r = await getReservation(kv, owner.ledgerId, id);
    assertEquals(r?.log?.at(-1)?.note, "キャンセルでどう？ by @tomosaburo");
    assertEquals(await rewordOldProposalNotes(kv), 0);
    // The 2026-12-12 wording (name first) is turned around too, keeping what came after it.
    await appendLog(kv, owner.ledgerId, id, {
      at: "2026-12-12T09:00:00Z",
      by: owner.id,
      byName: "母",
      what: "accepted",
      note: "父さん「これにしよう」・安いので",
    });
    assertEquals(await rewordOldProposalNotes(kv), 1);
    assertEquals(
      (await getReservation(kv, owner.ledgerId, id))?.log?.at(-1)?.note,
      "これにしよう by 父・安いので",
    );
  });
});

Deno.test("log: the confirm response already carries the confirmed entry", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, id } = await family(kv, ids);
    const draft = await call(kv, ids, owner, "POST", "/api/reservations", {
      service: "案",
      startsAt: "2026-12-19T15:00:00+09:00",
    });
    const res = await call(
      kv,
      ids,
      owner,
      "POST",
      `/api/reservations/${draft.body.reservation.id}/confirm`,
    );
    assertEquals(res.body.reservation.log.at(-1).what, "confirmed");
    assertEquals(typeof id, "string");
  });
});
