import { z } from "zod";
import { FailClosedError } from "./errors.js";

export const TASK_STATES = [
  "QUEUED",
  "TRIAGING",
  "IMPLEMENTING",
  "ANVIL_GATING",
  "VISUAL_QA",
  "REVIEWING",
  "AWAITING_HUMAN",
  "READY_TO_MERGE",
  "MERGED",
  "RELEASING",
  "SOAKING",
  "COMPLETED",
  "FAILED",
] as const;

export const TaskStateSchema = z.enum(TASK_STATES);
export type TaskState = z.infer<typeof TaskStateSchema>;

export const GitShaSchema = z
  .string()
  .regex(/^[0-9a-f]{7,64}$/i, "Expected hexadecimal Git commit SHA (7..64 chars)");

export const IsoTimestampSchema = z
  .string()
  .refine((val) => Number.isFinite(Date.parse(val)), "Expected valid ISO-8601 timestamp");

export const TaskPrioritySchema = z.number().int().min(0).max(3);
export type TaskPriority = z.infer<typeof TaskPrioritySchema>;

/**
 * Deterministic 13-state transition matrix.
 * Any state transition not explicitly listed here fails closed.
 */
export const ALLOWED_TASK_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> =
  Object.freeze({
    QUEUED: Object.freeze(["TRIAGING", "AWAITING_HUMAN", "FAILED"] as const),
    TRIAGING: Object.freeze(["IMPLEMENTING", "AWAITING_HUMAN", "FAILED"] as const),
    IMPLEMENTING: Object.freeze(["ANVIL_GATING", "AWAITING_HUMAN", "FAILED"] as const),
    ANVIL_GATING: Object.freeze([
      "IMPLEMENTING",
      "VISUAL_QA",
      "REVIEWING",
      "AWAITING_HUMAN",
      "FAILED",
    ] as const),
    VISUAL_QA: Object.freeze(["REVIEWING", "IMPLEMENTING", "AWAITING_HUMAN", "FAILED"] as const),
    REVIEWING: Object.freeze([
      "READY_TO_MERGE",
      "IMPLEMENTING",
      "AWAITING_HUMAN",
      "FAILED",
    ] as const),
    AWAITING_HUMAN: Object.freeze([
      "TRIAGING",
      "IMPLEMENTING",
      "ANVIL_GATING",
      "VISUAL_QA",
      "REVIEWING",
      "READY_TO_MERGE",
      "RELEASING",
      "FAILED",
    ] as const),
    READY_TO_MERGE: Object.freeze([
      "MERGED",
      "IMPLEMENTING",
      "AWAITING_HUMAN",
      "FAILED",
    ] as const),
    MERGED: Object.freeze(["RELEASING", "COMPLETED", "FAILED"] as const),
    RELEASING: Object.freeze(["SOAKING", "COMPLETED", "AWAITING_HUMAN", "FAILED"] as const),
    SOAKING: Object.freeze(["RELEASING", "COMPLETED", "FAILED"] as const),
    COMPLETED: Object.freeze([] as const),
    FAILED: Object.freeze(["QUEUED"] as const),
  });

export function isValidTaskTransition(from: TaskState, to: TaskState): boolean {
  return ALLOWED_TASK_TRANSITIONS[from].includes(to);
}

export function assertValidTaskTransition(from: TaskState, to: TaskState): void {
  if (!isValidTaskTransition(from, to)) {
    throw new FailClosedError(
      "INVALID_STATE_TRANSITION",
      `Illegal task state transition from "${from}" to "${to}"`,
      { details: { from, to, allowed: ALLOWED_TASK_TRANSITIONS[from] } },
    );
  }
}

export const TaskSchema = z
  .object({
    id: z.string().min(1).max(128),
    project_id: z.string().min(1).max(64),
    capsule_id: z.string().min(1).max(128).nullable(),
    title: z.string().min(1).max(280),
    source_issue_ref: z.string().min(1).max(256).nullable(),
    priority: TaskPrioritySchema,
    state: TaskStateSchema,
    previous_state: TaskStateSchema.nullable(),
    worktree_path: z.string().min(1).nullable(),
    branch_name: z.string().min(1).nullable(),
    base_sha: GitShaSchema.nullable(),
    candidate_sha: GitShaSchema.nullable(),
    reviewed_sha: GitShaSchema.nullable(),
    merged_sha: GitShaSchema.nullable(),
    active_ticket_id: z.string().min(1).max(128).nullable(),
    attempt_count: z.number().int().min(0),
    review_rejection_count: z.number().int().min(0),
    created_at: IsoTimestampSchema,
    updated_at: IsoTimestampSchema,
  })
  .strict();

export type Task = z.infer<typeof TaskSchema>;

export const PairedCapsuleStatusSchema = z.enum(["ACTIVE", "COMPLETED", "ABORTED"]);
export type PairedCapsuleStatus = z.infer<typeof PairedCapsuleStatusSchema>;

export const PairedCapsuleSchema = z
  .object({
    id: z.string().min(1).max(128),
    upstream_task_id: z.string().min(1).max(128),
    downstream_task_ids: z.array(z.string().min(1).max(128)).min(1),
    status: PairedCapsuleStatusSchema,
    created_at: IsoTimestampSchema,
    updated_at: IsoTimestampSchema,
  })
  .strict();

export type PairedCapsule = z.infer<typeof PairedCapsuleSchema>;
