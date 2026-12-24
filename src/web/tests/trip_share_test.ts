import { assertEquals } from "jsr:@std/assert@^1.0.19";
import { handleWebApi } from "../api.ts";
import { deleteAccount, getOrCreateUserByEmail, type WebUser } from "../users.ts";
import { makeAuthIds } from "./users_test.ts";

async function withKv(fn: (kv: Deno.Kv) => Promise<void>) {
  const kv = await Deno.openKv(":memory:");
  try {
    await fn(kv);
  } finally {
    kv.close();
  }
}

type Ids = ReturnType<typeof makeAuthIds>;

function call(kv: Deno.Kv, ids: Ids, user: WebUser, method: string, path: string, body?: unknown) {
  return handleWebApi(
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
}

const TRIP = "12月 別府旅行";
const TRIP_PATH = `/api/trips/${encodeURIComponent(TRIP)}`;

async function add(kv: Deno.Kv, ids: Ids, user: WebUser, service: string, trip: string | null) {
  const res = await call(kv, ids, user, "POST", "/api/reservations", {
    service,
    startsAt: "2026-12-19T12:05:00+09:00",
    trip,
    confirmed: true,
  });
  assertEquals(res.status, 201);
  return (await res.json()).reservation.id as string;
}

async function list(kv: Deno.Kv, ids: Ids, user: WebUser) {
  const body = await (await call(kv, ids, user, "GET", "/api/reservations")).json();
  return body as {
    reservations: { id: string; service: string; shared?: { role: string } }[];
    trips: { name: string; people: number | null }[];
    tripShares: {
      name: string;
      myRole: string;
      people: { label: string; role: string; accepted: boolean }[];
    }[];
  };
}

const names = (rows: { service: string; shared?: unknown }[], shared: boolean) =>
  rows.filter((r) => (r.shared !== undefined) === shared).map((r) => r.service).sort();

async function family(kv: Deno.Kv, ids: Ids) {
  const owner = await getOrCreateUserByEmail(kv, "o@x.jp", ids);
  const member = await getOrCreateUserByEmail(kv, "m@x.jp", ids);
  await add(kv, ids, owner, "JAL665", TRIP);
  await add(kv, ids, owner, "おにやまホテル", "12月　別府旅行"); // same trip, spaced differently
  await add(kv, ids, owner, "白馬の宿", null);
  await add(kv, ids, member, "ホテル白菊", TRIP);
  return { owner, member };
}

/** The invitee presses 「自分の予約も見せる」. */
const accept = (kv: Deno.Kv, ids: Ids, user: WebUser, path = TRIP_PATH) =>
  call(kv, ids, user, "POST", `${path}/members/me`);

Deno.test("trip share: the whole trip reaches the invitee; theirs reaches the owner only once they agree", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    const res = await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, {
      q: "m@x.jp",
      role: "editor",
    });
    assertEquals(res.status, 200);
    assertEquals((await res.json()).shared, 2); // the owner's two; nothing of the invitee's

    const m = await list(kv, ids, member);
    assertEquals(names(m.reservations, true), ["JAL665", "おにやまホテル"]);
    assertEquals(m.reservations.find((r) => r.service === "JAL665")?.shared?.role, "editor");
    assertEquals(m.tripShares.map((t) => [t.name, t.myRole]), [[TRIP, "editor"]]);

    // Neither what they already had under that name, nor what they add or move there later.
    await add(kv, ids, member, "空港バス", TRIP);
    const loose = await add(kv, ids, member, "地獄蒸し", null);
    await call(kv, ids, member, "PATCH", `/api/reservations/${loose}`, { trip: TRIP });
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp" }); // asked again
    const before = await list(kv, ids, owner);
    assertEquals(names(before.reservations, true), []);
    assertEquals(before.tripShares[0]?.people.map((p) => p.accepted), [true, false]);

    const agreed = await accept(kv, ids, member);
    assertEquals(agreed.status, 200);
    assertEquals((await agreed.json()).shared, 3);
    const o = await list(kv, ids, owner);
    assertEquals(names(o.reservations, true), ["ホテル白菊", "地獄蒸し", "空港バス"]);
    assertEquals(o.tripShares[0]?.myRole, "owner");
    assertEquals(o.tripShares[0]?.people.map((p) => [p.role, p.accepted]), [
      ["owner", true],
      ["editor", true],
    ]);
  });
});

Deno.test("trip share: only someone invited can agree, and being invited again asks again", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    const stranger = await getOrCreateUserByEmail(kv, "x@x.jp", ids);
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp" });
    assertEquals((await accept(kv, ids, stranger)).status, 404);
    assertEquals((await accept(kv, ids, owner)).status, 404); // the owner was not invited

    await accept(kv, ids, member);
    await call(kv, ids, owner, "DELETE", `${TRIP_PATH}/members/${member.id}`);
    assertEquals((await accept(kv, ids, member)).status, 404); // no longer in it
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp" });
    assertEquals(names((await list(kv, ids, owner)).reservations, true), []);
  });
});

Deno.test("trip share: someone in a trip since before agreeing was asked keeps showing theirs", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp" });
    // The record as it was written then: no `accepted`.
    for await (
      const e of kv.list<{ members: { accepted?: boolean }[] }>({ prefix: ["trip_share"] })
    ) {
      await kv.set(e.key, {
        ...e.value,
        members: e.value.members.map(({ accepted: _, ...m }) => m),
      });
    }
    await add(kv, ids, member, "空港バス", TRIP);
    assertEquals(names((await list(kv, ids, owner)).reservations, true), [
      "ホテル白菊",
      "空港バス",
    ]);
  });
});

Deno.test("trip share: later additions by either side are shared too", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp" });
    await accept(kv, ids, member);
    await add(kv, ids, owner, "JAL378", TRIP);
    const bus = await add(kv, ids, member, "空港バス", null);
    // Putting an existing reservation into the trip shares it as well.
    await call(kv, ids, member, "PATCH", `/api/reservations/${bus}`, { trip: TRIP });

    assertEquals(names((await list(kv, ids, member)).reservations, true), [
      "JAL378",
      "JAL665",
      "おにやまホテル",
    ]);
    assertEquals(names((await list(kv, ids, owner)).reservations, true), [
      "ホテル白菊",
      "空港バス",
    ]);
  });
});

Deno.test("trip share: the party size is the same for everyone", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    await call(kv, ids, owner, "PUT", TRIP_PATH, { people: 4 });
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp", role: "editor" });
    assertEquals((await list(kv, ids, member)).trips.map((t) => t.people), [4]);
    await call(kv, ids, member, "PUT", TRIP_PATH, { people: 3 });
    assertEquals((await list(kv, ids, owner)).trips.map((t) => t.people), [3]);
  });
});

Deno.test("trip share: refusals — not the owner, no such trip, oneself, unknown user", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    await getOrCreateUserByEmail(kv, "x@x.jp", ids);
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp" });

    const notOwner = await call(kv, ids, member, "POST", `${TRIP_PATH}/members`, { q: "x@x.jp" });
    assertEquals(notOwner.status, 403);
    assertEquals((await notOwner.json()).reason, "not_trip_owner");

    const none = await call(
      kv,
      ids,
      owner,
      "POST",
      "/api/trips/%E5%8C%97%E6%B5%B7%E9%81%93/members",
      {
        q: "x@x.jp",
      },
    );
    assertEquals(none.status, 404);
    assertEquals((await none.json()).error, "trip_not_found");

    const self = await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "o@x.jp" });
    assertEquals(self.status, 400);
    const nobody = await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "n@x.jp" });
    assertEquals(nobody.status, 404);
  });
});

Deno.test("trip share: removing, leaving and re-grading undo exactly the trip's shares", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp", role: "editor" });
    await accept(kv, ids, member);

    const regrade = await call(kv, ids, owner, "PATCH", `${TRIP_PATH}/members/${member.id}`, {
      role: "viewer",
    });
    assertEquals(regrade.status, 200);
    const shared = (await list(kv, ids, member)).reservations.filter((r) => r.shared);
    assertEquals(shared.map((r) => r.shared?.role), ["viewer", "viewer"]);

    const ownerCannotLeave = await call(kv, ids, owner, "DELETE", `${TRIP_PATH}/members/me`);
    assertEquals(ownerCannotLeave.status, 400);

    const leave = await call(kv, ids, member, "DELETE", `${TRIP_PATH}/members/me`);
    assertEquals(leave.status, 200);
    assertEquals(names((await list(kv, ids, member)).reservations, true), []);
    assertEquals(names((await list(kv, ids, owner)).reservations, true), []);
    assertEquals((await list(kv, ids, owner)).tripShares, []);

    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp" });
    const remove = await call(kv, ids, owner, "DELETE", `${TRIP_PATH}/members/${member.id}`);
    assertEquals(remove.status, 200);
    assertEquals(names((await list(kv, ids, member)).reservations, true), []);
  });
});

Deno.test("trip share: whoever is taken out loses what the trip showed them, renamed since or not", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    const id = async (user: WebUser, service: string) =>
      (await list(kv, ids, user)).reservations.find((r) => r.service === service)!.id;
    const byHand = await id(owner, "白馬の宿");
    await call(kv, ids, owner, "POST", `/api/reservations/${byHand}/members`, { q: "m@x.jp" });
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp" });
    await accept(kv, ids, member);

    const patch = async (user: WebUser, service: string, trip: string | null) =>
      await call(kv, ids, user, "PATCH", `/api/reservations/${await id(user, service)}`, { trip });
    await patch(owner, "JAL665", "別府と由布院");
    await patch(member, "ホテル白菊", null);
    // A copy folded into another entry takes its people along, and the mark with them.
    const kept = await add(kv, ids, owner, "おにやまホテル 別館", null);
    await call(kv, ids, owner, "POST", `/api/reservations/${kept}/merge`, {
      from: await id(owner, "おにやまホテル"),
    });
    await patch(owner, "おにやまホテル 別館", null);
    assertEquals(names((await list(kv, ids, member)).reservations, true), [
      "JAL665",
      "おにやまホテル 別館",
      "白馬の宿",
    ]);

    await call(kv, ids, owner, "DELETE", `${TRIP_PATH}/members/${member.id}`);
    assertEquals(names((await list(kv, ids, member)).reservations, true), ["白馬の宿"]);
    assertEquals(names((await list(kv, ids, owner)).reservations, true), []);
  });
});

Deno.test("trip share: shares made before they were marked are found after a rename too", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp" });
    for (const prefix of [["resv_members"], ["shared_in"]]) {
      for await (const e of kv.list<{ trip?: string }>({ prefix })) {
        const { trip: _, ...row } = e.value;
        await kv.set(e.key, row);
      }
    }
    const flight = (await list(kv, ids, owner)).reservations.find((r) => r.service === "JAL665")!;
    await call(kv, ids, owner, "PATCH", `/api/reservations/${flight.id}`, { trip: "別府と由布院" });
    await call(kv, ids, owner, "DELETE", `${TRIP_PATH}/members/${member.id}`);
    assertEquals(names((await list(kv, ids, member)).reservations, true), []);
  });
});

Deno.test("trip share: one taken back by hand stays hidden when it leaves the trip", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp" });
    const flight = (await list(kv, ids, owner)).reservations.find((r) => r.service === "JAL665")!;
    const path = `/api/reservations/${flight.id}`;
    await call(kv, ids, owner, "DELETE", `${path}/members/${member.id}`);
    await call(kv, ids, owner, "PATCH", path, { trip: null });
    assertEquals(names((await list(kv, ids, member)).reservations, true), ["おにやまホテル"]);
  });
});

Deno.test("trip share: moved into another trip shared with the same person, it stays with that one", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    await add(kv, ids, owner, "初詣の宿", "正月");
    for (const path of [TRIP_PATH, `/api/trips/${encodeURIComponent("正月")}`]) {
      await call(kv, ids, owner, "POST", `${path}/members`, { q: "m@x.jp" });
    }
    const flight = (await list(kv, ids, owner)).reservations.find((r) => r.service === "JAL665")!;
    await call(kv, ids, owner, "PATCH", `/api/reservations/${flight.id}`, { trip: "正月" });
    await call(kv, ids, owner, "DELETE", `${TRIP_PATH}/members/${member.id}`);
    assertEquals(names((await list(kv, ids, member)).reservations, true), ["JAL665", "初詣の宿"]);
  });
});

Deno.test("trip share: a deleted account leaves no trip share behind", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp" });
    await deleteAccount(kv, member.id, ids);
    assertEquals((await list(kv, ids, owner)).tripShares, []);
    const rows: unknown[] = [];
    for await (const e of kv.list({ prefix: ["trip_member"] })) rows.push(e.key);
    assertEquals(rows, []);
  });
});

Deno.test("trip share: a 見るだけ member's party size stays in their own ledger", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const { owner, member } = await family(kv, ids);
    await call(kv, ids, owner, "PUT", TRIP_PATH, { people: 4 });
    await call(kv, ids, owner, "POST", `${TRIP_PATH}/members`, { q: "m@x.jp", role: "viewer" });
    await call(kv, ids, member, "PUT", TRIP_PATH, { people: 2 });
    assertEquals((await list(kv, ids, member)).trips.map((t) => t.people), [2]);
    assertEquals((await list(kv, ids, owner)).trips.map((t) => t.people), [4]);
  });
});
