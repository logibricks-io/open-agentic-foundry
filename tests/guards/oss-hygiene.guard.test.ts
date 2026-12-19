import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  scanBufferForViolations,
  scanWorkspaceForOssViolations,
} from "../../scripts/guard-oss.mjs";
import { verifyCommitAuditLedgerMessage } from "../../scripts/guard-commit.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("Die Guard: Public Open-Source Zero-Leakage Hygiene (guard:oss)", () => {
  it("passes cleanly across all workspace tracked and untracked files", () => {
    const result = scanWorkspaceForOssViolations(REPO_ROOT);
    expect(result.scannedFileCount).toBeGreaterThan(10);
    expect(result.violations).toEqual([]);
  });

  it("enforces isolated testenv HOME, credential stripping, shim PATH, and outbound network block", async () => {
    expect(process.env.FOUNDRY_TESTENV_ACTIVE).toBe("1");
    expect(process.env.HOME).toContain("foundry-testenv-");
    expect(process.env.GITHUB_TOKEN).toBeUndefined();

    // Stand-in keychain shim must block execution deterministically with exit 126.
    let exitStatus = 0;
    try {
      execFileSync("security", ["find-generic-password"], { stdio: "pipe" });
    } catch (err) {
      if (err && typeof err === "object" && "status" in err && typeof err.status === "number") {
        exitStatus = err.status;
      }
    }
    expect(exitStatus).toBe(126);

    // Non-loopback fetch must fail closed immediately without touching DNS/network.
    await expect(fetch("https://api.example.com/v1/models")).rejects.toThrow(
      /Outbound HTTP fetch blocked in deterministic testenv/,
    );
  });

  it("detects leaked API keys, GitHub PATs, PEM blocks, and signed JWTs", () => {
    const syntheticPat = ["ghp", "_", "A".repeat(36)].join("");
    const syntheticSk = ["sk", "-proj-", "B".repeat(28)].join("");
    const syntheticPem = ["-----BEGIN ", "RSA PRIVATE", " KEY-----"].join("");
    const syntheticJwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiJ1c2VyLTEyMyJ9",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    ].join(".");

    const payload = Buffer.from(
      [syntheticPat, syntheticSk, syntheticPem, syntheticJwt].join("\n"),
      "utf8",
    );
    const violations = scanBufferForViolations("fixtures/synthetic.txt", payload);
    const rules = violations.map((v) => v.rule);

    expect(rules).toContain("SECRET_GITHUB_PAT");
    expect(rules).toContain("SECRET_OPENAI_OR_SK_KEY");
    expect(rules).toContain("SECRET_PEM_PRIVATE_KEY");
    expect(rules).toContain("SECRET_SIGNED_JWT");
  });

  it("detects hardcoded personal OS paths while permitting documented <username> placeholders", () => {
    const badPosix = ["/", "Users", "/", "alice_dev", "/workspace"].join("");
    const badLinux = ["/", "home", "/", "deploy_bot", "/app"].join("");
    const allowedPlaceholder = ["/", "Users", "/", "<username>", "/workspace"].join("");

    const violations = scanBufferForViolations(
      "docs/sample.md",
      Buffer.from([badPosix, badLinux, allowedPlaceholder].join("\n"), "utf8"),
    );

    expect(violations).toHaveLength(2);
    expect(violations.every((v) => v.rule === "PERSONAL_POSIX_USER_PATH")).toBe(true);
  });

  it("detects raw binary archives/PDFs, private RFC1918 IPs, and non-synthetic emails", () => {
    const pdfBuf = Buffer.concat([
      Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]),
      Buffer.from("1.7 fake pdf"),
    ]);
    expect(scanBufferForViolations("fixture.pdf", pdfBuf)[0]?.rule).toBe(
      "FORBIDDEN_BINARY_DOCUMENT",
    );

    const syntheticPrivateIp = ["10", "24", "8", "15"].join(".");
    const syntheticCorpEmail = ["internal.staff", "@", "private-corp.io"].join("");

    const textViolations = scanBufferForViolations(
      "config.yaml",
      Buffer.from(
        [
          `upstream: http://${syntheticPrivateIp}:8080`,
          `owner: ${syntheticCorpEmail}`,
          "public_contact: contact@logibricks.ai",
          "synthetic_user: reviewer@example.com",
        ].join("\n"),
        "utf8",
      ),
    );
    expect(textViolations.map((v) => v.rule)).toEqual([
      "PRIVATE_NETWORK_IP",
      "NON_SYNTHETIC_EMAIL",
    ]);
  });

  it("fails closed (UNKNOWN_READ_FAILURE) when a workspace file cannot be read", () => {
    // Skip chmod permission check only when running as root inside a container.
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }

    const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-guard-failclosed-"));
    const unreadableFile = path.join(tempWorkspace, "secret.txt");
    try {
      fs.writeFileSync(unreadableFile, "opaque", { mode: 0o000 });
      const result = scanWorkspaceForOssViolations(tempWorkspace);
      expect(result.violations.some((v) => v.rule === "UNKNOWN_READ_FAILURE")).toBe(true);
    } finally {
      fs.chmodSync(unreadableFile, 0o600);
      fs.rmSync(tempWorkspace, { recursive: true, force: true });
    }
  });

  it("validates Gate G4 commit ledgers and rejects missing Revert-to-Red / Broken-by-hand evidence via guard:commit", async () => {
    const missingRevertMsg = [
      "docs(readme): document quickstart flow",
      "",
      "Add quickstart steps for operators.",
      "",
      "Before-fix reproduction (base HEAD):",
      "- Missing quickstart steps",
      "",
      "Verified (local worktree):",
      "- pnpm guard:oss: PASS",
      "",
      "Not run: runtime tests.",
    ].join("\n");

    await expect(verifyCommitAuditLedgerMessage(missingRevertMsg)).rejects.toThrow(
      /Revert-to-Red check|Broken-by-hand check/,
    );

    const validMsg = [
      "feat(guards): add local pnpm guard:commit Gate G4 verifier",
      "",
      "Expose scripts/guard-commit.mjs so local commits validate Gate G4 before push.",
      "",
      "Before-fix reproduction (base HEAD):",
      "- Commit missing Broken-by-hand check passed local guard:oss and failed CI Gate G4.",
      "",
      "Verified (local worktree):",
      "- pnpm guard:oss && pnpm test: PASS",
      "- Broken-by-hand check: omitted Revert-to-Red bullet and confirmed guard:commit fails closed.",
      "",
      "Not run: production deployment.",
    ].join("\n");

    const parsed = await verifyCommitAuditLedgerMessage(validMsg);
    expect(parsed.type).toBe("feat");
    expect(parsed.scope).toBe("guards");
  });
});
