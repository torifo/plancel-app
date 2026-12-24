/**
 * The ceilings every intake from outside shares (LINE, forwarded mail, the boot
 * beacon, reports): how much one message may carry, and how often one key may
 * be used in a day. Nothing in front of this app does either for it.
 *
 * No direct clock reads (FR-008): "today" comes from the caller.
 */

/**
 * Reads at most `max` bytes of a body — a request's, or an upstream answer's.
 * A larger one is reported rather than buffered: `text()` would materialize
 * whatever was sent.
 */
export async function readCappedBody(
  from: Pick<Request, "headers" | "body">,
  max: number,
): Promise<{ body: string; tooLarge: boolean }> {
  const declared = Number(from.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) {
    await from.body?.cancel();
    return { body: "", tooLarge: true };
  }
  const reader = from.body?.getReader();
  if (reader === undefined) return { body: "", tooLarge: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return { body: "", tooLarge: true };
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    joined.set(c, at);
    at += c.byteLength;
  }
  return { body: new TextDecoder().decode(joined), tooLarge: false };
}

/** The answer to a body past its limit. The page shows `message` as it is. */
export const refuseTooLarge = () =>
  Response.json({
    error: "too large",
    message:
      "送る内容が大きすぎます。写真は、小さくするかスクリーンショットにしてから、もう一度お試しください。",
  }, { status: 413 });

/** A count only has to outlive its own day; the day is in its key. */
const COUNT_TTL_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Lost races before giving up. More than one person's messages ever arrive
 * together, and few enough that a flood on an open route stays cheap in KV.
 */
const MAX_TRIES = 30;

/**
 * True when `key` may be used once more today (JST), and counts that use. The
 * write is checked against the count it read, so uses arriving together cannot
 * all pass on the same number.
 */
export async function underDailyCap(
  kv: Deno.Kv,
  key: Deno.KvKey,
  cap: number,
  nowIso: string,
): Promise<boolean> {
  const day = Temporal.Instant.from(nowIso).toZonedDateTimeISO("Asia/Tokyo").toPlainDate();
  const dayKey = [...key, day.toString()];
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const entry = await kv.get<number>(dayKey);
    const used = entry.value ?? 0;
    if (used >= cap) return false;
    const done = await kv.atomic().check(entry)
      .set(dayKey, used + 1, { expireIn: COUNT_TTL_MS }).commit();
    if (done.ok) return true;
  }
  return false;
}

/** LINE messages one person may get in a day about anything but a deadline. */
const LINE_EXTRA_DAILY_CAP = 3;

/**
 * True when `userId` may get one more LINE message today that is not a deadline
 * notice. Everybody shares LINE's free 200 a month, and once it runs out the
 * deadline notices stop for all of them.
 */
export const mayPushExtra = (kv: Deno.Kv, userId: string, nowIso: string): Promise<boolean> =>
  underDailyCap(kv, ["line_extra", userId], LINE_EXTRA_DAILY_CAP, nowIso);
