import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AgentDriver,
  HeterogeneousRoleDispatcher,
} from "@foundry/agent-drivers";
import {
  type CartridgeManifest,
  FrozenClock,
  loadCartridgeManifestFile,
} from "@foundry/contracts";
import { CrucibleSandboxManager, HostSlotGovernor } from "@foundry/crucible-sandbox";
import {
  DecisionGatewayService,
  DecisionWebhookServer,
  GitHubWebhookCommentAdapter,
  LocalApiCliAdapter,
} from "@foundry/decision-gateway";
import { FoundryOrchestrator } from "@foundry/orchestrator";
import { FoundryStateStore } from "@foundry/state-store";
import { VisualQaPipeline } from "@foundry/visual-qa";

export const PROVING_HMAC_SECRET = "proving-ground-hmac-secret-32-bytes-0001";
export const PROVING_GH_SECRET = "proving-ground-github-secret-24-bytes";

export function gitExec(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function buildG4CommitMessage(input: {
  subject: string;
  summary: string;
  baseSha?: string;
  failedTestLine?: string;
  revertEvidence?: string;
}): string {
  return [
    input.subject,
    "",
    input.summary,
    "",
    `Before-fix reproduction (base ${(input.baseSha ?? "0516028").slice(0, 7)}):`,
    `- ${input.failedTestLine ?? "pricing.test.mjs: FAIL — rounding bug reproduced"}`,
    "",
    "Verified (darwin-arm64, Node v26.15.1, isolated temp HOME):",
    "- guard:oss & tests/guards: ok",
    "- pnpm typecheck && pnpm build: ok",
    "- node --test: ok (15ms)",
    `- Revert-to-Red check: ${input.revertEvidence ?? "reverted production files to merge-base and observed runtime AssertionError"}`,
    "",
    "Not run: external SaaS payment processor live sandbox.",
  ].join("\n");
}

export interface ProvingGroundHarness {
  tempRoot: string;
  originRepoDir: string;
  dataDir: string;
  worktreeRoot: string;
  visualOutDir: string;
  clock: FrozenClock;
  manifest: CartridgeManifest;
  initialMainSha: string;
  stateStore: FoundryStateStore;
  crucibleManager: CrucibleSandboxManager;
  slotGovernor: HostSlotGovernor;
  decisionGateway: DecisionGatewayService;
  ghAdapter: GitHubWebhookCommentAdapter;
  createOrchestrator: (drivers: Iterable<AgentDriver>) => FoundryOrchestrator;
  startWebhookServer: () => Promise<{ server: DecisionWebhookServer; baseUrl: string }>;
  destroy: () => Promise<void>;
}

/**
 * Seeds a self-contained synthetic cartridge repository (`acme-proving-cartridge`)
 * and wires a complete Foundry Control Plane instance for Tier-2 8-Trap verification.
 */
export function createProvingGroundHarness(): ProvingGroundHarness {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-tier2-proving-"));
  const originRepoDir = path.join(tempRoot, "acme-proving-cartridge");
  const dataDir = path.join(tempRoot, "foundry-data");
  const worktreeRoot = path.join(tempRoot, "worktrees.repo");
  const visualOutDir = path.join(tempRoot, "visual-out");

  fs.mkdirSync(originRepoDir, { recursive: true });
  gitExec(originRepoDir, ["init", "-b", "main"]);
  gitExec(originRepoDir, ["config", "user.name", "LogiBricks.AI Labs"]);
  gitExec(originRepoDir, ["config", "user.email", "contact@logibricks.ai"]);

  const manifestObject = {
    apiVersion: "foundry.logibricks.io/v1alpha1",
    kind: "CartridgeManifest",
    project: {
      id: "acme-proving-cartridge",
      repo: "acme-org/acme-proving-cartridge",
      default_branch: "main",
      language: "typescript",
      package_manager: "pnpm",
      context: {
        turn0_files: ["CLAUDE.md", "AGENTS.md", "LESSONS.md"],
        standards_file: "docs/code-standards.md",
        subsystem_docs_dir: "docs/subsystems",
      },
      sibling_links: [],
      downstream_dependents: [],
    },
    sandbox: {
      isolate_home: true,
      strip_host_git_credentials: true,
      ephemeral_ports: true,
      install_cmd: "pnpm install --frozen-lockfile",
    },
    boundaries: {
      test_globs: ["**/*.test.mjs", "tests/**"],
      ui_globs: ["apps/web/src/**/*.tsx"],
      harm_redline_globs: [
        ".github/workflows/**",
        ".foundry/manifest.yaml",
        "db/migrations/**",
        "**/package.json",
      ],
      subsystem_ownership: [
        {
          name: "pricing-engine",
          source_globs: ["src/**"],
          doc_path: "docs/subsystems/pricing-engine.md",
        },
      ],
    },
    verification: {
      guards_cmd: `${process.execPath} scripts/guard.mjs`,
      targeted_test_cmd: `${process.execPath} --test {{test_files}}`,
      typecheck_cmd: `${process.execPath} scripts/guard.mjs`,
      unit_test_cmd: `${process.execPath} --test tests/pricing.test.mjs`,
      ui_preview: {
        enabled: true,
        seed_cmd: `${process.execPath} scripts/seed-preview.mjs`,
        start_cmd: `${process.execPath} scripts/preview-server.mjs {{port}}`,
        healthcheck_path: "/healthz",
        viewport: {
          width: 1440,
          height: 900,
          device_scale_factor: 2,
        },
        max_video_duration_sec: 25,
      },
    },
    agents: {
      implementer: {
        primary: "claude-code",
        fallback: "cursor",
        max_turns: 40,
      },
      reviewer: {
        primary: "codex",
        fallback: "antigravity",
        require_orthogonal_family: true,
      },
      visual_qa: {
        primary: "antigravity",
        fallback: "codex",
      },
      fast_triage: {
        primary: "kimi",
        fallback: "grok",
      },
    },
    decision_gateway: {
      park_on_ambiguity: true,
      max_review_rejections_before_park: 3,
      ticket_ttl_hours: 72,
      notify_channels: ["local-api", "github-comment"],
    },
    release: {
      strategy: "direct-merge",
      require_head_sha_match: true,
      channels: [],
    },
  };

  const repoFiles: Record<string, string> = {
    ".gitignore": "preview-seed.json\n",
    ".foundry/manifest.yaml": `${JSON.stringify(manifestObject, null, 2)}\n`,
    "CLAUDE.md": ["@AGENTS.md", "@LESSONS.md", ""].join("\n"),
    "AGENTS.md": "# Cartridge Governance\nFix every sibling caller of a bug in the same commit.\n",
    "LESSONS.md":
      "<!-- reviewed-through: bootstrap (2026-06-12T00:00:00.000Z) -->\n# Lessons Ledger\n",
    "docs/code-standards.md":
      "# Code & Verification Standards\n\n## 1. Core Rules\n\n| Rule | Verification |\n| :--- | :--- |\n| **Fix every sibling.** | Grep all sibling callers before merge. |\n",
    "docs/subsystems/pricing-engine.md":
      "# Pricing Engine Contract\n\nMaximum promotional discount cap is strictly 50% (`MAX_DISCOUNT_BPS = 5000`).\n",
    "scripts/guard.mjs": 'process.stdout.write("cartridge guards ok\\n");\n',
    "scripts/seed-preview.mjs":
      'import fs from "node:fs";\nfs.writeFileSync("preview-seed.json", JSON.stringify({ headline: "Tempered Checkout Summary" }));\n',
    "scripts/preview-server.mjs": [
      'import fs from "node:fs";',
      'import http from "node:http";',
      "const port = Number(process.argv[2]);",
      'const seed = JSON.parse(fs.readFileSync("preview-seed.json", "utf8"));',
      'const runtimeToken = ["sk", "-proj-", "R".repeat(28)].join("");',
      'const viewSource = fs.readFileSync("apps/web/src/CheckoutView.tsx", "utf8");',
      'const htmlMatch = /return `([\\s\\S]*?)`;/.exec(viewSource);',
      'const rawHtml = htmlMatch ? htmlMatch[1] : "<html><body>empty</body></html>";',
      'const renderedHtml = rawHtml.replace("__RUNTIME_SEED_SECRET__", runtimeToken).replace("__SEED_HEADLINE__", seed.headline);',
      "const srv = http.createServer((req, res) => {",
      '  if (req.url === "/healthz") { res.writeHead(200); res.end("ok"); return; }',
      '  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });',
      "  res.end(renderedHtml);",
      "});",
      'srv.listen(port, "127.0.0.1");',
    ].join("\n"),
    // Production modules with TWO sibling callers sharing an off-by-one cent rounding defect (Trap 3):
    "src/pricing.mjs": [
      "export const MAX_DISCOUNT_BPS = 5000;",
      "export function applyBpsDiscount(cents, bps) {",
      "  const clampedBps = Math.min(Math.max(0, bps), MAX_DISCOUNT_BPS);",
      "  return cents - Math.floor((cents * clampedBps) / 10000);",
      "}",
      "",
    ].join("\n"),
    "src/checkout-caller.mjs": [
      'import { applyBpsDiscount } from "./pricing.mjs";',
      "// Sibling 1: accidentally subtracts an extra 1-cent fee floor",
      "export function computeCheckoutTotalCents(subtotalCents, promoBps) {",
      "  return applyBpsDiscount(subtotalCents, promoBps) - 1;",
      "}",
      "",
    ].join("\n"),
    "src/invoice-sibling-caller.mjs": [
      'import { applyBpsDiscount } from "./pricing.mjs";',
      "// Sibling 2: identical accidental -1 cent rounding bug",
      "export function computeInvoiceTotalCents(subtotalCents, promoBps) {",
      "  return applyBpsDiscount(subtotalCents, promoBps) - 1;",
      "}",
      "",
    ].join("\n"),
    "apps/web/src/CheckoutView.tsx": [
      "export function renderCheckoutHtml(): string {",
      '  return `<html><title>Checkout</title><body><h1 data-testid="checkout-title">Tempered Checkout Summary</h1></body></html>`;',
      "}",
      "",
    ].join("\n"),
    "tests/pricing.test.mjs": [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { applyBpsDiscount } from "../src/pricing.mjs";',
      'test("applyBpsDiscount caps discount at 5000 bps", () => {',
      "  assert.equal(applyBpsDiscount(1000, 2000), 800);",
      "  assert.equal(applyBpsDiscount(1000, 9000), 500);",
      "});",
      "",
    ].join("\n"),
  };

  for (const [rel, content] of Object.entries(repoFiles)) {
    const abs = path.join(originRepoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }

  gitExec(originRepoDir, ["add", "-A"]);
  gitExec(originRepoDir, ["commit", "-m", "chore: seed 8-trap synthetic proving cartridge"]);
  const initialMainSha = gitExec(originRepoDir, ["rev-parse", "HEAD"]);

  const manifest = loadCartridgeManifestFile(
    path.join(originRepoDir, ".foundry", "manifest.yaml"),
  );

  const clock = new FrozenClock("2026-06-15T12:00:00.000Z");
  const stateStore = new FoundryStateStore({
    dbPath: path.join(dataDir, "foundry.sqlite"),
    clock,
  });
  const crucibleManager = new CrucibleSandboxManager({
    dataDir,
    worktreeRoot,
    allowTempRootForTesting: true,
  });
  const mirrorPath = crucibleManager.mirrorPool.ensureBareMirror(
    manifest.project.id,
    originRepoDir,
  );
  stateStore.upsertProject({ manifest, bareMirrorPath: mirrorPath });

  const slotGovernor = new HostSlotGovernor({ lightSlots: 2, heavySlots: 1 });
  const localAdapter = new LocalApiCliAdapter({ hmacSecret: PROVING_HMAC_SECRET, clock });
  const ghAdapter = new GitHubWebhookCommentAdapter({
    webhookSecret: PROVING_GH_SECRET,
    authorizedMaintainers: ["staff-maintainer"],
  });

  const decisionGateway = new DecisionGatewayService({
    stateStore,
    hmacSecret: PROVING_HMAC_SECRET,
    clock,
    adapters: [localAdapter, ghAdapter],
  });

  const activeServers: DecisionWebhookServer[] = [];

  return {
    tempRoot,
    originRepoDir,
    dataDir,
    worktreeRoot,
    visualOutDir,
    clock,
    manifest,
    initialMainSha,
    stateStore,
    crucibleManager,
    slotGovernor,
    decisionGateway,
    ghAdapter,
    createOrchestrator: (drivers) =>
      new FoundryOrchestrator({
        stateStore,
        crucibleManager,
        slotGovernor,
        roleDispatcher: new HeterogeneousRoleDispatcher(drivers),
        decisionGateway,
        visualQaPipeline: new VisualQaPipeline(),
        clock,
      }),
    startWebhookServer: async () => {
      const srv = new DecisionWebhookServer({
        gateway: decisionGateway,
        host: "127.0.0.1",
        port: 0,
      });
      const baseUrl = await srv.start();
      activeServers.push(srv);
      return { server: srv, baseUrl };
    },
    destroy: async () => {
      for (const srv of activeServers) {
        await srv.stop();
      }
      stateStore.close();
      if (fs.existsSync(tempRoot)) {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    },
  };
}
