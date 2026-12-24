import { assertEquals, assertStringIncludes } from "jsr:@std/assert@^1.0.19";
import { buildWebApiServer } from "../web_api_tools.ts";
import { VirtualClock } from "../../core/clock/virtual.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

interface Captured {
  method: string;
  url: string;
  body: unknown;
}

function fakeApi(): { calls: Captured[]; fetchFn: typeof fetch } {
  const calls: Captured[] = [];
  const fetchFn = ((input: URL | RequestInfo, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(input instanceof Request ? input.url : input),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  }) as typeof fetch;
  return { calls, fetchFn };
}

async function withClient(
  fetchFn: typeof fetch,
  fn: (client: Client) => Promise<void>,
): Promise<void> {
  const server = buildWebApiServer({
    baseUrl: "https://plancel.test",
    token: "tok-1",
    fetchFn,
    // The rows here are dated around 2026-12-20; a real clock past that day hid them as finished.
    clock: new VirtualClock("2026-12-10T00:00:00Z"),
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}

Deno.test("web-api MCP tools call the reservation API with the personal token", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const tools = await client.listTools();
    const names = tools.tools.map((t: { name: string }) => t.name).sort();
    assertEquals(names, [
      "answer_suggestion",
      "cancel_reservation",
      "choose_reservation",
      "confirm_reservation",
      "create_reservation",
      "delete_policy_template",
      "delete_reservation",
      "drop_reservation",
      "list_policy_templates",
      "list_reservation_members",
      "list_reservations",
      "lookup_policy_template",
      "merge_reservations",
      "open_in_browser",
      "pair_with_plancel",
      "pairing_status",
      "restore_reservation",
      "save_policy_template",
      "set_member_role",
      "set_trip_member_role",
      "set_trip_people",
      "share_reservation",
      "share_trip",
      "suggest_to_owner",
      "unpair_plancel",
      "unshare_reservation",
      "unshare_trip",
      "update_reservation",
    ]);

    await client.callTool({ name: "list_reservations", arguments: {} });
    await client.callTool({
      name: "create_reservation",
      arguments: { service: "鮨", startsAt: "2026-08-01T19:00:00+09:00", confirmed: true },
    });
    await client.callTool({ name: "confirm_reservation", arguments: { id: "R1" } });
    await client.callTool({
      name: "update_reservation",
      arguments: { id: "R1", location: "六本木" },
    });

    assertEquals(calls[0]?.url, "https://plancel.test/api/reservations");
    // create reads the list first (duplicate check, issue #5), then posts.
    assertEquals(calls[1]?.method, "GET");
    assertEquals(calls[2]?.method, "POST");
    assertEquals(
      (calls[2]?.body as { service: string; confirmed: boolean }).confirmed,
      true,
    );
    assertEquals(calls[3]?.url, "https://plancel.test/api/reservations/R1/confirm");
    assertEquals(calls[4]?.method, "PATCH");
    assertEquals((calls[4]?.body as { location: string }).location, "六本木");
  });
});

Deno.test("web-api MCP tools drive the sharing API, including the role grant", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    // Role omitted -> the API's read-only default travels explicitly.
    await client.callTool({
      name: "share_reservation",
      arguments: { id: "R1", q: "m@x.jp" },
    });
    await client.callTool({
      name: "share_reservation",
      arguments: { id: "R1", q: "e@x.jp", role: "editor" },
    });
    await client.callTool({
      name: "set_member_role",
      arguments: { id: "R1", userId: "U9", role: "editor" },
    });
    await client.callTool({ name: "list_reservation_members", arguments: { id: "R1" } });
    await client.callTool({
      name: "unshare_reservation",
      arguments: { id: "R1", userId: "U9" },
    });

    assertEquals(calls[0]?.method, "POST");
    assertEquals(calls[0]?.url, "https://plancel.test/api/reservations/R1/members");
    assertEquals(calls[0]?.body, { q: "m@x.jp", role: "viewer" });
    assertEquals(calls[1]?.body, { q: "e@x.jp", role: "editor" });
    assertEquals(calls[2]?.method, "PATCH");
    assertEquals(calls[2]?.url, "https://plancel.test/api/reservations/R1/members/U9");
    assertEquals(calls[2]?.body, { role: "editor" });
    assertEquals(calls[3]?.url, "https://plancel.test/api/reservations/R1/members");
    assertEquals(calls[4]?.method, "DELETE");

    // An unknown role is rejected locally, without touching the API.
    const bad = await client.callTool({
      name: "set_member_role",
      arguments: { id: "R1", userId: "U9", role: "admin" },
    });
    assertEquals(bad.isError, true);
    assertEquals(calls.length, 5);
  });
});

Deno.test("web-api MCP tools drive the policy-template API with encoded facility names", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    await client.callTool({
      name: "save_policy_template",
      arguments: { facility: "湖畔の湯宿 蛍", policy: { stages: [{ h: 120, pct: 0 }] } },
    });
    // The h=0 stage is missing, so the tool rejects locally (no API call).
    assertEquals(calls.length, 0);

    await client.callTool({
      name: "save_policy_template",
      arguments: { facility: "湖畔の湯宿 蛍", policy: "free24" },
    });
    await client.callTool({ name: "lookup_policy_template", arguments: { facility: "翠嶺館" } });
    await client.callTool({ name: "list_policy_templates", arguments: {} });
    await client.callTool({ name: "delete_policy_template", arguments: { facility: "翠嶺館" } });

    const enc = encodeURIComponent("湖畔の湯宿 蛍");
    assertEquals(calls[0]?.method, "PUT");
    assertEquals(calls[0]?.url, `https://plancel.test/api/policy-templates/${enc}`);
    assertEquals(calls[0]?.body, { policy: "free24" }); // facility travels in the path only
    assertEquals(
      calls[1]?.url,
      `https://plancel.test/api/policy-templates/lookup?service=${encodeURIComponent("翠嶺館")}`,
    );
    assertEquals(calls[2]?.url, "https://plancel.test/api/policy-templates");
    assertEquals(calls[3]?.method, "DELETE");

    // "unknown" is not part of the template tool's schema at all.
    const unknown = await client.callTool({
      name: "save_policy_template",
      arguments: { facility: "宿", policy: "unknown" },
    });
    assertEquals(unknown.isError, true);
    assertEquals(calls.length, 4);
  });
});

Deno.test("web-api MCP tools surface validation errors without calling the API", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const res = await client.callTool({ name: "create_reservation", arguments: {} });
    assertEquals(res.isError, true);
    assertStringIncludes(JSON.stringify(res.content), "service");
    assertEquals(calls.length, 0);
  });
});

// ---- device pairing from the tool side (issue #1) ----

function pairingHarness(opts: { token: string | null; state: "idle" | "pending" | "denied" }) {
  const events: string[] = [];
  let current = opts.state === "pending"
    ? {
      kind: "pending" as const,
      userCode: "WXYZ-2345",
      verificationUri: "https://plancel.test/#pair",
      expiresAtMs: 0,
    }
    : { kind: opts.state } as { kind: "idle" | "denied" };
  let token = opts.token;
  const cfg = {
    baseUrl: "https://plancel.test",
    token: () => Promise.resolve(token),
    pairing: {
      start: (force?: boolean) => {
        events.push(`start${force ? ":force" : ""}`);
        if (current.kind !== "denied" || force) {
          current = {
            kind: "pending",
            userCode: "WXYZ-2345",
            verificationUri: "https://plancel.test/#pair",
            expiresAtMs: 0,
          };
        }
        return Promise.resolve(current);
      },
      forget: () => {
        events.push("forget");
        token = null;
        current = { kind: "idle" };
        return Promise.resolve();
      },
      current: () => current,
    },
  };
  return { cfg, events, setToken: (t: string | null) => (token = t) };
}

async function withPairedClient(
  cfg: Parameters<typeof buildWebApiServer>[0],
  fn: (client: Client) => Promise<void>,
) {
  const server = buildWebApiServer(cfg);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

Deno.test("pairing: an unpaired tool call returns the code and instructions at once, no API call", async () => {
  const { calls, fetchFn } = fakeApi();
  const { cfg, events } = pairingHarness({ token: null, state: "idle" });
  await withPairedClient({ ...cfg, fetchFn }, async (client) => {
    const r = await client.callTool({ name: "list_reservations", arguments: {} });
    assertEquals((r as { isError?: boolean }).isError, true);
    assertStringIncludes(textOf(r), "WXYZ-2345");
    // The steps quote the web UI's own heading, so read it from there.
    const html = await Deno.readTextFile(new URL("../../../web/index.html", import.meta.url));
    const heading = /id="pairSec">\s*<div class="sec-h">([^<]+)</.exec(html)?.[1] ?? "(no heading)";
    assertStringIncludes(textOf(r), heading);
    // The token never appears, and the ledger API was never hit.
    assertEquals(calls.length, 0);
    assertEquals(events, ["start"]);
  });
});

Deno.test("pairing: once paired, tools call the API with the paired token", async () => {
  const { calls, fetchFn } = fakeApi();
  const { cfg } = pairingHarness({ token: "paired-secret", state: "idle" });
  const seen: string[] = [];
  const spy = ((input: URL | RequestInfo, init?: RequestInit) => {
    seen.push(String((init?.headers as Record<string, string>)["x-plancel-token"]));
    return fetchFn(input, init);
  }) as typeof fetch;
  await withPairedClient({ ...cfg, fetchFn: spy }, async (client) => {
    const r = await client.callTool({ name: "list_reservations", arguments: {} });
    assertEquals((r as { isError?: boolean }).isError, undefined);
    assertEquals(calls.length, 1);
    assertEquals(seen, ["paired-secret"]);
  });
});

Deno.test("pairing: a 401 drops the credentials and says to re-pair; the next call starts over", async () => {
  const { cfg, events } = pairingHarness({ token: "stale", state: "idle" });
  const fetchFn =
    (() =>
      Promise.resolve(new Response('{"error":"login required"}', { status: 401 }))) as typeof fetch;
  await withPairedClient({ ...cfg, fetchFn }, async (client) => {
    const r = await client.callTool({ name: "list_reservations", arguments: {} });
    assertStringIncludes(textOf(r), "連携が解除されています");
    assertEquals(events, ["forget"]);
    const again = await client.callTool({ name: "list_reservations", arguments: {} });
    assertStringIncludes(textOf(again), "WXYZ-2345");
    assertEquals(events, ["forget", "start"]);
  });
});

Deno.test("pairing: denied is not retried on its own; force starts over; status and unpair", async () => {
  const { fetchFn } = fakeApi();
  const { cfg, events } = pairingHarness({ token: null, state: "denied" });
  await withPairedClient({ ...cfg, fetchFn }, async (client) => {
    const r = await client.callTool({ name: "list_reservations", arguments: {} });
    assertStringIncludes(textOf(r), "拒否されました");
    const forced = await client.callTool({ name: "pair_with_plancel", arguments: { force: true } });
    assertStringIncludes(textOf(forced), "WXYZ-2345");
    assertEquals(events, ["start", "start:force"]);
    const status = await client.callTool({ name: "pairing_status", arguments: {} });
    assertStringIncludes(textOf(status), "WXYZ-2345");
    const un = await client.callTool({ name: "unpair_plancel", arguments: {} });
    assertStringIncludes(textOf(un), "連携を消しました");
    assertEquals(events.at(-1), "forget");
  });
});

Deno.test("pairing: a fixed env token never enters the pairing flow", async () => {
  const { calls, fetchFn } = fakeApi();
  await withPairedClient(
    { baseUrl: "https://plancel.test", token: "env-secret", fetchFn },
    async (client) => {
      const r = await client.callTool({ name: "pair_with_plancel", arguments: {} });
      assertStringIncludes(textOf(r), "固定接続");
      await client.callTool({ name: "list_reservations", arguments: {} });
      assertEquals(calls.length, 1);
    },
  );
});

Deno.test("web-api MCP: a natural-language startsAt is refused before any API call (issue #2)", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const created = await client.callTool({
      name: "create_reservation",
      arguments: { service: "鮨", startsAt: "10月27日 19時" },
    });
    assertEquals(created.isError, true);
    const text = (created.content as { text: string }[])[0]!.text;
    assertStringIncludes(text, "2026-10-27T19:00:00+09:00");

    const edited = await client.callTool({
      name: "update_reservation",
      arguments: { id: "R1", startsAt: "来週の金曜" },
    });
    assertEquals(edited.isError, true);
    assertEquals(calls.length, 0, "the API never sees an unreadable date");

    // The tool description tells the model how to hand over a date.
    const tools = await client.listTools();
    const create = tools.tools.find((t: { name: string }) => t.name === "create_reservation")!;
    const schema = JSON.stringify(create.inputSchema);
    assertStringIncludes(schema, "ISO 8601");
    assertStringIncludes(schema, "JST");
  });
});

Deno.test("web-api MCP: create_reservation tells the model how a policy is decided (issue #4)", async () => {
  const { fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const tools = await client.listTools();
    const create = tools.tools.find((t: { name: string }) => t.name === "create_reservation")!;
    // Known → pass it; unknown → omit and the facility's saved template applies;
    // still unknown → ask the user and fill it in with update_reservation.
    assertStringIncludes(create.description!, "施設の既定規定");
    assertStringIncludes(create.description!, "update_reservation");
  });
});

Deno.test("pairing_status names the ledger it talks to: the production one the phone shows (issue #3)", async () => {
  const { fetchFn } = fakeApi();
  // Paired through the phone.
  const { cfg } = pairingHarness({ token: "paired-secret", state: "idle" });
  const paired = {
    ...cfg,
    pairing: {
      ...cfg.pairing,
      current: () => ({ kind: "paired" as const, account: { label: "@torifo" } }),
    },
  };
  await withPairedClient({ ...paired, fetchFn }, async (client) => {
    const r = await client.callTool({ name: "pairing_status", arguments: {} });
    assertStringIncludes(textOf(r), "本番の台帳");
    assertStringIncludes(textOf(r), "@torifo");
    assertStringIncludes(textOf(r), "スマホ");
  });
  // Fixed token from env: still the production ledger.
  await withClient(fetchFn, async (client) => {
    const r = await client.callTool({ name: "pairing_status", arguments: {} });
    assertStringIncludes(textOf(r), "本番の台帳");
  });
});

Deno.test("web-api MCP: a negative or fractional amount is refused before any API call (issue #5)", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    for (const amount of [-500, 1.5]) {
      const r = await client.callTool({
        name: "create_reservation",
        arguments: { service: "鮨", startsAt: "2026-10-27T19:00:00+09:00", amount },
      });
      assertEquals(r.isError, true, `${amount}`);
    }
    assertEquals(calls.length, 0);
  });
});

// ---- what the model sees (issues #5, #6) ----

const ROW = {
  id: "R1",
  plan: null,
  service: "鮨 さいとう",
  startsAt: "2026-12-20T10:00:00.000Z",
  endsAt: null,
  amount: 30000,
  location: null,
  policy: "staged",
  status: "candidate",
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-01T00:00:00.000Z",
  updated_by: "01USER",
};

/** A fake API whose answers the test chooses per request. */
function scriptedApi(
  answer: (method: string, url: string, body: unknown) => { status: number; json: unknown },
) {
  const calls: Captured[] = [];
  const fetchFn = ((input: URL | RequestInfo, init?: RequestInit) => {
    const call = {
      method: init?.method ?? "GET",
      url: String(input instanceof Request ? input.url : input),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const a = answer(call.method, call.url, call.body);
    return Promise.resolve(new Response(JSON.stringify(a.json), { status: a.status }));
  }) as typeof fetch;
  return { calls, fetchFn };
}

const parsed = (r: unknown) => JSON.parse(textOf(r));

Deno.test("web-api MCP: list_reservations answers in JST with deadlines, filtered and trimmed", async () => {
  const { fetchFn } = scriptedApi(() => ({ status: 200, json: { reservations: [ROW] } }));
  await withClient(fetchFn, async (client) => {
    const out = parsed(await client.callTool({ name: "list_reservations", arguments: {} }));
    assertEquals(out.count, 1);
    assertEquals(out.reservations[0].startsAt, "2026-12-20T19:00:00+09:00");
    assertEquals(out.reservations[0].freeUntil, "2026-12-13T23:59:59+09:00");
    assertEquals(out.reservations[0].updated_by, undefined);
    const none = parsed(
      await client.callTool({ name: "list_reservations", arguments: { status: ["cancelled"] } }),
    );
    assertEquals(none.count, 0);
  });
});

Deno.test("web-api MCP: an API error code comes with a Japanese next step (issue #5)", async () => {
  const { fetchFn } = scriptedApi(() => ({ status: 404, json: { error: "user_not_found" } }));
  await withClient(fetchFn, async (client) => {
    const r = await client.callTool({
      name: "share_reservation",
      arguments: { id: "R1", q: "x@example.com" },
    });
    assertEquals(r.isError, true);
    assertStringIncludes(parsed(r).hint, "未登録");
  });
});

Deno.test("pairing_status with a token from env names the ledger instead of saying 'not paired'", async () => {
  // main.ts always passes `pairing`; with PLANCEL_API_TOKEN the pairing state
  // stays idle while the token works. The answer used to be 「連携していません」.
  const { fetchFn } = fakeApi();
  const { cfg } = pairingHarness({ token: "env-token", state: "idle" });
  await withPairedClient({ ...cfg, fetchFn }, async (client) => {
    const r = await client.callTool({ name: "pairing_status", arguments: {} });
    assertStringIncludes(textOf(r), "接続先");
    assertStringIncludes(textOf(r), "plancel.test");
    assertEquals(textOf(r).includes("連携していません"), false);
    // pair_with_plancel says the same, not a loop of 「呼ぶとコードが出ます」.
    const pair = await client.callTool({ name: "pair_with_plancel", arguments: {} });
    assertStringIncludes(textOf(pair), "接続先");
    assertEquals(textOf(pair).includes("連携していません"), false);
  });
  // A local server is not 「本番」.
  await withPairedClient(
    { ...cfg, baseUrl: "http://localhost:18097", fetchFn },
    async (client) => {
      const r = await client.callTool({ name: "pairing_status", arguments: {} });
      assertStringIncludes(textOf(r), "開発用");
      assertEquals(textOf(r).includes("本番"), false);
    },
  );
});

Deno.test("web-api MCP: descriptions say how stages, plans and 要キャンセル work", async () => {
  const { fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const { tools } = await client.listTools();
    const tool = (name: string) => tools.find((t: { name: string }) => t.name === name)!;
    const props = tool("create_reservation").inputSchema.properties as Record<
      string,
      { description: string }
    >;
    // 「3日前まで無料、そのあと50%、当日100%」 written out, so `h` is not guessed.
    assertStringIncludes(
      props.policy!.description,
      '{"h":72,"pct":0},{"h":24,"pct":50},{"h":0,"pct":100}',
    );
    assertStringIncludes(props.plan!.description, "同じプラン名の中で確定できるのは1件");
    const confirm = tool("confirm_reservation").description!;
    assertStringIncludes(confirm, "お店にキャンセルの連絡");
    assertStringIncludes(confirm, "cancel_reservation");
  });
});

Deno.test("web-api MCP: endsAt says a date alone is enough", async () => {
  const { fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const { tools } = await client.listTools();
    for (const name of ["create_reservation", "update_reservation"]) {
      const props = tools.find((t: { name: string }) => t.name === name)!.inputSchema
        .properties as Record<string, { description: string }>;
      assertStringIncludes(props.endsAt!.description, "日付だけ");
      assertStringIncludes(props.endsAt!.description, "2026-12-20");
    }
  });
});

Deno.test("web-api MCP: notes, trip and timeTentative travel to the API on create and update", async () => {
  const { calls, fetchFn } = scriptedApi((method) =>
    method === "GET"
      ? { status: 200, json: { reservations: [] } }
      : { status: 201, json: { reservation: ROW, policySource: "explicit" } }
  );
  await withClient(fetchFn, async (client) => {
    await client.callTool({
      name: "create_reservation",
      arguments: {
        service: "別府の宿",
        startsAt: "2026-12-19T15:30:00+09:00",
        endsAt: "2026-12-20",
        notes: "夕朝食付き",
        trip: "別府旅行",
        timeTentative: true,
      },
    });
    await client.callTool({
      name: "update_reservation",
      arguments: { id: "R1", timeTentative: false, notes: null },
    });
    const post = calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;
    assertEquals([post.notes, post.trip, post.timeTentative], ["夕朝食付き", "別府旅行", true]);
    const patch = calls.find((c) => c.method === "PATCH")!.body as Record<string, unknown>;
    assertEquals(patch, { timeTentative: false, notes: null });

    const { tools } = await client.listTools();
    const props = tools.find((t: { name: string }) => t.name === "create_reservation")!
      .inputSchema.properties as Record<string, { description: string }>;
    // The two groupings are told apart where the model chooses between them.
    assertStringIncludes(props.trip!.description, "全部使う");
    assertStringIncludes(props.plan!.description, "trip");
    assertStringIncludes(props.timeTentative!.description, "仮");
  });
});

Deno.test("web-api MCP: a look-alike is reported, never blocked (owner 2026-11-12)", async () => {
  const { calls, fetchFn } = scriptedApi((method) =>
    method === "GET"
      ? { status: 200, json: { reservations: [ROW] } }
      : { status: 201, json: { reservation: { ...ROW, id: "R2" }, policySource: "explicit" } }
  );
  await withClient(fetchFn, async (client) => {
    // The same place at the same instant: a family may book it twice on purpose.
    const same = parsed(
      await client.callTool({
        name: "create_reservation",
        arguments: { service: "鮨さいとう", startsAt: "2026-12-20T19:00:00+09:00" },
      }),
    );
    assertEquals(same.reservation.id, "R2");
    assertEquals(same.warning, "duplicate");
    assertEquals(same.similar.id, "R1");
    assertStringIncludes(same.hint, "登録しました");

    // The same place that day at another hour.
    const sameDay = parsed(
      await client.callTool({
        name: "create_reservation",
        arguments: { service: "鮨さいとう", startsAt: "2026-12-20T18:00:00+09:00" },
      }),
    );
    assertEquals(sameDay.reservation.id, "R2");
    assertEquals(sameDay.warning, "possible_duplicate");

    // Nothing alike: no warning, no `similar`.
    const other = parsed(
      await client.callTool({
        name: "create_reservation",
        arguments: { service: "別の店", startsAt: "2026-12-20T19:00:00+09:00" },
      }),
    );
    assertEquals([other.warning, other.similar], [undefined, undefined]);
    assertEquals(calls.filter((c) => c.method === "POST").length, 3);
  });
});

Deno.test("web-api MCP: open_in_browser asks the API for a one-use view link", async () => {
  const { calls, fetchFn } = scriptedApi(() => ({
    status: 200,
    json: { url: "https://plancel.test/auth/view?c=abc", expiresInSec: 60, viewOnly: true },
  }));
  await withClient(fetchFn, async (client) => {
    const out = parsed(await client.callTool({ name: "open_in_browser", arguments: {} }));
    assertEquals(out.url, "https://plancel.test/auth/view?c=abc");
    assertEquals(calls[0]?.method, "POST");
    assertEquals(calls[0]?.url, "https://plancel.test/auth/device/view-link");
    const { tools } = await client.listTools();
    const d = tools.find((t: { name: string }) => t.name === "open_in_browser")!.description!;
    assertStringIncludes(d, "閲覧専用");
  });
});

Deno.test("web-api MCP: merge_reservations folds one entry into another through the API", async () => {
  const { calls, fetchFn } = scriptedApi(() => ({
    status: 200,
    json: { reservation: ROW, filled: ["amount"], removedId: "R9" },
  }));
  await withClient(fetchFn, async (client) => {
    const out = parsed(
      await client.callTool({
        name: "merge_reservations",
        arguments: { keepId: "R1", removeId: "R9" },
      }),
    );
    assertEquals(out.removedId, "R9");
    assertEquals(calls[0]?.method, "POST");
    assertEquals(calls[0]?.url, "https://plancel.test/api/reservations/R1/merge");
    assertEquals(calls[0]?.body, { from: "R9" });
    const { tools } = await client.listTools();
    const d = tools.find((t: { name: string }) => t.name === "merge_reservations")!.description!;
    assertStringIncludes(d, "ユーザーに確かめて");
  });
});

Deno.test("web-api MCP: choose_reservation takes one stay over the others through the API", async () => {
  const { calls, fetchFn } = scriptedApi(() => ({
    status: 200,
    json: {
      reservation: ROW,
      affected: [{ id: "R9", service: "別の宿", status: "to_cancel" }],
      needsOwner: [{ id: "R7", service: "母の宿", ownerDisplayName: "母", need: "cancel" }],
    },
  }));
  await withClient(fetchFn, async (client) => {
    const out = parsed(
      await client.callTool({
        name: "choose_reservation",
        arguments: { id: "R1", overIds: ["R9", "R7"] },
      }),
    );
    assertEquals(out.needsOwner[0].need, "cancel");
    assertEquals(calls[0]?.method, "POST");
    assertEquals(calls[0]?.url, "https://plancel.test/api/reservations/R1/choose");
    assertEquals(calls[0]?.body, { over: ["R9", "R7"] });
    // No ids to drop → refused before the API is called.
    const bad = await client.callTool({ name: "choose_reservation", arguments: { id: "R1" } });
    assertEquals(bad.isError, true);
    assertEquals(calls.length, 1);
    const { tools } = await client.listTools();
    const d = tools.find((t: { name: string }) => t.name === "choose_reservation")!.description!;
    assertStringIncludes(d, "needsOwner");
    const list = tools.find((t: { name: string }) => t.name === "list_reservations")!.description!;
    assertStringIncludes(list, "overlaps");
  });
});

Deno.test("web-api MCP: suggest_to_owner proposes to the owner, or withdraws", async () => {
  const { calls, fetchFn } = scriptedApi(() => ({ status: 200, json: { ok: true } }));
  await withClient(fetchFn, async (client) => {
    await client.callTool({
      name: "suggest_to_owner",
      arguments: { id: "R7", action: "cancel", note: "バスで行ける" },
    });
    await client.callTool({
      name: "suggest_to_owner",
      arguments: { id: "R7", action: "withdraw" },
    });
    assertEquals(calls.map((c) => [c.method, c.url, c.body]), [
      ["POST", "https://plancel.test/api/reservations/R7/suggest", {
        action: "cancel",
        note: "バスで行ける",
      }],
      ["DELETE", "https://plancel.test/api/reservations/R7/suggest", undefined],
    ]);
    const bad = await client.callTool({
      name: "suggest_to_owner",
      arguments: { id: "R7", action: "maybe" },
    });
    assertEquals(bad.isError, true);
    const { tools } = await client.listTools();
    const d = tools.find((t: { name: string }) => t.name === "suggest_to_owner")!.description!;
    assertStringIncludes(d, "持ち主");
    const u = tools.find((t: { name: string }) => t.name === "update_reservation")!;
    assertStringIncludes(JSON.stringify(u.inputSchema), "希望順");
    // A plan name is matched across trips, so the model is told to keep each trip's names apart.
    assertStringIncludes(JSON.stringify(u.inputSchema), "別の旅行");
    const leave = tools.find((t: { name: string }) => t.name === "unshare_reservation")!;
    assertStringIncludes(leave.description!, '"me"');
  });
});

Deno.test("web-api MCP: answer_suggestion accepts or declines a family member's proposal", async () => {
  const { calls, fetchFn } = scriptedApi(() => ({ status: 200, json: { ok: true } }));
  await withClient(fetchFn, async (client) => {
    await client.callTool({ name: "answer_suggestion", arguments: { id: "R7", answer: "accept" } });
    await client.callTool({
      name: "answer_suggestion",
      arguments: { id: "R7", answer: "decline", action: "cancel" },
    });
    assertEquals(calls.map((c) => [c.method, c.url, c.body]), [
      ["POST", "https://plancel.test/api/reservations/R7/suggest/accept", undefined],
      ["DELETE", "https://plancel.test/api/reservations/R7/suggest", { action: "cancel" }],
    ]);
    const bad = await client.callTool({
      name: "answer_suggestion",
      arguments: { id: "R7", answer: "maybe" },
    });
    assertEquals(bad.isError, true);
    assertEquals(calls.length, 2);
  });
});

Deno.test("web-api MCP: set_trip_people and drop_reservation reach the API", async () => {
  const { calls, fetchFn } = scriptedApi(() => ({ status: 200, json: { ok: true } }));
  await withClient(fetchFn, async (client) => {
    await client.callTool({ name: "set_trip_people", arguments: { trip: "別府 旅行", people: 4 } });
    await client.callTool({
      name: "set_trip_people",
      arguments: { trip: "別府 旅行", people: null },
    });
    await client.callTool({ name: "drop_reservation", arguments: { id: "R1" } });
    await client.callTool({
      name: "drop_reservation",
      arguments: { id: "R2", reason: "日程変更" },
    });
    assertEquals(calls.map((c) => [c.method, c.url, c.body]), [
      ["PUT", "https://plancel.test/api/trips/%E5%88%A5%E5%BA%9C%20%E6%97%85%E8%A1%8C", {
        people: 4,
      }],
      ["PUT", "https://plancel.test/api/trips/%E5%88%A5%E5%BA%9C%20%E6%97%85%E8%A1%8C", {
        people: null,
      }],
      ["POST", "https://plancel.test/api/reservations/R1/drop", { reason: null }],
      ["POST", "https://plancel.test/api/reservations/R2/drop", { reason: "日程変更" }],
    ]);
    const { tools } = await client.listTools();
    const create = tools.find((t: { name: string }) => t.name === "create_reservation")!;
    assertStringIncludes(JSON.stringify(create.inputSchema), "何人分");
    assertStringIncludes(JSON.stringify(create.inputSchema), "JAL スペシャルセイバー");
    assertStringIncludes(create.description!, "予約ごとに1件ずつ");
    const list = tools.find((t: { name: string }) => t.name === "list_reservations")!.description!;
    assertStringIncludes(list, "split");
  });
});

Deno.test("web-api MCP: bookings register one flight bought in parts as one row per booking", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const res = await client.callTool({
      name: "create_reservation",
      arguments: {
        service: "JAL665",
        kind: "flight",
        startsAt: "2026-12-19T12:05:00+09:00",
        from: "羽田",
        to: "大分",
        trip: "別府旅行",
        fare: "JAL スペシャルセイバー",
        confirmed: true,
        bookings: [
          { people: 2, amount: 28000, ref: "ABC123" },
          { people: 2, amount: 31960, ref: "DEF456", fare: "JAL セイバー" },
        ],
      },
    });
    assertEquals(res.isError, undefined);
    // The look-alike check reads the list once, then one POST per booking.
    assertEquals(calls.map((c) => c.method), ["GET", "POST", "POST"]);
    const bodies = calls.slice(1).map((c) => c.body as Record<string, unknown>);
    assertEquals(bodies.map((b) => [b.people, b.amount, b.ref, b.fare]), [
      [2, 28000, "ABC123", "JAL スペシャルセイバー"],
      [2, 31960, "DEF456", "JAL セイバー"],
    ]);
    // What the flight is, and the trip, are on both; the list of parts is not sent on.
    for (const b of bodies) {
      assertEquals([b.service, b.from, b.to, b.trip, b.confirmed], [
        "JAL665",
        "羽田",
        "大分",
        "別府旅行",
        true,
      ]);
      assertEquals("bookings" in b, false);
    }
    assertStringIncludes(JSON.stringify(res.content), "2件の予約として登録しました");
  });
});

Deno.test("web-api MCP: bookings refuse seats given twice, and a plan, before anything is registered", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const base = {
      service: "JAL665",
      kind: "flight",
      startsAt: "2026-12-19T12:05:00+09:00",
      bookings: [{ people: 2 }, { people: 2 }],
    };
    const twice = await client.callTool({
      name: "create_reservation",
      arguments: { ...base, people: 4 },
    });
    assertEquals(twice.isError, true);
    assertStringIncludes(JSON.stringify(twice.content), "bookings の中の予約ごとに");
    const plan = await client.callTool({
      name: "create_reservation",
      arguments: { ...base, plan: "行きの便" },
    });
    assertEquals(plan.isError, true);
    assertStringIncludes(JSON.stringify(plan.content), "plan は付けない");
    assertEquals(calls.filter((c) => c.method === "POST").length, 0);
  });
});

Deno.test("web-api MCP: a note over 200 characters is refused with what to do instead", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const res = await client.callTool({
      name: "create_reservation",
      arguments: { service: "宿", startsAt: "2026-12-19T15:00:00+09:00", notes: "あ".repeat(201) },
    });
    assertEquals(res.isError, true);
    assertStringIncludes(JSON.stringify(res.content), "メモは200字まで");
    assertEquals(calls.length, 0);
  });
});

Deno.test("web-api MCP tools share a whole trip", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    await client.callTool({
      name: "share_trip",
      arguments: { trip: "12月 別府旅行", q: "fam", role: "editor" },
    });
    await client.callTool({
      name: "set_trip_member_role",
      arguments: { trip: "12月 別府旅行", userId: "U9", role: "viewer" },
    });
    await client.callTool({
      name: "unshare_trip",
      arguments: { trip: "12月 別府旅行", userId: "me" },
    });
    await client.callTool({ name: "share_trip", arguments: { trip: "12月 別府旅行", q: "me" } });

    const path =
      "https://plancel.test/api/trips/12%E6%9C%88%20%E5%88%A5%E5%BA%9C%E6%97%85%E8%A1%8C";
    assertEquals(calls[0]?.method, "POST");
    assertEquals(calls[0]?.url, `${path}/members`);
    assertEquals(calls[0]?.body, { q: "fam", role: "editor" });
    assertEquals(calls[1]?.method, "PATCH");
    assertEquals(calls[1]?.url, `${path}/members/U9`);
    assertEquals(calls[1]?.body, { role: "viewer" });
    assertEquals(calls[2]?.method, "DELETE");
    assertEquals(calls[2]?.url, `${path}/members/me`);
    assertEquals([calls[3]?.method, calls[3]?.url], ["POST", `${path}/members/me`]);
  });
});

const SRC = "JR東日本 払戻し: 発車前まで手数料340円";

Deno.test("web-api MCP: a concrete policy without a source is refused before the API is called", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const upd = await client.callTool({
      name: "update_reservation",
      arguments: { id: "R1", policy: "free24" },
    });
    assertEquals(upd.isError, true);
    assertStringIncludes(JSON.stringify(upd.content), "policyFrom");
    const crt = await client.callTool({
      name: "create_reservation",
      arguments: { service: "宿", startsAt: "2026-12-19T15:00:00+09:00", policy: "none" },
    });
    assertEquals(crt.isError, true);
    assertEquals(calls.filter((c) => c.method !== "GET").length, 0);
  });
});

Deno.test("web-api MCP: unknown needs no source; a source and a check travel to the API", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    await client.callTool({
      name: "update_reservation",
      arguments: { id: "R1", policy: "unknown" },
    });
    await client.callTool({
      name: "update_reservation",
      arguments: { id: "R1", policy: "none", policyFrom: SRC, policyChecked: true },
    });
    await client.callTool({
      name: "create_reservation",
      arguments: {
        service: "宿",
        startsAt: "2026-12-19T15:00:00+09:00",
        policy: "none",
        policyFrom: SRC,
      },
    });
    const patches = calls.filter((c) => c.method === "PATCH").map((c) => c.body);
    assertEquals(patches[0], { policy: "unknown" });
    assertEquals(patches[1], { policy: "none", policyFrom: SRC, policyChecked: true });
    const post = calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;
    assertEquals([post.policy, post.policyFrom], ["none", SRC]);
  });
});

Deno.test("web-api MCP: bookings carry the policy and its source to every row", async () => {
  const { calls, fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const base = {
      service: "JAL665",
      kind: "flight",
      startsAt: "2026-12-19T12:05:00+09:00",
      policy: "free24",
      policyFrom: SRC,
    };
    await client.callTool({
      name: "create_reservation",
      arguments: {
        ...base,
        bookings: [{ people: 2 }, { people: 2, policy: "none", policyFrom: "別の出典" }],
      },
    });
    const posts = calls.filter((c) => c.method === "POST").map((c) =>
      c.body as Record<string, unknown>
    );
    assertEquals(posts.map((p) => [p.policy, p.policyFrom]), [["free24", SRC], [
      "none",
      "別の出典",
    ]]);
    const bad = await client.callTool({
      name: "create_reservation",
      arguments: {
        service: "JAL665",
        startsAt: "2026-12-19T12:05:00+09:00",
        bookings: [{ people: 2 }, { people: 2, policy: "none" }],
      },
    });
    assertEquals(bad.isError, true);
  });
});

Deno.test("web-api MCP: the tools ask for a source instead of saying never to fill a policy", async () => {
  const { fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const tools = (await client.listTools()).tools;
    const create = tools.find((t: { name: string }) => t.name === "create_reservation")!;
    assertStringIncludes(create.description!, "policyFrom");
    assertEquals(create.description!.includes("規定はユーザーに確認して"), false);
    const tpl = tools.find((t: { name: string }) => t.name === "save_policy_template")!;
    assertStringIncludes(tpl.description!, "確かめていない");
  });
});

Deno.test("web-api MCP: bookings with the same ref are said to look like a re-entry, not separate parts", async () => {
  const { fetchFn } = fakeApi();
  await withClient(fetchFn, async (client) => {
    const res = await client.callTool({
      name: "create_reservation",
      arguments: {
        service: "JAL665",
        kind: "flight",
        startsAt: "2026-12-19T12:05:00+09:00",
        bookings: [{ people: 2, ref: "ABC123" }, { people: 3, ref: "abc123" }],
      },
    });
    assertStringIncludes(JSON.stringify(res.content), "入れ直した重なりに見えます");
  });
});
