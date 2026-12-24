/**
 * Saves production's ledger into a KV file on this machine: the backup, and
 * what a move to another host starts from. Production is only listed.
 *
 *   DENO_KV_ACCESS_TOKEN   organization access token (Deno Deploy org settings)
 *   PLANCEL_PROD_DB_ID     the Production timeline's database id; a path to a
 *                          KV file instead rehearses the whole run offline
 *
 * usage: deno task backup [folder]     (default ~/plancel-backup)
 *
 * The file opens with Deno.openKv(path). It carries the canary marker
 * (src/web/release-canary.ts), so an app started on it reaches nobody; a move
 * deletes that key. It holds the family's addresses and tokens: keep it out of
 * the repository and out of synced folders. Prints counts, never values.
 *
 * shortcut: KV does not list expiries, so sessions, day counters and waiting
 * notices lose theirs in the copy; clear those prefixes when a copy becomes a
 * live database.
 */
import { copyIntoCanary } from "../src/web/release-canary.ts";

const fail = (why: string): never => {
  console.error(why);
  Deno.exit(2);
};
const id = Deno.env.get("PLANCEL_PROD_DB_ID")?.trim() || fail("PLANCEL_PROD_DB_ID is not set");
const local = id.includes("/");
if (!local && !Deno.env.get("DENO_KV_ACCESS_TOKEN")?.trim()) {
  fail("DENO_KV_ACCESS_TOKEN is not set");
}

Deno.umask(0o077); // readable by this user only
const folder = Deno.args[0] ?? `${Deno.env.get("HOME")}/plancel-backup`;
await Deno.mkdir(folder, { recursive: true });
const now = Temporal.Now.zonedDateTimeISO("Asia/Tokyo");
const stamp = now.toString().slice(0, 16).replaceAll("-", "").replace("T", "-").replace(":", "");
const path = `${folder}/plancel-${stamp}.kv`;
if (await Deno.stat(path).then(() => true, () => false)) fail(`${path} already exists`);

// openKv would create a mistyped source, and the copy of nothing would look like a success.
if (local && !(await Deno.stat(id).then((f) => f.isFile, () => false))) fail(`no KV file at ${id}`);
const prod = await Deno.openKv(local ? id : `https://api.deno.com/v2/databases/${id}/connect`);
const part = `${path}.part`; // a copy that broke off never carries the real name
const file = await Deno.openKv(part);
try {
  // 10 at a time: one entry may be 64 KB, and one write may carry 800 KB.
  const mark = { copiedAt: now.toInstant().toString(), source: "production (backup)" };
  const copied = await copyIntoCanary(prod, file, mark, 10);
  const kinds = new Map<string, number>();
  for await (const e of file.list({ prefix: [] })) {
    const kind = String(e.key[0]);
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  console.log([...kinds].map(([k, n]) => `  ${k}: ${n}`).join("\n"));
  console.log(`${copied} entries`);
} finally {
  prod.close();
  file.close();
}
await Deno.rename(part, path);
console.log(`saved as ${path}`);
