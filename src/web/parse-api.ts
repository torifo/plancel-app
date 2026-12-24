/**
 * `POST /api/parse` — the web UI's intake brain (owner 2026-07-16:
 * everything except LINE ships now).
 *
 * Runs the SAME parse pipeline as MCP/LINE (runParseChain: PII mask →
 * Groq → Gemini fallback → rule validation) on text pasted into the web
 * UI (確認メール貼り付け) or an image (スクショ読み取り, Gemini vision),
 * and returns fields pre-mapped to the web reservation shape so the UI
 * can open a prefilled confirmation form. The full ParseJob (raw LLM
 * responses included) is saved through `saveJob` for the replay corpus
 * (SDD §10.4) — observability only, a save failure never fails the
 * request.
 *
 * A parsed cancellation policy keeps its arbitrary stages: `fromCoreStages`
 * (src/web/policy.ts) is the one conversion into the web policy model, shared
 * with the LINE registration path.
 */
import { clipNotes } from "./notes.ts";
import { z } from "zod";
import type { Clock } from "../core/clock/mod.ts";
import type { ParseJob } from "../core/schema/mod.ts";
import { logger } from "../lib/log.ts";
import {
  allParsersFailed,
  impliedFreeBoundaryHours,
  mergedParsedOutput,
  missingFieldQuestions,
  parserFailures,
  runParseChain,
} from "../parse/mod.ts";
import type { ParseInput, Parser, ParserChainConfig } from "../parse/mod.ts";
import { readCappedBody, refuseTooLarge } from "./limits.ts";
import { fromCoreStages } from "./policy.ts";

export interface ParseApiDeps {
  parsers: Parser[];
  chainConfig: ParserChainConfig;
  clock: Clock;
  ids: { ulid(): string; nowIso(): string };
  /** Persists the ParseJob for the replay corpus (best-effort). */
  saveJob: (job: ParseJob) => Promise<void>;
  /** Counts one reading against this person's day; false once it is spent. */
  allowed: () => Promise<boolean>;
  /** Injectable log sink for tests; defaults to stdout. */
  logWrite?: (line: string) => void;
}

/**
 * Readings per person per day (JST), as many as LINE and forwarded mail get:
 * each one spends the free LLM quota everybody shares.
 */
export const PARSE_DAILY_CAP = 50;

/** A photo as a data URL: the page shrinks one to 1,600 px, and one it cannot shrink comes as taken. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

const parseReqSchema = z.object({
  type: z.enum(["text", "image"]).default("text"),
  content: z.string().min(1),
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

function readJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

export async function handleParseApi(req: Request, deps: ParseApiDeps): Promise<Response> {
  const log = logger("web.parse", deps.logWrite !== undefined ? { write: deps.logWrite } : {});
  const token = req.headers.get("x-plancel-token")?.trim();
  if (!token) return json({ error: "missing x-plancel-token" }, 400);
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  const { body, tooLarge } = await readCappedBody(req, MAX_BODY_BYTES);
  if (tooLarge) return refuseTooLarge();
  const parsed = parseReqSchema.safeParse(readJson(body));
  if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
  if (!await deps.allowed()) {
    return json({
      error: "rate limited",
      message:
        `読み取れるのは1日${PARSE_DAILY_CAP}件までです。続きは明日また試すか、手動で追加してください。`,
    }, 429);
  }

  const input: ParseInput = {
    type: parsed.data.type,
    content: parsed.data.content,
    correlation_id: `web-${deps.ids.ulid()}`,
  };
  const job = await runParseChain(input, deps.chainConfig, deps.parsers, deps.clock, {
    ulid: deps.ids.ulid,
    nowIso: deps.ids.nowIso,
  });

  // Every intake surface but this one already said how its parse went; this
  // one said nothing, so a provider that had stopped answering was invisible
  // from the outside for as long as nobody complained (ADR-13). The failures
  // carry the provider's own words, which is what names the cause.
  const failures = parserFailures(job);
  const outcome = {
    job_id: job.id,
    status: job.status,
    input_type: job.input_type,
    correlation_id: input.correlation_id,
    ...(failures.length > 0 ? { failures } : {}),
  };
  if (allParsersFailed(job)) log.error("no parser could answer", outcome);
  else if (failures.length > 0) log.warn("a parser could not answer", outcome);
  else log.info("parse job created", outcome);

  try {
    await deps.saveJob(job);
  } catch (err) {
    log.warn("saveJob failed (ignored)", { job_id: job.id, err: String(err) });
  }

  const merged = mergedParsedOutput(job);

  // 「N日前から◯%」型の無料境界は原文が決める（モデルの答えは1日ずれ得る）。
  const freeAt = input.type === "text" ? impliedFreeBoundaryHours(input.content) : null;
  const fields = {
    service: typeof merged.service_name === "string" ? merged.service_name : null,
    startsAt: typeof merged.starts_at === "string" ? merged.starts_at : null,
    // 宿のチェックアウト。終わった予約の判定に使う（./lifecycle.ts）ので、
    // 読み取れていたら捨てずにフォームまで運ぶ。
    endsAt: typeof merged.ends_at === "string" ? merged.ends_at : null,
    amount: typeof merged.amount_jpy === "number" ? merged.amount_jpy : null,
    policy: fromCoreStages(merged.cancellation_policy, freeAt),
    location: typeof merged.location === "string" ? merged.location : null,
    // メモは200字まで（./notes.ts）。読み取りが長く拾っても、フォームで弾かれないよう切る。
    notes: typeof merged.notes === "string" ? clipNotes(merged.notes) : null,
  };

  return json({
    status: job.status,
    job_id: job.id,
    fields,
    missing: missingFieldQuestions(job),
    // Why it failed, decided here rather than sniffed out of `detail` in the
    // browser: "no provider answered" asks the person to wait, "nothing could
    // be read" asks them to paste something else. `detail` stays for the
    // console — it is the provider's or the model's own English, never a
    // sentence to show a person.
    // "unavailable" can accompany needs_review too: the rule-based floor may
    // have filled the date while no model answered, and the person should
    // know the rest was not read, not merely missing.
    reason: allParsersFailed(job) ? "unavailable" : job.status === "failed" ? "unreadable" : null,
    detail: job.status === "failed" ? job.attempts.at(-1)?.raw_response ?? null : null,
  });
}
