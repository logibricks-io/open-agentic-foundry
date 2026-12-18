import fs from "node:fs";
import path from "node:path";
import {
  type CartridgeManifest,
  FailClosedError,
  parseCartridgeManifestYaml,
} from "@foundry/contracts";
import { stringify as stringifyYaml } from "yaml";

export interface DetectedCartridgeStack {
  language: CartridgeManifest["project"]["language"];
  packageManager: string;
  installCmd: string;
  testGlobs: string[];
  guardsCmd: string;
  targetedTestCmd: string;
  typecheckCmd: string;
  unitTestCmd: string;
}

export function detectRepositoryStack(targetDir: string): DetectedCartridgeStack {
  if (fs.existsSync(path.join(targetDir, "Cargo.toml"))) {
    return {
      language: "rust",
      packageManager: "cargo",
      installCmd: "cargo fetch",
      testGlobs: ["tests/**", "**/*_test.rs"],
      guardsCmd: "cargo check --quiet",
      targetedTestCmd: "cargo test {{test_files}}",
      typecheckCmd: "cargo check --all-targets",
      unitTestCmd: "cargo test",
    };
  }

  if (fs.existsSync(path.join(targetDir, "go.mod"))) {
    return {
      language: "go",
      packageManager: "go",
      installCmd: "go mod download",
      testGlobs: ["**/*_test.go"],
      guardsCmd: "go vet ./...",
      targetedTestCmd: "go test {{test_files}}",
      typecheckCmd: "go vet ./...",
      unitTestCmd: "go test ./...",
    };
  }

  if (fs.existsSync(path.join(targetDir, "pyproject.toml"))) {
    return {
      language: "python",
      packageManager: "uv",
      installCmd: "uv sync",
      testGlobs: ["tests/**", "**/test_*.py", "**/*_test.py"],
      guardsCmd: "pytest --collect-only -q",
      targetedTestCmd: "pytest {{test_files}}",
      typecheckCmd: "mypy .",
      unitTestCmd: "pytest",
    };
  }

  if (fs.existsSync(path.join(targetDir, "pom.xml"))) {
    return {
      language: "java",
      packageManager: "maven",
      installCmd: "mvn dependency:go-offline -B",
      testGlobs: ["src/test/**"],
      guardsCmd: "mvn validate -B",
      targetedTestCmd: "mvn test -Dtest={{test_files}}",
      typecheckCmd: "mvn test-compile -B",
      unitTestCmd: "mvn test -B",
    };
  }

  const hasYarn = fs.existsSync(path.join(targetDir, "yarn.lock"));
  const hasNpm = fs.existsSync(path.join(targetDir, "package-lock.json"));
  const pm = hasYarn ? "yarn" : hasNpm ? "npm" : "pnpm";
  const isTs =
    fs.existsSync(path.join(targetDir, "tsconfig.json")) ||
    !fs.existsSync(path.join(targetDir, "package.json"));

  return {
    language: isTs ? "typescript" : "javascript",
    packageManager: pm,
    installCmd:
      pm === "pnpm"
        ? "pnpm install --frozen-lockfile"
        : pm === "yarn"
          ? "yarn install --immutable"
          : "npm ci",
    testGlobs: ["**/*.test.ts", "**/*.spec.ts", "**/*.test.mjs", "tests/**"],
    guardsCmd: `${pm} run guard:oss`,
    targetedTestCmd: `${pm} vitest run {{test_files}}`,
    typecheckCmd: `${pm} run typecheck`,
    unitTestCmd: `${pm} test`,
  };
}

function sanitizeProjectSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length >= 2 ? cleaned.slice(0, 64) : `cartridge-${cleaned || "app"}`;
}

export interface InitCartridgeOptions {
  targetDir: string;
  projectId?: string;
  repoSlug?: string;
  defaultBranch?: string;
  siblingLinks?: ReadonlyArray<{ alias: string; upstreamProjectId: string }>;
  withGuardDie?: boolean;
  force?: boolean;
}

export interface InitCartridgeResult {
  manifestPath: string;
  manifest: CartridgeManifest;
  createdContextFiles: string[];
}

export function initializeTargetCartridge(options: InitCartridgeOptions): InitCartridgeResult {
  const targetDir = path.resolve(options.targetDir);
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    throw new FailClosedError(
      "UNKNOWN_READ_FAILURE",
      `Target cartridge directory "${targetDir}" does not exist`,
    );
  }

  const manifestPath = path.join(targetDir, ".foundry", "manifest.yaml");
  if (fs.existsSync(manifestPath) && !options.force) {
    throw new FailClosedError(
      "SUBSYSTEM_INVARIANT_VIOLATION",
      `Cartridge manifest already exists at "${manifestPath}" (pass --force to overwrite)`,
    );
  }

  const stack = detectRepositoryStack(targetDir);
  const folderSlug = sanitizeProjectSlug(path.basename(targetDir));
  const projectId = options.projectId ? sanitizeProjectSlug(options.projectId) : folderSlug;
  const repoSlug = options.repoSlug ?? `acme-org/${projectId}`;
  const defaultBranch = options.defaultBranch ?? "main";

  const candidateObject = {
    apiVersion: "foundry.logibricks.io/v1alpha1",
    kind: "CartridgeManifest",
    project: {
      id: projectId,
      repo: repoSlug,
      default_branch: defaultBranch,
      language: stack.language,
      package_manager: stack.packageManager,
      context: {
        turn0_files: ["CLAUDE.md", "AGENTS.md", "LESSONS.md"],
        standards_file: "docs/code-standards.md",
        subsystem_docs_dir: "docs/subsystems",
      },
      sibling_links: (options.siblingLinks ?? []).map((s) => ({
        alias: s.alias,
        upstream_project_id: s.upstreamProjectId,
        mode: "paired-capsule-or-main-mirror",
      })),
      downstream_dependents: [],
    },
    sandbox: {
      isolate_home: true,
      strip_host_git_credentials: true,
      ephemeral_ports: true,
      install_cmd: stack.installCmd,
    },
    boundaries: {
      test_globs: stack.testGlobs,
      ui_globs: ["apps/web/src/**/*.tsx", "packages/ui/src/**"],
      harm_redline_globs: [
        ".github/workflows/**",
        ".foundry/manifest.yaml",
        "db/migrations/**",
        "**/package.json",
        "pnpm-lock.yaml",
      ],
      subsystem_ownership: [],
    },
    verification: {
      guards_cmd: options.withGuardDie ? "node .foundry/guards.mjs" : stack.guardsCmd,
      targeted_test_cmd: stack.targetedTestCmd,
      typecheck_cmd: stack.typecheckCmd,
      unit_test_cmd: stack.unitTestCmd,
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
      strategy: "staged-soak",
      require_head_sha_match: true,
      channels: [
        {
          name: "edge",
          auto_publish_on_merge: true,
          publish_cmd: `${stack.packageManager} run release:edge`,
          soak_hours: 0,
        },
        {
          name: "rc",
          auto_promote_from: "edge",
          publish_cmd: `${stack.packageManager} run release:rc`,
          soak_hours: 24,
          abort_on_regression_labels: ["regression:rc", "severity:p0"],
        },
        {
          name: "stable",
          auto_promote_from: "rc",
          publish_cmd: `${stack.packageManager} run release:stable`,
          soak_hours: 48,
        },
      ],
    },
  };

  const yamlText = `# Generated by Open Agentic Foundry (\`foundry init\`)\n${stringifyYaml(candidateObject)}`;
  const validated = parseCartridgeManifestYaml(yamlText, manifestPath);

  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, yamlText, "utf8");

  const createdContextFiles: string[] = [];
  const seedGovernanceFiles: Array<[string, string]> = [
    ["CLAUDE.md", ["@AGENTS.md", "@LESSONS.md", ""].join("\n")],
    [
      "AGENTS.md",
      `# Agent Governance — ${projectId}\n\nRead \`docs/code-standards.md\` and \`LESSONS.md\` before modifying source files.\n`,
    ],
    [
      "LESSONS.md",
      `<!-- reviewed-through: bootstrap (2026-06-15T12:00:00.000Z) -->\n# Lessons Ledger — ${projectId}\n`,
    ],
    [
      "docs/code-standards.md",
      `# Code & Verification Standards — ${projectId}\n\nEvery bug fix requires a test proven Red before the fix and Green after.\n`,
    ],
  ];

  for (const [rel, content] of seedGovernanceFiles) {
    const abs = path.join(targetDir, rel);
    if (!fs.existsSync(abs)) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
      createdContextFiles.push(rel);
    }
  }
  fs.mkdirSync(path.join(targetDir, "docs", "subsystems"), { recursive: true });

  if (options.withGuardDie) {
    const guardDieRel = ".foundry/guards.mjs";
    const guardDieAbs = path.join(targetDir, guardDieRel);
    if (!fs.existsSync(guardDieAbs) || options.force) {
      fs.writeFileSync(
        guardDieAbs,
        [
          'import { execFileSync } from "node:child_process";',
          'import fs from "node:fs";',
          'const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\\0").filter(Boolean);',
          "const secretRe = /\\b(?:gh[pousr]_[A-Za-z0-9]{30,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,})\\b/;",
          "for (const rel of files) {",
          "  if (!fs.existsSync(rel) || fs.statSync(rel).isDirectory()) continue;",
          '  const text = fs.readFileSync(rel, "utf8");',
          "  if (secretRe.test(text)) {",
          '    process.stderr.write(`[cartridge-guard] secret token detected in ${rel}\\n`);',
          "    process.exit(1);",
          "  }",
          "}",
          'process.stdout.write(`[cartridge-guard] OK (${files.length} tracked files checked)\\n`);',
          "",
        ].join("\n"),
        "utf8",
      );
      createdContextFiles.push(guardDieRel);
    }
  }

  return {
    manifestPath,
    manifest: validated,
    createdContextFiles,
  };
}
