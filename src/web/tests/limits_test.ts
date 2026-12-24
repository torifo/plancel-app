import { assertEquals } from "jsr:@std/assert@^1.0.19";
import { readCappedBody, underDailyCap } from "../limits.ts";

async function withKv(fn: (kv: Deno.Kv) => Promise<void>) {
  const kv = await Deno.openKv(":memory:");
  try {
    await fn(kv);
  } finally {
    kv.close();
  }
}

Deno.test("underDailyCap: uses arriving together are each counted, and never pass the cap", async () => {
  await withKv(async (kv) => {
    const together = async (n: number, cap: number) =>
      (await Promise.all(
        Array.from({ length: n }, () => underDailyCap(kv, ["r", cap], cap, "2026-08-01T03:00:00Z")),
      )).filter((ok) => ok).length;
    assertEquals(await together(30, 5), 5);
    assertEquals(await together(30, 50), 30);
  });
});

Deno.test("underDailyCap: the count is per key and starts over at midnight in Japan", async () => {
  await withKv(async (kv) => {
    const at = (who: string, now: string) => underDailyCap(kv, ["r", who], 1, now);
    assertEquals(await at("a", "2026-08-01T14:59:00Z"), true); // 8/1 23:59 JST
    assertEquals(await at("a", "2026-08-01T14:59:30Z"), false);
    assertEquals(await at("b", "2026-08-01T14:59:30Z"), true);
    assertEquals(await at("a", "2026-08-01T15:00:00Z"), true); // 8/2 00:00 JST
  });
});

/** A body with no content-length, the way a chunked request arrives. */
const chunked = (chunks: string[], onPull: () => void = () => {}) => {
  const left = chunks.map((c) => new TextEncoder().encode(c));
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        onPull();
        const next = left.shift();
        if (next === undefined) controller.close();
        else controller.enqueue(next);
      },
    }, { highWaterMark: 0 }),
  );
};

Deno.test("readCappedBody: a body inside the limit comes back whole", async () => {
  const req = new Request("http://localhost/", { method: "POST", body: "予約" });
  assertEquals(await readCappedBody(req, 6), { body: "予約", tooLarge: false });
  assertEquals(await readCappedBody(chunked(["ab", "cd"]), 4), { body: "abcd", tooLarge: false });
  assertEquals(await readCappedBody(new Response(null), 4), { body: "", tooLarge: false });
});

Deno.test("readCappedBody: a body past the limit is dropped, and reading stops there", async () => {
  const declared = new Request("http://localhost/", {
    method: "POST",
    headers: { "content-length": "5" },
    body: "abcde",
  });
  assertEquals(await readCappedBody(declared, 4), { body: "", tooLarge: true });
  let pulls = 0;
  const endless = chunked(Array.from({ length: 1000 }, () => "abcd"), () => pulls++);
  assertEquals(await readCappedBody(endless, 10), { body: "", tooLarge: true });
  assertEquals(pulls <= 4, true, `read ${pulls} chunks`);
});
