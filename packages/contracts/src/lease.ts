import { z } from "zod";
import { IsoTimestampSchema, TaskStateSchema } from "./task.js";

export const ResourceKeySchema = z
  .string()
  .regex(
    /^(?:task:[A-Za-z0-9._-]+|slot:(?:light|heavy):\d+|mirror:[A-Za-z0-9._-]+|issue:[A-Za-z0-9._-]+:[A-Za-z0-9._/#-]+)$/,
    "Expected canonical resource_key (task:<id>, slot:light:<n>, slot:heavy:<n>, mirror:<projectId>, or issue:<projectId>:<ref>)",
  );

export type ResourceKey = z.infer<typeof ResourceKeySchema>;

export const LeaseMetadataSchema = z
  .object({
    pid: z.number().int().positive().optional(),
    pgid: z.number().int().positive().optional(),
    state_at_acquire: TaskStateSchema.optional(),
    note: z.string().max(512).optional(),
  })
  .strict();

export type LeaseMetadata = z.infer<typeof LeaseMetadataSchema>;

export const LeaseSchema = z
  .object({
    resource_key: ResourceKeySchema,
    owner_worker_id: z.string().min(1).max(128),
    fencing_token: z.number().int().min(1),
    acquired_at: IsoTimestampSchema,
    heartbeat_at: IsoTimestampSchema,
    expires_at: IsoTimestampSchema,
    metadata: LeaseMetadataSchema.optional(),
  })
  .strict()
  .superRefine((lease, ctx) => {
    const acquiredMs = Date.parse(lease.acquired_at);
    const expiresMs = Date.parse(lease.expires_at);
    if (expiresMs <= acquiredMs) {
      ctx.addIssue({
        code: "custom",
        path: ["expires_at"],
        message: "Lease expires_at must be strictly greater than acquired_at",
      });
    }
  });

export type Lease = z.infer<typeof LeaseSchema>;
