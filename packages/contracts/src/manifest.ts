import fs from "node:fs";
import { parseDocument } from "yaml";
import { z } from "zod";
import {
  AgentDriverIdSchema,
  areDriversOrthogonal,
  DEFAULT_HOST_ROLE_PAIRING,
} from "./agents.js";
import { DecisionChannelSchema } from "./decision.js";
import { FailClosedError } from "./errors.js";

const ProjectIdSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{1,63}$/, "Expected lowercase project id slug");

const RepoSlugSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Expected <owner>/<repo> slug");

export const SiblingLinkModeSchema = z.enum([
  "paired-capsule-or-main-mirror",
  "main-mirror-only",
  "paired-capsule-only",
]);

export const SiblingLinkSchema = z
  .object({
    alias: z
      .string()
      .min(1)
      .refine(
        (val) => !val.startsWith("/") && !val.includes("\0"),
        "Sibling link alias must be a relative path without NUL bytes",
      ),
    upstream_project_id: ProjectIdSlugSchema,
    mode: SiblingLinkModeSchema.default("paired-capsule-or-main-mirror"),
  })
  .strict();

export type SiblingLink = z.infer<typeof SiblingLinkSchema>;

export const DownstreamDependentSchema = z
  .object({
    project_id: ProjectIdSlugSchema,
    repo: RepoSlugSchema,
    trigger_on_globs: z.array(z.string().min(1)).min(1),
    post_release_sync: z
      .object({
        enabled: z.boolean(),
        lockfile_globs: z.array(z.string().min(1)).default([]),
      })
      .strict()
      .optional(),
  })
  .strict();

export const SubsystemOwnershipSchema = z
  .object({
    name: z.string().min(1).max(64),
    source_globs: z.array(z.string().min(1)).min(1),
    doc_path: z.string().min(1),
  })
  .strict();

export const UiPreviewConfigSchema = z
  .object({
    enabled: z.boolean(),
    seed_cmd: z.string().min(1).optional(),
    start_cmd: z.string().min(1).optional(),
    healthcheck_path: z.string().startsWith("/").default("/healthz"),
    viewport: z
      .object({
        width: z.number().int().min(320).max(3840).default(1440),
        height: z.number().int().min(320).max(2160).default(900),
        device_scale_factor: z.number().min(1).max(3).default(2),
      })
      .strict()
      .default({ width: 1440, height: 900, device_scale_factor: 2 }),
    max_video_duration_sec: z.number().int().min(1).max(120).default(25),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.enabled && !cfg.start_cmd) {
      ctx.addIssue({
        code: "custom",
        path: ["start_cmd"],
        message: "ui_preview.start_cmd is required when ui_preview.enabled is true",
      });
    }
  });

export const ReleaseChannelSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
    auto_publish_on_merge: z.boolean().default(false),
    auto_promote_from: z.string().min(1).optional(),
    require_human_ticket: z.boolean().default(false),
    publish_cmd: z.string().min(1),
    soak_hours: z.number().min(0).max(720),
    abort_on_regression_labels: z.array(z.string().min(1)).default([]),
  })
  .strict();

export const CartridgeAgentsConfigSchema = z
  .object({
    implementer: z
      .object({
        primary: AgentDriverIdSchema.default(DEFAULT_HOST_ROLE_PAIRING.implementer.primary),
        fallback: AgentDriverIdSchema.default(DEFAULT_HOST_ROLE_PAIRING.implementer.fallback),
        secondary_fallback: AgentDriverIdSchema.optional(),
        max_turns: z.number().int().min(1).max(200).default(40),
      })
      .strict()
      .default({
        primary: DEFAULT_HOST_ROLE_PAIRING.implementer.primary,
        fallback: DEFAULT_HOST_ROLE_PAIRING.implementer.fallback,
        max_turns: DEFAULT_HOST_ROLE_PAIRING.implementer.max_turns,
      }),
    reviewer: z
      .object({
        primary: AgentDriverIdSchema.default(DEFAULT_HOST_ROLE_PAIRING.reviewer.primary),
        fallback: AgentDriverIdSchema.default(DEFAULT_HOST_ROLE_PAIRING.reviewer.fallback),
        require_orthogonal_family: z.boolean().default(true),
      })
      .strict()
      .default({
        primary: DEFAULT_HOST_ROLE_PAIRING.reviewer.primary,
        fallback: DEFAULT_HOST_ROLE_PAIRING.reviewer.fallback,
        require_orthogonal_family: true,
      }),
    visual_qa: z
      .object({
        primary: AgentDriverIdSchema.default(DEFAULT_HOST_ROLE_PAIRING.visual_qa.primary),
        fallback: AgentDriverIdSchema.default(DEFAULT_HOST_ROLE_PAIRING.visual_qa.fallback),
        secondary_fallback: AgentDriverIdSchema.optional(),
      })
      .strict()
      .default({
        primary: DEFAULT_HOST_ROLE_PAIRING.visual_qa.primary,
        fallback: DEFAULT_HOST_ROLE_PAIRING.visual_qa.fallback,
      }),
    retro_auditor: z
      .object({
        primary: AgentDriverIdSchema.default(DEFAULT_HOST_ROLE_PAIRING.retro_auditor.primary),
        fallback: AgentDriverIdSchema.default(DEFAULT_HOST_ROLE_PAIRING.retro_auditor.fallback),
        secondary_fallback: AgentDriverIdSchema.optional(),
      })
      .strict()
      .optional(),
    fast_triage: z
      .object({
        primary: AgentDriverIdSchema.default(DEFAULT_HOST_ROLE_PAIRING.fast_triage.primary),
        fallback: AgentDriverIdSchema.default(DEFAULT_HOST_ROLE_PAIRING.fast_triage.fallback),
        secondary_fallback: AgentDriverIdSchema.optional(),
      })
      .strict()
      .default({
        primary: DEFAULT_HOST_ROLE_PAIRING.fast_triage.primary,
        fallback: DEFAULT_HOST_ROLE_PAIRING.fast_triage.fallback,
      }),
  })
  .strict()
  .superRefine((agents, ctx) => {
    if (agents.reviewer.require_orthogonal_family) {
      if (!areDriversOrthogonal(agents.implementer.primary, agents.reviewer.primary)) {
        ctx.addIssue({
          code: "custom",
          path: ["reviewer", "primary"],
          message: `Reviewer primary driver "${agents.reviewer.primary}" must belong to an orthogonal model family from implementer "${agents.implementer.primary}"`,
        });
      }
      if (!areDriversOrthogonal(agents.implementer.primary, agents.reviewer.fallback)) {
        ctx.addIssue({
          code: "custom",
          path: ["reviewer", "fallback"],
          message: `Reviewer fallback driver "${agents.reviewer.fallback}" must belong to an orthogonal model family from implementer "${agents.implementer.primary}"`,
        });
      }
    }
  });

export const CartridgeManifestSchema = z
  .object({
    apiVersion: z.literal("foundry.logibricks.io/v1alpha1"),
    kind: z.literal("CartridgeManifest"),
    project: z
      .object({
        id: ProjectIdSlugSchema,
        repo: RepoSlugSchema,
        default_branch: z.string().min(1).default("main"),
        language: z.enum(["typescript", "javascript", "go", "rust", "java", "python", "polyglot"]),
        package_manager: z.string().min(1),
        context: z
          .object({
            turn0_files: z.array(z.string().min(1)).min(1),
            standards_file: z.string().min(1),
            subsystem_docs_dir: z.string().min(1),
          })
          .strict(),
        sibling_links: z.array(SiblingLinkSchema).default([]),
        downstream_dependents: z.array(DownstreamDependentSchema).default([]),
      })
      .strict(),
    sandbox: z
      .object({
        isolate_home: z.boolean().default(true),
        strip_host_git_credentials: z.boolean().default(true),
        ephemeral_ports: z.boolean().default(true),
        install_cmd: z.string().min(1),
        services: z
          .object({
            enabled: z.boolean().default(false),
            up_cmd: z.string().min(1).optional(),
            down_cmd: z.string().min(1).optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    boundaries: z
      .object({
        test_globs: z.array(z.string().min(1)).min(1),
        ui_globs: z.array(z.string().min(1)).default([]),
        harm_redline_globs: z.array(z.string().min(1)).min(1),
        subsystem_ownership: z.array(SubsystemOwnershipSchema).default([]),
      })
      .strict(),
    verification: z
      .object({
        guards_cmd: z.string().min(1),
        targeted_test_cmd: z
          .string()
          .min(1)
          .refine(
            (cmd) => cmd.includes("{{test_files}}"),
            "verification.targeted_test_cmd must include the {{test_files}} argv placeholder",
          )
          .refine(
            (cmd) => !/[;&|`$]/.test(cmd),
            "verification.targeted_test_cmd cannot contain shell chaining or subshell metacharacters",
          ),
        typecheck_cmd: z.string().min(1),
        unit_test_cmd: z.string().min(1),
        benchmark_cmd: z.string().min(1).optional(),
        ui_preview: UiPreviewConfigSchema.optional(),
      })
      .strict(),
    agents: CartridgeAgentsConfigSchema.optional(),
    decision_gateway: z
      .object({
        park_on_ambiguity: z.boolean().default(true),
        max_review_rejections_before_park: z.number().int().min(1).max(10).default(3),
        ticket_ttl_hours: z.number().int().min(1).max(720).default(72),
        notify_channels: z.array(DecisionChannelSchema).min(1),
      })
      .strict(),
    release: z
      .object({
        strategy: z.enum(["staged-soak", "direct-merge", "manual-only"]),
        require_head_sha_match: z.boolean().default(true),
        channels: z.array(ReleaseChannelSchema).default([]),
      })
      .strict()
      .superRefine((rel, ctx) => {
        const seen = new Set<string>();
        for (const ch of rel.channels) {
          if (seen.has(ch.name)) {
            ctx.addIssue({
              code: "custom",
              path: ["channels"],
              message: `Duplicate release channel "${ch.name}"`,
            });
          }
          if (ch.auto_promote_from && !seen.has(ch.auto_promote_from)) {
            ctx.addIssue({
              code: "custom",
              path: ["channels"],
              message: `Release channel "${ch.name}" promotes from undeclared or later channel "${ch.auto_promote_from}"`,
            });
          }
          seen.add(ch.name);
        }
      }),
  })
  .strict();

export type CartridgeManifest = z.infer<typeof CartridgeManifestSchema>;

/**
 * Parses and validates `.foundry/manifest.yaml` content strictly (fail closed).
 * Duplicate YAML keys, empty files, syntax errors, or schema violations throw `FailClosedError`.
 */
export function parseCartridgeManifestYaml(
  rawYaml: string,
  sourceLabel = ".foundry/manifest.yaml",
): CartridgeManifest {
  if (rawYaml.trim().length === 0) {
    throw new FailClosedError(
      "PARSE_FAILURE",
      `Manifest "${sourceLabel}" is empty (failed closed: never coerce empty file to defaults)`,
    );
  }

  const doc = parseDocument(rawYaml, { uniqueKeys: true, strict: true });
  if (doc.errors.length > 0) {
    throw new FailClosedError(
      "PARSE_FAILURE",
      `YAML parse error in "${sourceLabel}": ${doc.errors.map((e) => e.message).join("; ")}`,
      { details: { sourceLabel, errors: doc.errors.map((e) => e.message) } },
    );
  }

  const rawObject: unknown = doc.toJS();
  if (typeof rawObject !== "object" || rawObject === null) {
    throw new FailClosedError(
      "PARSE_FAILURE",
      `Manifest "${sourceLabel}" did not evaluate to a YAML mapping`,
    );
  }

  const parsed = CartridgeManifestSchema.safeParse(rawObject);
  if (!parsed.success) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      `Invalid CartridgeManifest in "${sourceLabel}": ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
      { details: { sourceLabel, issues: parsed.error.issues } },
    );
  }

  return parsed.data;
}

/**
 * Reads and validates a `.foundry/manifest.yaml` file from disk, failing closed on any I/O error.
 */
export function loadCartridgeManifestFile(filePath: string): CartridgeManifest {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new FailClosedError(
      "UNKNOWN_READ_FAILURE",
      `Unable to read CartridgeManifest at "${filePath}"`,
      { details: { filePath }, cause: err },
    );
  }
  return parseCartridgeManifestYaml(content, filePath);
}
