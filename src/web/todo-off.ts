/**
 * 今日やることから外したもの（人ごと）: 「あとで」は until まで、「出さない」は until null。
 *   ["todo_off", userId, key] → TodoOff   key = "<kind>:<reservation id or box key>"
 */
import { z } from "zod";

const NS = "todo_off";
const DAY = 24 * 60 * 60 * 1000;

export const todoOffInputSchema = z.object({
  /** What the to-do said, so the 外しているやること list can name it after the row is gone. */
  label: z.string().trim().min(1).max(120),
  until: z.string().datetime({ offset: true }).nullable().default(null),
  note: z.string().trim().max(200).transform((v) => (v === "" ? null : v)).nullable().default(null),
});
export const todoOffSchema = todoOffInputSchema.extend({ key: z.string(), at: z.string() });
export type TodoOff = z.infer<typeof todoOffSchema>;

export const todoKeySchema = z.string().min(3).max(200).regex(/^[a-z]+:.+$/);

export async function setTodoOff(
  kv: Deno.Kv,
  userId: string,
  key: string,
  input: z.infer<typeof todoOffInputSchema>,
  nowIso: string,
): Promise<TodoOff> {
  const value: TodoOff = { key, at: nowIso, ...input };
  // 「あとで」は期限の翌日に自然に消える。「出さない」は残る（戻すまで）。
  const expireIn = input.until === null
    ? undefined
    : Math.max(DAY, Date.parse(input.until) - Date.parse(nowIso) + DAY);
  await kv.set([NS, userId, key], value, expireIn === undefined ? {} : { expireIn });
  return value;
}

export async function clearTodoOff(kv: Deno.Kv, userId: string, key: string): Promise<void> {
  await kv.delete([NS, userId, key]);
}

/** What `userId` has taken off the list and is still off (a passed 「あとで」 is not). */
export async function listTodoOff(kv: Deno.Kv, userId: string, nowIso: string): Promise<TodoOff[]> {
  const now = Date.parse(nowIso);
  const out: TodoOff[] = [];
  for await (const e of kv.list({ prefix: [NS, userId] })) {
    const parsed = todoOffSchema.safeParse(e.value);
    if (!parsed.success) continue;
    if (parsed.data.until !== null && Date.parse(parsed.data.until) <= now) continue;
    out.push(parsed.data);
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}
