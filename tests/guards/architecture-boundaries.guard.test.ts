import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_INTERNAL_DEPS,
  scanArchitectureBoundaries,
} from "../../scripts/guard-oss.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("Die Guard: Monorepo Layer DAG & Subsystem Ownership Boundaries", () => {
  it("validates current repository package boundaries and subsystem links cleanly", () => {
    const violations = scanArchitectureBoundaries(REPO_ROOT);
    expect(violations).toEqual([]);
  });

  it("ensures ALLOWED_INTERNAL_DEPS forms a strict acyclic DAG rooted at @foundry/contracts", () => {
    expect(ALLOWED_INTERNAL_DEPS["@foundry/contracts"]).toEqual([]);

    const visiting = new Set<string>();
    const visited = new Set<string>();

    function visit(pkg: string): void {
      if (visited.has(pkg)) return;
      if (visiting.has(pkg)) {
        throw new Error(`Cycle detected in ALLOWED_INTERNAL_DEPS at ${pkg}`);
      }
      visiting.add(pkg);
      for (const dep of ALLOWED_INTERNAL_DEPS[pkg] ?? []) {
        expect(ALLOWED_INTERNAL_DEPS[dep]).toBeDefined();
        visit(dep);
      }
      visiting.delete(pkg);
      visited.add(pkg);
    }

    for (const pkg of Object.keys(ALLOWED_INTERNAL_DEPS)) {
      visit(pkg);
    }
  });

  it("rejects forbidden upward layer dependencies, cross-package relative traversal, and missing subsystem doc links", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-arch-guard-"));
    try {
      fs.mkdirSync(path.join(tempRoot, "docs", "subsystems"), { recursive: true });
      fs.writeFileSync(
        path.join(tempRoot, "docs", "subsystems", "README.md"),
        "# Subsystems\n| 1 | `packages/contracts` | No markdown link here |\n",
        "utf8",
      );

      const contractsSrc = path.join(tempRoot, "packages", "contracts", "src");
      fs.mkdirSync(contractsSrc, { recursive: true });
      fs.writeFileSync(
        path.join(tempRoot, "packages", "contracts", "package.json"),
        JSON.stringify({
          name: "@foundry/contracts",
          type: "module",
          dependencies: {
            "@foundry/state-store": "workspace:*",
          },
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(contractsSrc, "index.ts"),
        'import { something } from "../../state-store/src/index.js";\nexport { something };\n',
        "utf8",
      );

      const violations = scanArchitectureBoundaries(tempRoot);
      const rules = violations.map((v) => v.rule);

      expect(rules).toContain("FORBIDDEN_LAYER_DEPENDENCY");
      expect(rules).toContain("MISSING_SUBSYSTEM_DOC_LINK");
      expect(rules).toContain("CROSS_PACKAGE_RELATIVE_IMPORT");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
