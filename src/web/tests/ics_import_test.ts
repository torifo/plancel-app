// The calendar (.ics) import lives in web/index.html; its parser is cut out and run here.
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

type Ev = { summary: string; startsAt: string; endsAt: string | null; location: string | null };

async function loadParser(): Promise<(text: string) => Ev[]> {
  const html = await Deno.readTextFile(HTML_URL);
  const src = [
    block(html, "function unescapeIcs(s)"),
    "const bareDay = (s) => /^\\d{4}-\\d{2}-\\d{2}$/.test(s);",
    block(html, "function zonedToUtcMs("),
    block(html, "function icsDateToIso("),
    block(html, "function parseIcs(text)"),
    "return parseIcs;",
  ].join("\n");
  return new Function(src)() as (text: string) => Ev[];
}

const ics = (lines: string[]) =>
  ["BEGIN:VCALENDAR", "BEGIN:VEVENT", ...lines, "END:VEVENT", "END:VCALENDAR"].join("\r\n");

Deno.test("ics: a TZID time is read in that zone, not the device's", async () => {
  const parse = await loadParser();
  const [ev] = parse(ics(["SUMMARY:NY dinner", "DTSTART;TZID=America/New_York:20270110T090000"]));
  // 2027-01-10 09:00 in New York (UTC-5) is 14:00 UTC.
  assertEquals(ev!.startsAt, "2027-01-10T14:00:00.000Z");
  // The morning summer time starts (03:30 is already UTC-4).
  const [dst] = parse(ics(["SUMMARY:NY", "DTSTART;TZID=America/New_York:20270314T033000"]));
  assertEquals(dst!.startsAt, "2027-03-14T07:30:00.000Z");
});

Deno.test("ics: an event the calendar cancelled is not offered as a booking", async () => {
  const parse = await loadParser();
  assertEquals(
    parse(ics(["SUMMARY:中止の会", "STATUS:CANCELLED", "DTSTART:20271219T060000Z"])),
    [],
  );
});

Deno.test("ics: DTEND is carried, and an all-day end is the last day, not the day after", async () => {
  const parse = await loadParser();
  const [timed] = parse(ics(["SUMMARY:宿", "DTSTART:20271219T060000Z", "DTEND:20271220T010000Z"]));
  assertEquals(timed!.endsAt, "2027-12-20T01:00:00.000Z");
  const [days] = parse(
    ics(["SUMMARY:旅行", "DTSTART;VALUE=DATE:20271219", "DTEND;VALUE=DATE:20271221"]),
  );
  assertEquals([days!.startsAt, days!.endsAt], ["2027-12-19", "2027-12-20"]);
  const [oneDay] = parse(
    ics(["SUMMARY:食事", "DTSTART;VALUE=DATE:20271219", "DTEND;VALUE=DATE:20271220"]),
  );
  assertEquals(oneDay!.endsAt, null);
});
