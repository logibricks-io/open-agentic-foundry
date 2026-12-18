import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_TASK_TRANSITIONS,
  areDriversOrthogonal,
  assertValidTaskTransition,
  DecisionResolutionSchema,
  DecisionTicketSchema,
  FailClosedError,
  formatCommitAuditLedger,
  FrozenClock,
  LeaseSchema,
  loadCartridgeManifestFile,
  parseCartridgeManifestYaml,
  parseCommitAuditLedger,
  TASK_STATES,
} from "../src/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("@foundry/contracts — CartridgeManifest & Fail-Closed Parsing", () => {
  it("parses and validates examples/cartridge-manifest.example.yaml cleanly", () => {
    const examplePath = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");
    const manifest = loadCartridgeManifestFile(examplePath);

    expect(manifest.apiVersion).toBe("foundry.logibricks.io/v1alpha1");
    expect(manifest.project.id).toBe("acme-core-platform");
    expect(manifest.project.repo).toBe("acme-org/core-platform");
    expect(manifest.agents?.implementer.primary).toBe("claude-code");
    expect(manifest.agents?.reviewer.primary).toBe("codex");
    expect(manifest.agents?.reviewer.fallback).toBe("antigravity");
    expect(manifest.release.channels.map((c) => c.name)).toEqual(["edge", "rc", "stable"]);
  });

  it("fails closed on missing file, empty content, duplicate YAML keys, or shell-injected targeted_test_cmd", () => {
    expect(() => loadCartridgeManifestFile("/nonexistent/foundry/manifest.yaml")).toThrowError(
      expect.objectContaining({ code: "UNKNOWN_READ_FAILURE" }),
    );

    expect(() => parseCartridgeManifestYaml("   \n  ")).toThrowError(
      expect.objectContaining({ code: "PARSE_FAILURE" }),
    );

    const duplicateKeyYaml = [
      "apiVersion: foundry.logibricks.io/v1alpha1",
      "kind: CartridgeManifest",
      "kind: DuplicateKey",
    ].join("\n");
    expect(() => parseCartridgeManifestYaml(duplicateKeyYaml)).toThrowError(
      expect.objectContaining({ code: "PARSE_FAILURE" }),
    );

    const examplePath = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");
    const validManifest = loadCartridgeManifestFile(examplePath);
    const unsafeYaml = JSON.stringify({
      ...validManifest,
      verification: {
        ...validManifest.verification,
        targeted_test_cmd: "pnpm vitest run {{test_files}}; rm -rf /",
      },
    });
    expect(() => parseCartridgeManifestYaml(unsafeYaml)).toThrowError(
      expect.objectContaining({ code: "SCHEMA_INVALID" }),
    );
  });

  it("enforces orthogonal model families between implementer and adversarial reviewer", () => {
    expect(areDriversOrthogonal("claude-code", "codex")).toBe(true);
    expect(areDriversOrthogonal("claude-code", "antigravity")).toBe(true);
    expect(areDriversOrthogonal("codex", "copilot")).toBe(false);
    expect(areDriversOrthogonal("claude-code", "claude-code")).toBe(false);
    expect(areDriversOrthogonal("cursor", "zcode")).toBe(false);

    const examplePath = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");
    const validManifest = loadCartridgeManifestFile(examplePath);
    const nonOrthogonal = JSON.stringify({
      ...validManifest,
      agents: {
        implementer: { primary: "codex", fallback: "cursor", max_turns: 20 },
        reviewer: { primary: "copilot", fallback: "antigravity", require_orthogonal_family: true },
        visual_qa: { primary: "antigravity", fallback: "codex" },
        fast_triage: { primary: "kimi", fallback: "grok" },
      },
    });

    expect(() => parseCartridgeManifestYaml(nonOrthogonal)).toThrowError(
      expect.objectContaining({ code: "SCHEMA_INVALID" }),
    );
  });
});

describe("@foundry/contracts — 13-State Task Lifecycle, Leases, Clock & Decisions", () => {
  it("exposes all 13 canonical task states and rejects illegal transitions", () => {
    expect(TASK_STATES).toHaveLength(13);
    expect(ALLOWED_TASK_TRANSITIONS.COMPLETED).toEqual([]);

    expect(() => assertValidTaskTransition("QUEUED", "TRIAGING")).not.toThrow();
    expect(() => assertValidTaskTransition("ANVIL_GATING", "VISUAL_QA")).not.toThrow();
    expect(() => assertValidTaskTransition("REVIEWING", "AWAITING_HUMAN")).not.toThrow();
    expect(() => assertValidTaskTransition("AWAITING_HUMAN", "IMPLEMENTING")).not.toThrow();

    expect(() => assertValidTaskTransition("IMPLEMENTING", "MERGED")).toThrowError(FailClosedError);
    expect(() => assertValidTaskTransition("COMPLETED", "RELEASING")).toThrowError(
      expect.objectContaining({ code: "INVALID_STATE_TRANSITION" }),
    );
  });

  it("pins FrozenClock to noon UTC by default and handles 00:00:00Z midnight boundary cleanly", () => {
    const clock = new FrozenClock();
    expect(clock.nowIso()).toBe("2026-06-15T12:00:00.000Z");

    clock.setIso("2026-06-15T23:59:59.500Z");
    clock.advanceMs(500);
    expect(clock.nowIso()).toBe("2026-06-16T00:00:00.000Z");

    const lease = LeaseSchema.parse({
      resource_key: "task:acme-42",
      owner_worker_id: "worker-1",
      fencing_token: 1,
      acquired_at: "2026-06-15T23:59:59.500Z",
      heartbeat_at: "2026-06-15T23:59:59.500Z",
      expires_at: clock.nowIso(),
      metadata: { pid: 1024, pgid: 1024, state_at_acquire: "IMPLEMENTING" },
    });
    expect(lease.fencing_token).toBe(1);

    expect(
      LeaseSchema.safeParse({
        ...lease,
        fencing_token: 0,
      }).success,
    ).toBe(false);

    expect(
      LeaseSchema.safeParse({
        ...lease,
        expires_at: "2026-06-15T23:59:59.500Z",
      }).success,
    ).toBe(false);
  });

  it("enforces HMAC-verified DecisionTicket and DecisionResolution invariants", () => {
    const sha = "a".repeat(40);
    const hmac = "f".repeat(64);

    const ticket = DecisionTicketSchema.parse({
      id: "tkt-001",
      task_id: "task-001",
      project_id: "acme-core-platform",
      reason: "HARM_REDLINE",
      status: "OPEN",
      tldr: "Candidate commit modifies .github/workflows/ci.yml. Human approval required before verification proceeds.",
      base_head_sha: sha,
      parked_from_state: "ANVIL_GATING",
      evidence_links: [{ kind: "diff", label: "Workflow diff", ref: "commits/aaaa" }],
      options: [
        {
          id: "approve-workflow",
          label: "Approve Workflow Edit",
          description: "Grant one-time workflow redline exception for this SHA.",
          effect: "APPROVE_REDLINE",
          resume_state: "ANVIL_GATING",
          granted_redline_globs: [".github/workflows/**"],
        },
        {
          id: "abort",
          label: "Abort Task",
          description: "Terminate task and discard changes.",
          effect: "ABORT_TASK",
        },
      ],
      notify_channels: ["local-api", "github-comment"],
      hmac_signature: hmac,
      created_at: "2026-06-15T12:00:00.000Z",
      expires_at: "2026-06-18T12:00:00.000Z",
      resolved_at: null,
    });

    expect(ticket.options).toHaveLength(2);

    const validResolution = DecisionResolutionSchema.safeParse({
      id: "res-001",
      ticket_id: ticket.id,
      task_id: ticket.task_id,
      selected_option_id: "approve-workflow",
      actor_id: "maintainer@example.com",
      channel: "github-comment",
      delivery_id: "gh-delivery-123",
      reviewed_head_sha: sha,
      granted_redline_globs: [".github/workflows/**"],
      hmac_verified: true,
      raw_payload_sha256: hmac,
      resolved_at: "2026-06-15T12:05:00.000Z",
    });
    expect(validResolution.success).toBe(true);

    const unverifiedResolution = DecisionResolutionSchema.safeParse({
      id: "res-002",
      ticket_id: ticket.id,
      task_id: ticket.task_id,
      selected_option_id: "approve-workflow",
      actor_id: "model-self-approval",
      channel: "local-api",
      delivery_id: "forged-1",
      reviewed_head_sha: sha,
      hmac_verified: false,
      raw_payload_sha256: hmac,
      resolved_at: "2026-06-15T12:05:00.000Z",
    });
    expect(unverifiedResolution.success).toBe(false);
  });
});

describe("@foundry/contracts — Gate G4 CommitAuditLedger Parser & Formatter", () => {
  const sampleCommit = [
    "fix(state): reject stale fencing token during concurrent lease renewal",
    "",
    "Ensure lease state mutations verify `WHERE fencing_token = ?` inside an immediate SQLite transaction.",
    "",
    "Before-fix reproduction (base 0516028):",
    "- rejects stale worker transition after lease takeover: FAIL — stale write overwrote state",
    "",
    "Verified (darwin-arm64, Node v26.15.1, isolated temp HOME):",
    "- guard:oss & tests/guards: ok",
    "- pnpm typecheck && pnpm build: ok",
    "- vitest (packages/state-store): ok (120ms)",
    "- Revert-to-Red check: removed fencing_token predicate and observed deterministic FAIL",
    "",
    "Not run: 72h launchd daemon burn-in.",
  ].join("\n");

  it("parses and round-trips a valid Gate G4 commit message", () => {
    const ledger = parseCommitAuditLedger(sampleCommit);
    expect(ledger.type).toBe("fix");
    expect(ledger.scope).toBe("state");
    expect(ledger.revert_to_red_evidence).toContain("removed fencing_token predicate");
    expect(ledger.not_run).toBe("72h launchd daemon burn-in.");

    const formatted = formatCommitAuditLedger(ledger);
    expect(parseCommitAuditLedger(formatted)).toEqual(ledger);
  });

  it("rejects wip/todo subjects, missing Revert-to-Red lines, and unexpanded placeholders", () => {
    expect(() =>
      parseCommitAuditLedger(sampleCommit.replace("fix(state):", "fix(state): WIP")),
    ).toThrowError(expect.objectContaining({ code: "SCHEMA_INVALID" }));

    expect(() =>
      parseCommitAuditLedger(sampleCommit.replace("- Revert-to-Red check:", "- Manual check:")),
    ).toThrowError(expect.objectContaining({ code: "SCHEMA_INVALID" }));

    expect(() =>
      parseCommitAuditLedger(sampleCommit.replace("0516028", "<sha>")),
    ).toThrowError(expect.objectContaining({ code: "SCHEMA_INVALID" }));
  });
});
