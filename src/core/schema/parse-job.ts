/**
 * ParseJob — multi-LLM parse pipeline bookkeeping (SDD §3.5, §10.4).
 *
 * `attempts[].output` is a partial Reservation; it is defined structurally
 * (rather than via reservationSchema.partial()) because parser output is
 * pre-validation and may contain arbitrary/incomplete shapes that still need
 * to be captured for replay (SDD §10.4).
 */
import { z } from "zod";
import { correlationIdSchema, isoDateTimeSchema, ulidSchema } from "./common.ts";
import { reservationSchema } from "./reservation.ts";

export const fieldConflictSchema = z.object({
  field: z.string().min(1),
  options: z.array(
    z.object({
      parser: z.string().min(1),
      value: z.unknown(),
    }),
  ),
});

export type FieldConflict = z.infer<typeof fieldConflictSchema>;

export const parseAttemptSchema = z.object({
  parser: z.string().min(1),
  raw_response: z.string(),
  output: reservationSchema.partial().nullable(),
  validation_errors: z.array(z.string()),
  correlation_id: correlationIdSchema,
});

export type ParseAttempt = z.infer<typeof parseAttemptSchema>;

export const parseJobStatusSchema = z.enum(["parsed", "needs_review", "resolved", "failed"]);
export type ParseJobStatus = z.infer<typeof parseJobStatusSchema>;

export const parseJobInputTypeSchema = z.enum(["text", "image"]);
export type ParseJobInputType = z.infer<typeof parseJobInputTypeSchema>;

export const parserReviewReasonSchema = z.enum([
  "validation_warning",
  "multiple_calendar_dates",
  "checkin_checkout",
  "location_omitted",
  "policy_omitted",
  /** The model's starts_at falls on a day the text never names (ADR-15). */
  "date_not_in_text",
]);
export type ParserReviewReason = z.infer<typeof parserReviewReasonSchema>;

export const parseJobSchema = z.object({
  id: ulidSchema,
  input_type: parseJobInputTypeSchema,
  raw_input: z.string(),
  attempts: z.array(parseAttemptSchema),
  status: parseJobStatusSchema,
  conflicts: z.array(fieldConflictSchema),
  /** Why a valid primary parse was sent to a second provider. Absent on
   * historical jobs and on the ordinary single-provider path. */
  review_reasons: z.array(parserReviewReasonSchema).optional(),
  /** Who sent the input — the only person whose LINE choice buttons may resolve
   * this job. Absent on jobs LINE did not create and on historical ones. */
  created_by: z.string().min(1).optional(),
  created_at: isoDateTimeSchema,
});

export type ParseJob = z.infer<typeof parseJobSchema>;
