import { z } from "zod";

export const AGENT_DRIVER_IDS = [
  "claude-code",
  "cursor",
  "zcode",
  "codex",
  "antigravity",
  "kimi",
  "grok",
  "copilot",
  "openai-compat",
] as const;

export const AgentDriverIdSchema = z.enum(AGENT_DRIVER_IDS);
export type AgentDriverId = z.infer<typeof AgentDriverIdSchema>;

export const MODEL_FAMILIES = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "moonshot",
  "ide-hybrid",
  "custom-compat",
] as const;

export const ModelFamilySchema = z.enum(MODEL_FAMILIES);
export type ModelFamily = z.infer<typeof ModelFamilySchema>;

/**
 * Canonical model family classification per headless CLI driver.
 * Used mechanically to reject self-family review blind spots when `require_orthogonal_family` is enabled.
 */
export const DEFAULT_DRIVER_MODEL_FAMILY: Readonly<Record<AgentDriverId, ModelFamily>> =
  Object.freeze({
    "claude-code": "anthropic",
    codex: "openai",
    antigravity: "google",
    grok: "xai",
    kimi: "moonshot",
    copilot: "openai",
    cursor: "ide-hybrid",
    zcode: "ide-hybrid",
    "openai-compat": "custom-compat",
  });

/**
 * Default heterogeneous host CLI allocation matrix for 24/7 Mac mini operation.
 */
export const DEFAULT_HOST_ROLE_PAIRING = Object.freeze({
  implementer: Object.freeze({
    primary: "claude-code" as AgentDriverId,
    fallback: "cursor" as AgentDriverId,
    secondary_fallback: "zcode" as AgentDriverId,
    max_turns: 40,
  }),
  reviewer: Object.freeze({
    primary: "codex" as AgentDriverId,
    fallback: "antigravity" as AgentDriverId,
    require_orthogonal_family: true,
  }),
  visual_qa: Object.freeze({
    primary: "antigravity" as AgentDriverId,
    fallback: "codex" as AgentDriverId,
    secondary_fallback: "grok" as AgentDriverId,
  }),
  retro_auditor: Object.freeze({
    primary: "antigravity" as AgentDriverId,
    fallback: "codex" as AgentDriverId,
    secondary_fallback: "grok" as AgentDriverId,
  }),
  fast_triage: Object.freeze({
    primary: "kimi" as AgentDriverId,
    fallback: "grok" as AgentDriverId,
    secondary_fallback: "copilot" as AgentDriverId,
  }),
});

/**
 * Returns true iff `implementer` and `reviewer` are distinct drivers AND do not share the same concrete model family.
 */
export function areDriversOrthogonal(
  implementer: AgentDriverId,
  reviewer: AgentDriverId,
  familyOverrides?: Partial<Record<AgentDriverId, ModelFamily>>,
): boolean {
  if (implementer === reviewer) {
    return false;
  }
  const implFamily = familyOverrides?.[implementer] ?? DEFAULT_DRIVER_MODEL_FAMILY[implementer];
  const revFamily = familyOverrides?.[reviewer] ?? DEFAULT_DRIVER_MODEL_FAMILY[reviewer];

  // Two indeterminate wrapper drivers (`ide-hybrid` or `custom-compat`) cannot prove orthogonality without overrides.
  if (
    (implFamily === "ide-hybrid" || implFamily === "custom-compat") &&
    implFamily === revFamily
  ) {
    return false;
  }

  return implFamily !== revFamily;
}
