import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type CartridgeManifest, loadCartridgeManifestFile } from "@foundry/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AnvilGatePipeline,
  HarmFirstScanner,
  matchesAnyGlob,
  RevertToRedVerifier,
  ZeroLeakageAndDieGate,
} from "../src/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const EXAMPLE_MANIFEST_PATH = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function buildValidG4CommitMessage(subject: string): string {
  return [
    subject,
    "",
    "Fix off-by-one discount rounding in billing calculation and update owning subsystem contract.",
    "",
    "Before-fix reproduction (base a1b2c3d):",
    "- billing.test.mjs: FAIL — expected 80, got 79",
    "",
    "Verified (darwin-arm64, Node v26.15.1, isolated temp HOME):",
    "- guard:oss & tests/guards: ok",
    "- pnpm typecheck && pnpm build: ok",
    "- node --test: ok (12ms)",
    "- Revert-to-Red check: reverted packages/billing/calc.mjs to merge-base and observed runtime AssertionError",
    "",
    "Not run: live production payment gateway integration.",
  ].join("\n");
}

describe("@foundry/anvil-gates — G1 Harm-First, G2 Zero-Leakage, G3 Mechanical Revert-to-Red & G4 Ledger", () => {
  let tempDir = "";
  let repoDir = "";
  let baseSha = "";
  let manifest: CartridgeManifest;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-anvil-gates-"));
    repoDir = path.join(tempDir, "cartridge-repo");
    fs.mkdirSync(repoDir, { recursive: true });

    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.name", "LogiBricks.AI Labs"]);
    git(repoDir, ["config", "user.email", "contact@logibricks.ai"]);

    const files: Record<string, string> = {
      "packages/billing/calc.mjs":
        "export function applyDiscount(amount, discount) {\n  return amount - discount - 1; // off-by-one bug\n}\n",
      "docs/subsystems/billing-ledger.md": "# Billing Ledger\nInitial spec.\n",
      "scripts/guard.mjs": 'process.stdout.write("guards ok\\n");\n',
      "legacy/keep.txt": "must not be deleted by unrelated task\n",
    };

    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(repoDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }

    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "chore: initial buggy baseline"]);
    baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    const baseManifest = loadCartridgeManifestFile(EXAMPLE_MANIFEST_PATH);
    manifest = {
      ...baseManifest,
      boundaries: {
        ...baseManifest.boundaries,
        test_globs: ["**/*.test.mjs", "tests/**"],
      },
      verification: {
        ...baseManifest.verification,
        guards_cmd: `${process.execPath} scripts/guard.mjs`,
        targeted_test_cmd: `${process.execPath} --test {{test_files}}`,
      },
    };
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("matches POSIX globs accurately across nested, root, and wildcard paths", () => {
    expect(matchesAnyGlob("foo.test.ts", ["**/*.test.ts"])).toBe(true);
    expect(matchesAnyGlob("packages/a/test/foo.test.ts", ["**/*.test.ts"])).toBe(true);
    expect(matchesAnyGlob(".github/workflows/ci.yml", [".github/workflows/**"])).toBe(true);
    expect(matchesAnyGlob("apps/web/src/components/Card.tsx", ["apps/web/src/**/*.tsx"])).toBe(
      true,
    );
    expect(matchesAnyGlob("packages/billing/calc.mjs", ["**/*.test.mjs"])).toBe(false);
  });

  it("G1 HarmFirstScanner flags redline globs, unrelated deletions, and UI globs, and unlocks with grantedRedlineGlobs", () => {
    fs.mkdirSync(path.join(repoDir, ".github/workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".github/workflows/release.yml"),
      "name: release\n",
      "utf8",
    );
    fs.mkdirSync(path.join(repoDir, "apps/web/src"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "apps/web/src/Banner.tsx"),
      "export const Banner = () => null;\n",
      "utf8",
    );
    fs.unlinkSync(path.join(repoDir, "legacy/keep.txt"));

    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "feat: touch workflow, UI, and delete unrelated file"]);

    const scanner = new HarmFirstScanner();
    const blocked = scanner.run({
      worktreePath: repoDir,
      baseRefOrSha: baseSha,
      manifest,
      allowedScopeGlobs: ["packages/billing/**", "apps/web/**", ".github/workflows/**"],
    });

    expect(blocked.passed).toBe(false);
    expect(blocked.parkForHumanDecision).toBe(true);
    expect(blocked.touchedUiGlobs).toBe(true);
    expect(blocked.findings.map((f) => f.kind)).toContain("REDLINE_GLOB_TOUCHED");
    expect(blocked.findings.map((f) => f.kind)).toContain("UNRELATED_FILE_DELETION");

    // Granting the workflow redline removes REDLINE_GLOB_TOUCHED when deletion is within scope.
    const unlocked = scanner.run({
      worktreePath: repoDir,
      baseRefOrSha: baseSha,
      manifest,
      grantedRedlineGlobs: [".github/workflows/**"],
    });
    expect(unlocked.passed).toBe(true);
    expect(unlocked.parkForHumanDecision).toBe(false);
  });

  it("G2 ZeroLeakageAndDieGate blocks leaked tokens/paths and failing cartridge guards_cmd", async () => {
    const dynamicSecret = ["ghp", "_", "Z".repeat(36)].join("");
    fs.writeFileSync(
      path.join(repoDir, "packages/billing/leak.mjs"),
      `export const token = "${dynamicSecret}";\n`,
      "utf8",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "chore: accidental leak"]);

    const g2 = new ZeroLeakageAndDieGate();
    const leakRes = await g2.run({
      worktreePath: repoDir,
      baseRefOrSha: baseSha,
      manifest,
    });
    expect(leakRes.passed).toBe(false);
    expect(leakRes.violations[0]?.rule).toBe("SECRET_GITHUB_PAT");
  });

  it("G3 RevertToRedVerifier mechanically rejects tautological tests and bugfix compile-only failures, and passes genuine runtime Red->Green fixes while keeping HEAD spotless", async () => {
    const verifier = new RevertToRedVerifier();

    // 1. Tautological test: fixes prod code, adds always-green test `assert.equal(1, 1)` -> REJECTED!
    fs.writeFileSync(
      path.join(repoDir, "packages/billing/calc.mjs"),
      "export function applyDiscount(amount, discount) {\n  return amount - discount;\n}\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "packages/billing/calc.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'test("tautological", () => { assert.equal(2 + 2, 4); });',
        "",
      ].join("\n"),
      "utf8",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "fix(billing): tautological attempt"]);
    const tautHead = git(repoDir, ["rev-parse", "HEAD"]);

    const tautRes = await verifier.run({
      worktreePath: repoDir,
      baseRefOrSha: baseSha,
      manifest,
      taskKind: "bugfix",
    });

    expect(tautRes.passed).toBe(false);
    expect(tautRes.verdict).toBe("TAUTOLOGICAL_TEST_STAYED_GREEN");
    // Worktree restored cleanly to tautHead!
    expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(tautHead);
    expect(git(repoDir, ["status", "--porcelain"])).toBe("");

    // 2. Bugfix importing a brand-new helper (causes ESM SyntaxError missing export on revert):
    // Rejected for `taskKind: "bugfix"`, Accepted with `requiresReviewerBodyStubMutation` for `taskKind: "feature"`.
    git(repoDir, ["reset", "--hard", baseSha]);
    fs.writeFileSync(
      path.join(repoDir, "packages/billing/calc.mjs"),
      "export function applyDiscount(amount, discount) { return amount - discount; }\nexport function brandNewSymbol() { return 42; }\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "packages/billing/calc.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { brandNewSymbol } from "./calc.mjs";',
        'test("new symbol", () => { assert.equal(brandNewSymbol(), 42); });',
        "",
      ].join("\n"),
      "utf8",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "feat(billing): export brandNewSymbol"]);

    const bugfixCompileRes = await verifier.run({
      worktreePath: repoDir,
      baseRefOrSha: baseSha,
      manifest,
      taskKind: "bugfix",
    });
    expect(bugfixCompileRes.passed).toBe(false);
    expect(bugfixCompileRes.verdict).toBe("COMPILE_ERROR_ON_BUGFIX_NOT_RUNTIME_RED");

    const featureCompileRes = await verifier.run({
      worktreePath: repoDir,
      baseRefOrSha: baseSha,
      manifest,
      taskKind: "feature",
    });
    expect(featureCompileRes.passed).toBe(true);
    expect(featureCompileRes.verdict).toBe("PASSED_COMPILE_RED_NEW_SYMBOL");
    expect(featureCompileRes.requiresReviewerBodyStubMutation).toBe(true);

    // 3. Genuine runtime Red-to-Green fix + G1..G4 full AnvilGatePipeline pass!
    git(repoDir, ["reset", "--hard", baseSha]);
    fs.writeFileSync(
      path.join(repoDir, "packages/billing/calc.mjs"),
      "export function applyDiscount(amount, discount) {\n  return amount - discount;\n}\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "docs/subsystems/billing-ledger.md"),
      "# Billing Ledger\nUpdated discount rounding contract.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "packages/billing/calc.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { applyDiscount } from "./calc.mjs";',
        'test("applyDiscount subtracts exact discount without off-by-one", () => {',
        "  assert.equal(applyDiscount(100, 20), 80);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", buildValidG4CommitMessage("fix(billing): remove off-by-one in applyDiscount")]);

    const pipeline = new AnvilGatePipeline();
    const fullReport = await pipeline.run({
      worktreePath: repoDir,
      baseRefOrSha: baseSha,
      manifest,
      taskKind: "bugfix",
      enforceSubsystemDocSync: true,
    });

    expect(fullReport.passed).toBe(true);
    expect(fullReport.failedGate).toBeNull();
    expect(fullReport.g3?.verdict).toBe("PASSED_RUNTIME_RED_TO_GREEN");
    expect(fullReport.g4?.ledger?.scope).toBe("billing");
    expect(git(repoDir, ["status", "--porcelain"])).toBe("");
  });
});
