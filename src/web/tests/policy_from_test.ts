// Where a cancellation policy was checked (docs/superpowers/specs/2026-12-02-policy-source-design.md).
import { assertEquals } from "jsr:@std/assert@^1.0.19";
import { nextPolicyFrom, webPolicyFromTextSchema, webReservationSchema } from "../store.ts";
import { samePolicy } from "../policy.ts";

const NOW = "2026-12-02T03:00:00.000Z";
const FIRST = {
  id: "R1",
  plan: null,
  service: "宿",
  startsAt: "2026-12-19T15:00:00+09:00",
  amount: 30000,
  policy: "free24",
  status: "confirmed",
  created_at: "2026-11-30T00:00:00.000Z",
  updated_at: "2026-11-30T00:00:00.000Z",
};
const cur = webReservationSchema.parse(FIRST);
const FROM = {
  text: "公式の規定ページ",
  at: "2026-12-01T00:00:00.000Z",
  checkedAt: null,
  checkedBy: null,
};
const withFrom = webReservationSchema.parse({ ...FIRST, policyFrom: FROM });

Deno.test("policyFrom: a row written before the field existed reads as no source", () => {
  assertEquals(cur.policyFrom, null);
});

Deno.test("policyFrom: a policy sent with a source gets that source, not yet checked", () => {
  assertEquals(nextPolicyFrom(cur, "free24", { policyFrom: "JR東日本 払戻し 340円" }, NOW, "母"), {
    text: "JR東日本 払戻し 340円",
    at: NOW,
    checkedAt: null,
    checkedBy: null,
  });
});

Deno.test("policyFrom: the same policy sent again without a source keeps the source", () => {
  assertEquals(nextPolicyFrom(withFrom, "free24", {}, NOW, "母"), FROM);
});

Deno.test("policyFrom: a different policy without a source drops it (a person changed it)", () => {
  assertEquals(nextPolicyFrom(withFrom, "none", {}, NOW, "母"), null);
});

Deno.test("policyFrom: checked marks who checked it and when", () => {
  assertEquals(nextPolicyFrom(withFrom, "free24", { policyChecked: true }, NOW, "母"), {
    ...FROM,
    checkedAt: NOW,
    checkedBy: "母",
  });
});

Deno.test("policyFrom: checked does nothing when there is no source", () => {
  assertEquals(nextPolicyFrom(cur, "free24", { policyChecked: true }, NOW, "母"), null);
});

Deno.test("policyFrom: an unknown policy never carries a source", () => {
  assertEquals(nextPolicyFrom(withFrom, "unknown", { policyFrom: "x" }, NOW, "母"), null);
});

Deno.test("policyFrom: a policy heard from the person is stored as already checked", () => {
  const r = nextPolicyFrom(
    null,
    "none",
    { policyFrom: "母さんに確認（12/2）", policyChecked: true },
    NOW,
    "母",
  );
  assertEquals(r?.checkedAt, NOW);
  assertEquals(r?.checkedBy, "母");
});

Deno.test("policyFrom: a different policy with checked but no source is a person's edit", () => {
  assertEquals(nextPolicyFrom(withFrom, "none", { policyChecked: true }, NOW, "母"), null);
});

Deno.test("policyFrom: an equal table and its preset name are the same policy", () => {
  assertEquals(samePolicy({ stages: [{ h: 24, pct: 0 }, { h: 0, pct: 100 }] }, "free24"), true);
  assertEquals(samePolicy("free24", "none"), false);
});

Deno.test("policyFrom text: one line, trimmed, 1 to 200 characters", () => {
  assertEquals(webPolicyFromTextSchema.parse("  a\n\n b  "), "a b");
  assertEquals(webPolicyFromTextSchema.safeParse(" \n ").success, false);
  assertEquals(webPolicyFromTextSchema.safeParse("x".repeat(201)).success, false);
  assertEquals(webPolicyFromTextSchema.parse("x".repeat(200)).length, 200);
});

Deno.test("policyFrom: the same policy and source sent again keeps the source and its check", () => {
  const checked = webReservationSchema.parse({
    ...FIRST,
    policyFrom: { ...FROM, checkedAt: "2026-12-01T09:00:00.000Z", checkedBy: "母" },
  });
  assertEquals(
    nextPolicyFrom(checked, "free24", { policyFrom: FROM.text }, NOW, "AI"),
    checked.policyFrom,
  );
  assertEquals(
    nextPolicyFrom(checked, "free24", { policyFrom: "別のページ" }, NOW, "AI")?.checkedAt,
    null,
  );
  assertEquals(
    nextPolicyFrom(checked, "none", { policyFrom: FROM.text }, NOW, "AI")?.checkedAt,
    null,
  );
});

Deno.test("log: an entry of a kind this version does not know is dropped alone", () => {
  const known = { at: NOW, by: null, byName: "母", what: "created" as const, note: null };
  const r = webReservationSchema.parse({
    ...FIRST,
    log: [known, { ...known, what: "later_kind" }, known],
  });
  assertEquals(r.log, [known, known]);
  assertEquals(webReservationSchema.parse({ ...FIRST, log: "broken" }).log, []);
});
