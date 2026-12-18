#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Seeds a synthetic target repository inside the running Foundry container and enqueues:
 * 1. `demo-bugfix-001` (P0): autonomous bugfix -> G1..G4 Revert-to-Red -> orthogonal Codex review -> SOAKING
 * 2. `demo-redline-002` (P1): touches `.github/workflows/nightly-audit.yml` -> Gate G1 parks in AWAITING_HUMAN
 */
const dataDir = process.env.FOUNDRY_DATA_DIR || "/var/lib/foundry/data";
const demoRepoDir = path.join(dataDir, "demo-repos", "acme-billing-service");

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

if (fs.existsSync(demoRepoDir)) {
  fs.rmSync(demoRepoDir, { recursive: true, force: true });
}
fs.mkdirSync(path.join(demoRepoDir, "src"), { recursive: true });
fs.mkdirSync(path.join(demoRepoDir, "scripts"), { recursive: true });
fs.mkdirSync(path.join(demoRepoDir, "docs", "subsystems"), { recursive: true });

run("git", ["init", "-b", "main"], demoRepoDir);
run("git", ["config", "user.name", "LogiBricks.AI Labs"], demoRepoDir);
run("git", ["config", "user.email", "contact@logibricks.ai"], demoRepoDir);

fs.writeFileSync(
  path.join(demoRepoDir, "src", "discount.mjs"),
  [
    "export function calcNet(price, discount) {",
    "  return price - discount - 1; // intentional off-by-one bug for trial run",
    "}",
    "",
  ].join("\n"),
  "utf8",
);

fs.writeFileSync(
  path.join(demoRepoDir, "src", "audit_banner.mjs"),
  [
    "export function renderAuditBanner() {",
    '  return "DRAFT"; // intentional bug for redline trial run',
    "}",
    "",
  ].join("\n"),
  "utf8",
);

fs.writeFileSync(
  path.join(demoRepoDir, "scripts", "guard.mjs"),
  'process.stdout.write("[cartridge-guard] OK\\n");\n',
  "utf8",
);

run(
  "foundry",
  [
    "init",
    "--target",
    demoRepoDir,
    "--project-id",
    "acme-billing-service",
    "--repo",
    "acme-org/acme-billing-service",
  ],
  demoRepoDir,
);

const manifestObj = {
  apiVersion: "foundry.logibricks.io/v1alpha1",
  kind: "CartridgeManifest",
  project: {
    id: "acme-billing-service",
    repo: "acme-org/acme-billing-service",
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
    install_cmd: "node scripts/guard.mjs",
  },
  boundaries: {
    test_globs: ["**/*.test.mjs", "tests/**"],
    ui_globs: [],
    harm_redline_globs: [
      ".github/workflows/**",
      ".foundry/manifest.yaml",
      "**/package.json",
    ],
    subsystem_ownership: [],
  },
  verification: {
    guards_cmd: "node scripts/guard.mjs",
    targeted_test_cmd: "node --test {{test_files}}",
    typecheck_cmd: "node scripts/guard.mjs",
    unit_test_cmd: "node --test",
  },
  agents: {
    implementer: { primary: "claude-code", fallback: "cursor", max_turns: 6 },
    reviewer: { primary: "codex", fallback: "antigravity", require_orthogonal_family: true },
  },
  decision_gateway: {
    park_on_ambiguity: true,
    max_review_rejections_before_park: 3,
    ticket_ttl_hours: 72,
    notify_channels: ["local-api", "slack-webhook"],
  },
  release: {
    strategy: "staged-soak",
    require_head_sha_match: true,
    channels: [
      {
        name: "edge",
        auto_publish_on_merge: true,
        publish_cmd: "node scripts/guard.mjs",
        soak_hours: 0,
      },
      {
        name: "rc",
        auto_promote_from: "edge",
        publish_cmd: "node scripts/guard.mjs",
        soak_hours: 24,
      },
      {
        name: "stable",
        auto_promote_from: "rc",
        require_human_ticket: false,
        publish_cmd: "node scripts/guard.mjs",
        soak_hours: 48,
      },
    ],
  },
};

fs.writeFileSync(
  path.join(demoRepoDir, ".foundry", "manifest.yaml"),
  `${JSON.stringify(manifestObj, null, 2)}\n`,
  "utf8",
);

run("git", ["add", "-A"], demoRepoDir);
run("git", ["commit", "-m", "chore: seed synthetic acme-billing-service cartridge"], demoRepoDir);

const out1 = run(
  "foundry",
  [
    "enqueue",
    "--register-manifest",
    path.join(demoRepoDir, ".foundry", "manifest.yaml"),
    "--source-repo",
    demoRepoDir,
    "--id",
    "demo-bugfix-001",
    "--priority",
    "0",
    "--title",
    "Fix off-by-one rounding in calcNet discount calculation",
  ],
  demoRepoDir,
);

const out2 = run(
  "foundry",
  [
    "enqueue",
    "--project",
    "acme-billing-service",
    "--id",
    "demo-redline-002",
    "--priority",
    "1",
    "--title",
    "Add nightly workflow redline check and fix audit banner",
  ],
  demoRepoDir,
);

process.stdout.write(`${out1}\n${out2}\n`);
