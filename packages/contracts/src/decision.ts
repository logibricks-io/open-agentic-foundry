import { z } from "zod";
import { GitShaSchema, IsoTimestampSchema, TaskStateSchema } from "./task.js";

export const DECISION_CHANNELS = [
  "local-api",
  "github-comment",
  "wecom-card",
  "slack-webhook",
  "feishu-card",
] as const;

export const DecisionChannelSchema = z.enum(DECISION_CHANNELS);
export type DecisionChannel = z.infer<typeof DecisionChannelSchema>;

export const DECISION_REASONS = [
  "HARM_REDLINE",
  "SPEC_CONFLICT",
  "UX_CHANGE",
  "REVIEW_DEADLOCK",
  "SPIN_LOOP_DEADLOCK",
  "RELEASE_GATE",
] as const;

export const DecisionReasonSchema = z.enum(DECISION_REASONS);
export type DecisionReason = z.infer<typeof DecisionReasonSchema>;

export const DecisionTicketStatusSchema = z.enum([
  "OPEN",
  "RESOLVED",
  "EXPIRED",
  "SUPERSEDED",
]);
export type DecisionTicketStatus = z.infer<typeof DecisionTicketStatusSchema>;

export const DecisionOptionEffectSchema = z.enum([
  "RESUME",
  "APPROVE_REDLINE",
  "APPROVE_MERGE",
  "ABORT_TASK",
]);
export type DecisionOptionEffect = z.infer<typeof DecisionOptionEffectSchema>;

export const DecisionOptionSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
    label: z.string().min(1).max(80),
    description: z.string().min(1).max(300),
    effect: DecisionOptionEffectSchema,
    resume_state: TaskStateSchema.optional(),
    granted_redline_globs: z.array(z.string().min(1)).default([]),
  })
  .strict()
  .superRefine((opt, ctx) => {
    if (opt.effect !== "ABORT_TASK" && opt.resume_state === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["resume_state"],
        message: `Option "${opt.id}" with effect "${opt.effect}" requires an explicit resume_state`,
      });
    }
    if (opt.resume_state === "AWAITING_HUMAN") {
      ctx.addIssue({
        code: "custom",
        path: ["resume_state"],
        message: "DecisionOption resume_state cannot re-enter AWAITING_HUMAN directly",
      });
    }
  });

export type DecisionOption = z.infer<typeof DecisionOptionSchema>;

export const DecisionEvidenceLinkSchema = z
  .object({
    kind: z.enum(["diff", "video", "log", "doc"]),
    label: z.string().min(1).max(120),
    ref: z.string().min(1).max(1024),
  })
  .strict();

export type DecisionEvidenceLink = z.infer<typeof DecisionEvidenceLinkSchema>;

export const HmacHexSignatureSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/i, "Expected 64-character hex HMAC-SHA256 digest");

export const DecisionTicketSchema = z
  .object({
    id: z.string().min(1).max(128),
    task_id: z.string().min(1).max(128),
    project_id: z.string().min(1).max(64),
    reason: DecisionReasonSchema,
    status: DecisionTicketStatusSchema,
    tldr: z.string().min(10).max(600),
    base_head_sha: GitShaSchema,
    parked_from_state: TaskStateSchema,
    evidence_links: z.array(DecisionEvidenceLinkSchema).default([]),
    options: z.array(DecisionOptionSchema).min(1),
    notify_channels: z.array(DecisionChannelSchema).min(1),
    hmac_signature: HmacHexSignatureSchema,
    created_at: IsoTimestampSchema,
    expires_at: IsoTimestampSchema,
    resolved_at: IsoTimestampSchema.nullable(),
  })
  .strict()
  .superRefine((ticket, ctx) => {
    const optionIds = new Set<string>();
    for (const opt of ticket.options) {
      if (optionIds.has(opt.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["options"],
          message: `Duplicate decision option id "${opt.id}"`,
        });
      }
      optionIds.add(opt.id);
    }

    if (Date.parse(ticket.expires_at) <= Date.parse(ticket.created_at)) {
      ctx.addIssue({
        code: "custom",
        path: ["expires_at"],
        message: "DecisionTicket expires_at must be strictly after created_at",
      });
    }
  });

export type DecisionTicket = z.infer<typeof DecisionTicketSchema>;

export const DecisionResolutionSchema = z
  .object({
    id: z.string().min(1).max(128),
    ticket_id: z.string().min(1).max(128),
    task_id: z.string().min(1).max(128),
    selected_option_id: z.string().min(1).max(48),
    actor_id: z.string().min(1).max(128),
    channel: DecisionChannelSchema,
    delivery_id: z.string().min(1).max(256),
    reviewed_head_sha: GitShaSchema,
    guidance_note: z.string().max(2000).optional(),
    granted_redline_globs: z.array(z.string().min(1)).default([]),
    hmac_verified: z.literal(true),
    raw_payload_sha256: HmacHexSignatureSchema,
    resolved_at: IsoTimestampSchema,
  })
  .strict();

export type DecisionResolution = z.infer<typeof DecisionResolutionSchema>;
