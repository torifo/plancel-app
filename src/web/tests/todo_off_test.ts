import { assertEquals } from "jsr:@std/assert@^1.0.19";
import { handleWebApi } from "../api.ts";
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

async function call(
  kv: Deno.Kv,
  ids: ReturnType<typeof makeAuthIds>,
  user: WebUser | null,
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
    user === null ? { ledger: "L" } : { user, ledger: user.ledgerId },
  );
  return { status: res.status, body: await res.json().catch(() => null) };
}

Deno.test("todo-off: あとで and 出さない are listed with the reason until taken back", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await getOrCreateUserByEmail(kv, "o@x.jp", ids);
    const later = new Date(Date.parse(ids.nowIso()) + 3 * 86400000).toISOString();
    const put = await call(kv, ids, u, "PUT", "/api/todo-off/book%3AR1", {
      label: "空港バス を予約する",
      until: later,
      note: "12/5にまとめて取る",
    });
    assertEquals(put.status, 200);
    await call(kv, ids, u, "PUT", "/api/todo-off/policy%3AR2", {
      label: "宿 の規定を入れる",
      until: null,
    });
    let list = (await call(kv, ids, u, "GET", "/api/reservations")).body.todoOff;
    assertEquals(list.map((t: { key: string; note: string | null }) => [t.key, t.note]).sort(), [
      ["book:R1", "12/5にまとめて取る"],
      ["policy:R2", null],
    ]);
    assertEquals((await call(kv, ids, u, "DELETE", "/api/todo-off/book%3AR1")).status, 200);
    list = (await call(kv, ids, u, "GET", "/api/reservations")).body.todoOff;
    assertEquals(list.map((t: { key: string }) => t.key), ["policy:R2"]);
  });
});

Deno.test("todo-off: a passed あとで is not listed; bad keys and anonymous callers are refused", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const u = await getOrCreateUserByEmail(kv, "o@x.jp", ids);
    const past = new Date(Date.parse(ids.nowIso()) - 60000).toISOString();
    await call(kv, ids, u, "PUT", "/api/todo-off/book%3AR1", { label: "x", until: past });
    assertEquals((await call(kv, ids, u, "GET", "/api/reservations")).body.todoOff, []);
    assertEquals(
      (await call(kv, ids, u, "PUT", "/api/todo-off/nokind", { label: "x" })).status,
      404,
    );
    assertEquals(
      (await call(kv, ids, null, "PUT", "/api/todo-off/book%3AR1", { label: "x" })).status,
      403,
    );
  });
});
