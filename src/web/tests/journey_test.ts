// The hand-off to 旅の軌跡 lives in web/index.html; its trip grouping and link are cut out and run here.
import { assertEquals } from "jsr:@std/assert@^1.0.19";

const HTML_URL = new URL("../../../web/index.html", import.meta.url);

function block(html: string, anchor: string): string {
  const start = html.indexOf(anchor);
  if (start < 0) throw new Error(`web/index.html に \`${anchor}\` が見つかりません。`);
  let depth = 0;
  for (let i = html.indexOf("{", start); i < html.length; i++) {
    if (html[i] === "{") depth++;
    else if (html[i] === "}" && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`\`${anchor}\` の終わりが見つかりません。`);
}

function statement(html: string, anchor: string): string {
  const start = html.indexOf(anchor);
  if (start < 0) throw new Error(`web/index.html に \`${anchor}\` が見つかりません。`);
  return html.slice(start, html.indexOf(";\n", start) + 1);
}

type Row = { trip?: string; startsAt: string; endsAt?: string | null };
type Trip = { trip: string; n: number; startMs: number; endMs: number };
type Api = { endedTrips(live: Row[], now: number): Trip[]; journeyHref(t: Trip): string };

async function load(): Promise<Api> {
  const html = await Deno.readTextFile(HTML_URL);
  const src = [
    statement(html, "const ISO_START ="),
    block(html, "const startMs = (r)"),
    statement(html, "const JST_OFF_MS ="),
    block(html, "function endOfJstDay(ms)"),
    statement(html, "const HAS_TZ ="),
    statement(html, "const instantMs ="),
    block(html, "function finishedAt(r)"),
    statement(html, "const isFinished ="),
    block(html, "function endedTrips(live, now)"),
    statement(html, "const jstYmd ="),
    statement(html, "const JOURNEY_NEW ="),
    block(html, "function journeyHref(t)"),
    "return { endedTrips, journeyHref };",
  ].join("\n");
  return new Function(src)() as Api;
}

const at = (s: string) => Date.parse(s);

Deno.test("journey: only trips whose every booking has ended, newest first", async () => {
  const { endedTrips } = await load();
  const live: Row[] = [
    { trip: "別府", startsAt: "2026-12-19T09:00:00+09:00" },
    { trip: "別府", startsAt: "2026-12-19T15:00:00+09:00", endsAt: "2026-12-20T10:00:00+09:00" },
    { trip: "敦賀", startsAt: "2026-12-15T08:00:00+09:00" },
    { trip: "来月", startsAt: "2026-12-15T08:00:00+09:00" },
    { trip: "来月", startsAt: "2027-01-10T08:00:00+09:00" },
    { startsAt: "2026-12-01T08:00:00+09:00" },
  ];
  // 12/20 の夜はまだ別府の最後の日。12/21 になって初めて終わる。
  assertEquals(endedTrips(live, at("2026-12-20T23:00:00+09:00")).map((t) => t.trip), ["敦賀"]);
  const ended = endedTrips(live, at("2026-12-21T00:00:01+09:00"));
  assertEquals(ended.map((t) => [t.trip, t.n]), [["別府", 2], ["敦賀", 1]]);
});

Deno.test("journey: the link carries the name and the Japan dates", async () => {
  const { endedTrips, journeyHref } = await load();
  const [t] = endedTrips([
    { trip: "12月 大分・別府&北九州", startsAt: "2026-12-19T00:30:00+09:00" },
    { trip: "12月 大分・別府&北九州", startsAt: "2026-12-20T21:00:00+09:00" },
  ], at("2026-12-22T00:00:00+09:00"));
  assertEquals(
    journeyHref(t!),
    "https://wanderpath-journey.megu.riumu.net/trips/new?from=plancel&title=" +
      encodeURIComponent("12月 大分・別府&北九州") + "&start=2026-12-19&end=2026-12-20",
  );
});
