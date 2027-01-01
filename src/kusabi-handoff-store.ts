/**
 * TypeScript Store layer for `0003_scope_handoff.up.sql` (within-scope cross-seat handoff decisions).
 * Reuses `runCommonSeatCall` short-transaction boundary, S4 clock/ID injection, S7 idempotency digest/no-retry,
 * and `common-seat-errors.ts` single-owner error mapping.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { failure, type SeatFailure } from "./common-seat-errors.js";
import {
  parseWith,
  runCommonSeatCall,
  type CommonSeatStoreOptions,
  type VerifiedSeat,
} from "./common-seat-store.js";

const verifiedSeat = z.object({
  scope_id: z.string(),
  principal_ref: z.string(),
  seat_ref: z.string(),
  binding_ref: z.string(),
  binding_generation: z.number().int(),
});

const scopeHandoffRecord = z.object({
  id: z.string(),
  source_principal_ref: z.string(),
  source_seat_ref: z.string(),
  target_seat_ref: z.string().nullable(),
  decision_text: z.string(),
  context_text: z.string().nullable(),
  project_name: z.string().nullable(),
  status: z.string(),
  created_at_ms: z.number().int(),
  acknowledged_seat_ref: z.string().nullable(),
  acknowledged_at_ms: z.number().int().nullable(),
  tags: z.array(z.string()),
});

const publishResultSchema = z.object({
  handoff_decision_id: z.string(),
  created_at_ms: z.number().int(),
  idempotent_replay: z.boolean(),
});

const listResultSchema = z.object({
  decisions: z.array(scopeHandoffRecord),
  verified: verifiedSeat,
});

const ackResultSchema = z.object({
  handoff_decision_id: z.string(),
  status: z.enum(["acknowledged", "superseded"]),
  acknowledged_by_seat_ref: z.string(),
  acknowledged_at_ms: z.number().int(),
});

const publishInputSchema = z.object({
  handoffDecisionId: z.uuid(),
  targetSeatRef: z.uuid().nullish(),
  idempotencyKey: z.string().min(1).max(128),
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  decision: z.string(),
  context: z.string().nullish(),
  project: z.string().nullish(),
  tags: z.array(z.object({ id: z.uuid(), text: z.string() })),
});

const listInputSchema = z.object({
  sourceSeatRef: z.uuid().nullish(),
  project: z.string().nullish(),
  tags: z.array(z.string()).optional(),
  includeResolved: z.boolean().optional(),
  limit: z.number().int().default(20),
});

const ackInputSchema = z.object({
  handoffDecisionId: z.uuid(),
  nextStatus: z.enum(["acknowledged", "superseded"]),
});

export type ScopeHandoffRecord = z.infer<typeof scopeHandoffRecord>;
export type PublishHandoffDecisionInput = z.input<typeof publishInputSchema>;
export type ListScopeHandoffDecisionsInput = z.input<typeof listInputSchema>;
export type AckHandoffDecisionInput = z.input<typeof ackInputSchema>;

export type PublishHandoffDecisionResult =
  | { ok: true; handoffDecisionId: string; createdAtMs: number; idempotentReplay: boolean }
  | SeatFailure;
export type ListScopeHandoffDecisionsResult =
  | { ok: true; decisions: ScopeHandoffRecord[]; verified: VerifiedSeat }
  | SeatFailure;
export type AckHandoffDecisionResult =
  | {
      ok: true;
      handoffDecisionId: string;
      status: "acknowledged" | "superseded";
      acknowledgedBySeatRef: string;
      acknowledgedAtMs: number;
    }
  | SeatFailure;

export interface KusabiHandoffStore {
  publishHandoffDecision(input: PublishHandoffDecisionInput): Promise<PublishHandoffDecisionResult>;
  listScopeHandoffDecisions(input?: ListScopeHandoffDecisionsInput): Promise<ListScopeHandoffDecisionsResult>;
  ackHandoffDecision(input: AckHandoffDecisionInput): Promise<AckHandoffDecisionResult>;
}

const PUBLISH_SQL =
  "SELECT kusabi.publish_scope_handoff_decision($1::json, $2::text, $3::json, $4::uuid, $5::text, $6::text, $7::text, $8::text, $9::text, $10::text, $11::uuid[], $12::text[]) AS result";
const LIST_SQL =
  "SELECT kusabi.list_scope_handoff_decisions($1::json, $2::text, $3::json, $4::text, $5::text, $6::text[], $7::boolean, $8::int) AS result";
const ACK_SQL =
  "SELECT kusabi.acknowledge_scope_handoff_decision($1::json, $2::text, $3::json, $4::uuid, $5::text) AS result";

const invalidInput = (): SeatFailure => failure("invalid_input", "input");

export function computeHandoffRequestDigest(input: {
  targetSeatRef?: string | null;
  decision: string;
  context?: string | null;
  project?: string | null;
  tags: ReadonlyArray<{ text: string }>;
}): string {
  const canonical = JSON.stringify({
    targetSeatRef: input.targetSeatRef ?? null,
    decision: input.decision,
    context: input.context ?? null,
    project: input.project ?? null,
    tags: input.tags.map((t) => t.text).sort(),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function createKusabiHandoffStore(options: CommonSeatStoreOptions): KusabiHandoffStore {
  return {
    async publishHandoffDecision(raw) {
      const parsed = publishInputSchema.safeParse(raw);
      if (!parsed.success) return invalidInput();
      const input = parsed.data;
      const digest = input.requestDigest ?? computeHandoffRequestDigest(input);
      const parseOut = parseWith(publishResultSchema);
      const outcome = await runCommonSeatCall(options, {
        sql: PUBLISH_SQL,
        limitMs: (limits) => limits.toolMs,
        write: true,
        values: (v) => [
          v.context,
          v.scopeId,
          v.expectedActor,
          input.handoffDecisionId,
          input.targetSeatRef ?? null,
          input.idempotencyKey,
          digest,
          input.decision,
          input.context ?? null,
          input.project ?? null,
          input.tags.map((t) => t.id),
          input.tags.map((t) => t.text),
        ],
        parse: parseOut,
      });
      return outcome.ok
        ? {
            ok: true,
            handoffDecisionId: outcome.value.handoff_decision_id,
            createdAtMs: outcome.value.created_at_ms,
            idempotentReplay: outcome.value.idempotent_replay,
          }
        : outcome;
    },

    async listScopeHandoffDecisions(raw = {}) {
      const parsed = listInputSchema.safeParse(raw);
      if (!parsed.success) return invalidInput();
      const input = parsed.data;
      const outcome = await runCommonSeatCall(options, {
        sql: LIST_SQL,
        limitMs: (limits) => limits.readMs,
        write: false,
        values: (v) => [
          v.context,
          v.scopeId,
          v.expectedActor,
          input.sourceSeatRef ?? null,
          input.project ?? null,
          input.tags ?? null,
          input.includeResolved ?? false,
          input.limit,
        ],
        parse: parseWith(listResultSchema),
      });
      return outcome.ok ? { ok: true, ...outcome.value } : outcome;
    },

    async ackHandoffDecision(raw) {
      const parsed = ackInputSchema.safeParse(raw);
      if (!parsed.success) return invalidInput();
      const input = parsed.data;
      const parseOut = parseWith(ackResultSchema);
      const outcome = await runCommonSeatCall(options, {
        sql: ACK_SQL,
        limitMs: (limits) => limits.toolMs,
        write: true,
        values: (v) => [v.context, v.scopeId, v.expectedActor, input.handoffDecisionId, input.nextStatus],
        parse: (result) => {
          const val = parseOut(result);
          return val !== null && val.handoff_decision_id === input.handoffDecisionId && val.status === input.nextStatus
            ? val
            : null;
        },
      });
      return outcome.ok
        ? {
            ok: true,
            handoffDecisionId: outcome.value.handoff_decision_id,
            status: outcome.value.status,
            acknowledgedBySeatRef: outcome.value.acknowledged_by_seat_ref,
            acknowledgedAtMs: outcome.value.acknowledged_at_ms,
          }
        : outcome;
    },
  };
}
