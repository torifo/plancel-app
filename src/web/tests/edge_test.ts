import { assertEquals } from "jsr:@std/assert@^1.0.19";
import { atTheEdge } from "../edge.ts";

const INFO: Deno.ServeHandlerInfo<Deno.NetAddr> = {
  remoteAddr: { transport: "tcp", hostname: "127.0.0.1", port: 1 },
  completed: Promise.resolve(),
};

/** What the handler behind the edge received, and what came back out. */
async function through(req: Request, answer: () => Response = () => new Response("ok")) {
  let seen: { method: string; token: string | null; body: string } | null = null;
  const res = await atTheEdge(async (inner) => {
    seen = {
      method: inner.method,
      token: inner.headers.get("x-plancel-token"),
      body: await inner.text(),
    };
    return answer();
  })(req, INFO);
  return { res, seen: seen as { method: string; token: string | null; body: string } | null };
}

const post = (path: string, body: BodyInit) =>
  new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "x-plancel-token": "t" },
    body,
  });

Deno.test("edge: every answer says how to read it and who may frame it", async () => {
  const { res } = await through(
    new Request("http://localhost/"),
    () => new Response("<p>", { headers: { "content-type": "text/html; charset=utf-8" } }),
  );
  assertEquals(res.headers.get("content-type"), "text/html; charset=utf-8");
  assertEquals(res.headers.get("x-content-type-options"), "nosniff");
  assertEquals(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assertEquals(res.headers.get("content-security-policy")?.split("; "), [
    "object-src 'none'",
    "base-uri 'self'",
    // The portfolio shows /#demo in a frame.
    "frame-ancestors 'self' https://portorifo.riumu.net",
  ]);
  // It cannot name an allowed site, so it would refuse the portfolio's frame.
  assertEquals(res.headers.has("x-frame-options"), false);
});

Deno.test("edge: a login redirect keeps its cookie and its target", async () => {
  const { res } = await through(
    new Request("http://localhost/auth/callback"),
    () => new Response(null, { status: 302, headers: { location: "/", "set-cookie": "sid=1" } }),
  );
  assertEquals(res.status, 302);
  assertEquals(res.headers.get("location"), "/");
  assertEquals(res.headers.getSetCookie(), ["sid=1"]);
});

Deno.test("edge: a request inside its limit reaches the handler as it was sent", async () => {
  // The signature on a LINE webhook is over these exact bytes.
  const body = JSON.stringify({ events: [{ text: "予約 \\u2028 👨‍👩‍👧" }] });
  assertEquals((await through(post("/webhook", body))).seen, { method: "POST", token: "t", body });
  const get = await through(new Request("http://localhost/api/reservations"));
  assertEquals(get.seen, { method: "GET", token: null, body: "" });
});

Deno.test("edge: a body past its limit is refused before any handler sees it", async () => {
  const kb = (n: number) => "x".repeat(n * 1024);
  for (const path of ["/api/reservations", "/auth/login", "/api/reports", "/nothing"]) {
    assertEquals((await through(post(path, kb(64)))).res.status, 200, path);
    const over = await through(post(path, kb(65)));
    assertEquals([over.res.status, over.seen], [413, null], path);
    assertEquals(over.res.headers.get("x-content-type-options"), "nosniff");
  }
  // LINE batches messages.
  assertEquals((await through(post("/webhook", kb(900)))).res.status, 200);
  assertEquals((await through(post("/webhook", kb(1100)))).res.status, 413);
});

Deno.test("edge: a photo is not read here, before anyone knows who is sending it", async () => {
  const req = post("/api/parse", "x".repeat(100 * 1024));
  const res = await atTheEdge((inner) => {
    assertEquals(inner.bodyUsed, false);
    assertEquals(inner, req);
    return new Response(null, { status: 401 });
  })(req, INFO);
  assertEquals(res.status, 401);
});
