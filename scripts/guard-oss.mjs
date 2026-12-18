import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Allowed internal `@foundry/*` dependency DAG (Die Layer).
 * Every workspace package may only depend on packages strictly below it.
 */
export const ALLOWED_INTERNAL_DEPS = Object.freeze({
  "@foundry/contracts": [],
  "@foundry/state-store": ["@foundry/contracts"],
  "@foundry/crucible-sandbox": ["@foundry/contracts"],
  "@foundry/anvil-gates": ["@foundry/contracts", "@foundry/crucible-sandbox"],
  "@foundry/agent-drivers": ["@foundry/contracts", "@foundry/crucible-sandbox"],
  "@foundry/visual-qa": ["@foundry/contracts", "@foundry/crucible-sandbox"],
  "@foundry/decision-gateway": ["@foundry/contracts", "@foundry/state-store"],
  "@foundry/orchestrator": [
    "@foundry/contracts",
    "@foundry/state-store",
    "@foundry/crucible-sandbox",
    "@foundry/anvil-gates",
    "@foundry/agent-drivers",
    "@foundry/visual-qa",
    "@foundry/decision-gateway",
  ],
  "@foundry/cli": [
    "@foundry/contracts",
    "@foundry/state-store",
    "@foundry/crucible-sandbox",
    "@foundry/anvil-gates",
    "@foundry/agent-drivers",
    "@foundry/visual-qa",
    "@foundry/decision-gateway",
    "@foundry/orchestrator",
  ],
});

const ALLOWED_EMAIL_DOMAINS = new Set([
  "logibricks.ai",
  "logibricks.io",
  "example.com",
  "example.org",
  "example.net",
  "acme.test",
  "acme-org.example",
  "users.noreply.github.com",
  "localhost",
]);

const ALLOWED_PATH_PLACEHOLDERS = new Set([
  "<username>",
  "<user>",
  "<name>",
  "<developer>",
  "<os-user>",
]);

const BINARY_MAGIC_SIGNATURES = [
  { name: "ZIP/OOXML archive (PK\\x03\\x04)", bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04]) },
  { name: "PDF document (%PDF-)", bytes: Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]) },
  {
    name: "OLE2 Office document (D0 CF 11 E0)",
    bytes: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  },
  { name: "GZIP archive (1F 8B 08)", bytes: Buffer.from([0x1f, 0x8b, 0x08]) },
];

const SECRET_PATTERNS = [
  {
    rule: "SECRET_OPENAI_OR_SK_KEY",
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    rule: "SECRET_GITHUB_PAT",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
  },
  {
    rule: "SECRET_AWS_ACCESS_KEY",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    rule: "SECRET_GOOGLE_API_KEY",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    rule: "SECRET_SLACK_TOKEN",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{20,}\b/g,
  },
  {
    rule: "SECRET_PEM_PRIVATE_KEY",
    regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  },
  {
    rule: "SECRET_SIGNED_JWT",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g,
  },
];

const PERSONAL_PATH_PATTERNS = [
  {
    rule: "PERSONAL_POSIX_USER_PATH",
    regex: /(?:^|[^A-Za-z0-9_])(\/(?:Users|home)\/(<[A-Za-z0-9_-]+>|[A-Za-z0-9._-]{2,}))/g,
  },
  {
    rule: "PERSONAL_WINDOWS_USER_PATH",
    regex: /(?:^|[^A-Za-z0-9_])([A-Za-z]:\\Users\\(<[A-Za-z0-9_-]+>|[A-Za-z0-9._-]{2,}))/g,
  },
];

const PRIVATE_IP_REGEX =
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.169\.254)\b/g;

const EMAIL_REGEX =
  /(?<![A-Za-z0-9/_.-])([A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}))/g;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".foundry-state",
  ".scratch",
  ".pnpm-store",
]);

/**
 * Inspects a raw file buffer for zero-leakage OSS violations.
 * Never mutates input; returns structured violations with line numbers when applicable.
 */
export function scanBufferForViolations(relativePath, buffer) {
  const violations = [];

  for (const sig of BINARY_MAGIC_SIGNATURES) {
    if (buffer.length >= sig.bytes.length && buffer.subarray(0, sig.bytes.length).equals(sig.bytes)) {
      violations.push({
        file: relativePath,
        line: 1,
        rule: "FORBIDDEN_BINARY_DOCUMENT",
        detail: `Detected raw binary magic header: ${sig.name}`,
      });
      return violations;
    }
  }

  if (buffer.includes(0x00)) {
    violations.push({
      file: relativePath,
      line: 1,
      rule: "FORBIDDEN_BINARY_BLOB",
      detail: "Unexpected NUL byte in tracked source/documentation file",
    });
    return violations;
  }

  const content = buffer.toString("utf8");
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? "";
    const lineNumber = idx + 1;

    for (const { rule, regex } of SECRET_PATTERNS) {
      regex.lastIndex = 0;
      const match = regex.exec(line);
      if (match) {
        violations.push({
          file: relativePath,
          line: lineNumber,
          rule,
          detail: `Matched credential/key pattern (${match[0].slice(0, 12)}...)`,
        });
      }
    }

    for (const { rule, regex } of PERSONAL_PATH_PATTERNS) {
      regex.lastIndex = 0;
      let match = regex.exec(line);
      while (match !== null) {
        const fullPath = match[1] ?? "";
        const userSegment = (match[2] ?? "").toLowerCase();
        if (!ALLOWED_PATH_PLACEHOLDERS.has(userSegment)) {
          violations.push({
            file: relativePath,
            line: lineNumber,
            rule,
            detail: `Hardcoded machine user path "${fullPath}" (use environment config or <username> placeholder)`,
          });
        }
        match = regex.exec(line);
      }
    }

    PRIVATE_IP_REGEX.lastIndex = 0;
    const ipMatch = PRIVATE_IP_REGEX.exec(line);
    if (ipMatch) {
      violations.push({
        file: relativePath,
        line: lineNumber,
        rule: "PRIVATE_NETWORK_IP",
        detail: `Hardcoded RFC1918 / metadata IP address "${ipMatch[0]}"`,
      });
    }

    EMAIL_REGEX.lastIndex = 0;
    let emailMatch = EMAIL_REGEX.exec(line);
    while (emailMatch !== null) {
      const fullEmail = emailMatch[1] ?? "";
      const domain = (emailMatch[2] ?? "").toLowerCase();
      if (!ALLOWED_EMAIL_DOMAINS.has(domain)) {
        violations.push({
          file: relativePath,
          line: lineNumber,
          rule: "NON_SYNTHETIC_EMAIL",
          detail: `Email "${fullEmail}" uses non-approved domain "${domain}"`,
        });
      }
      emailMatch = EMAIL_REGEX.exec(line);
    }
  }

  return violations;
}

function listWorkspaceFilesFallback(rootDir, currentDir = rootDir, acc = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      listWorkspaceFilesFallback(rootDir, abs, acc);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      acc.push(path.relative(rootDir, abs).split(path.sep).join("/"));
    }
  }
  return acc;
}

export function listCandidateWorkspaceFiles(rootDir) {
  const gitDir = path.join(rootDir, ".git");
  if (fs.existsSync(gitDir)) {
    const out = execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd: rootDir, encoding: "buffer" },
    );
    return out
      .toString("utf8")
      .split("\0")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return listWorkspaceFilesFallback(rootDir);
}

/**
 * Scans all tracked and untracked (non-ignored) files in `rootDir`.
 * Fails closed (`UNKNOWN_READ_FAILURE`) if an existing file cannot be read.
 */
export function scanWorkspaceForOssViolations(rootDir) {
  const files = listCandidateWorkspaceFiles(rootDir);
  const violations = [];

  for (const relPath of files) {
    const absPath = path.join(rootDir, relPath);
    let stat;
    try {
      stat = fs.lstatSync(absPath);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
        // Tracked file unstaged-deleted in working tree.
        continue;
      }
      violations.push({
        file: relPath,
        line: 1,
        rule: "UNKNOWN_READ_FAILURE",
        detail: `Failed closed: unable to stat file (${String(err)})`,
      });
      continue;
    }

    if (stat.isDirectory()) {
      continue;
    }

    let buffer;
    try {
      buffer = fs.readFileSync(absPath);
    } catch (err) {
      violations.push({
        file: relPath,
        line: 1,
        rule: "UNKNOWN_READ_FAILURE",
        detail: `Failed closed: unable to read file (${String(err)})`,
      });
      continue;
    }

    violations.push(...scanBufferForViolations(relPath, buffer));
  }

  return { scannedFileCount: files.length, violations };
}

function collectTsFiles(dirPath, acc = []) {
  if (!fs.existsSync(dirPath)) {
    return acc;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectTsFiles(full, acc);
    } else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) {
      acc.push(full);
    }
  }
  return acc;
}

/**
 * Verifies monorepo architectural boundaries, ESM contract, dependency DAG,
 * and subsystem specification links under `docs/subsystems/README.md`.
 */
export function scanArchitectureBoundaries(rootDir) {
  const violations = [];
  const packagesDir = path.join(rootDir, "packages");
  if (!fs.existsSync(packagesDir)) {
    return violations;
  }

  const subsystemIndexPath = path.join(rootDir, "docs", "subsystems", "README.md");
  let subsystemIndexContent = "";
  try {
    subsystemIndexContent = fs.readFileSync(subsystemIndexPath, "utf8");
  } catch (err) {
    violations.push({
      file: "docs/subsystems/README.md",
      line: 1,
      rule: "UNKNOWN_SUBSYSTEM_INDEX",
      detail: `Failed closed: unable to read docs/subsystems/README.md (${String(err)})`,
    });
    return violations;
  }

  const packageDirs = fs
    .readdirSync(packagesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  for (const dirName of packageDirs) {
    const pkgJsonRel = `packages/${dirName}/package.json`;
    const pkgJsonAbs = path.join(packagesDir, dirName, "package.json");
    let pkgJson;
    try {
      pkgJson = JSON.parse(fs.readFileSync(pkgJsonAbs, "utf8"));
    } catch (err) {
      violations.push({
        file: pkgJsonRel,
        line: 1,
        rule: "INVALID_PACKAGE_MANIFEST",
        detail: `Failed closed: unable to parse package.json (${String(err)})`,
      });
      continue;
    }

    const pkgName = pkgJson.name;
    const expectedName = `@foundry/${dirName}`;
    if (pkgName !== expectedName) {
      violations.push({
        file: pkgJsonRel,
        line: 1,
        rule: "PACKAGE_NAME_MISMATCH",
        detail: `Expected package name "${expectedName}", found "${String(pkgName)}"`,
      });
    }

    if (pkgJson.type !== "module") {
      violations.push({
        file: pkgJsonRel,
        line: 1,
        rule: "ESM_MODULE_REQUIRED",
        detail: `Workspace package "${expectedName}" must declare "type": "module"`,
      });
    }

    const allowedDeps = ALLOWED_INTERNAL_DEPS[pkgName];
    if (!allowedDeps) {
      violations.push({
        file: pkgJsonRel,
        line: 1,
        rule: "UNREGISTERED_ARCHITECTURE_PACKAGE",
        detail: `Package "${String(pkgName)}" is not registered in ALLOWED_INTERNAL_DEPS`,
      });
      continue;
    }

    const declaredRuntimeDeps = Object.keys(pkgJson.dependencies ?? {});
    const declaredAllDeps = new Set([
      ...declaredRuntimeDeps,
      ...Object.keys(pkgJson.devDependencies ?? {}),
    ]);

    for (const dep of declaredAllDeps) {
      if (dep.startsWith("@foundry/") && !allowedDeps.includes(dep)) {
        violations.push({
          file: pkgJsonRel,
          line: 1,
          rule: "FORBIDDEN_LAYER_DEPENDENCY",
          detail: `"${pkgName}" cannot depend on "${dep}" (allowed: [${allowedDeps.join(", ")}])`,
        });
      }
    }

    // Verify owning subsystem design doc link exists in docs/subsystems/README.md.
    const pkgPathToken = `packages/${dirName}`;
    const matchingIndexLine = subsystemIndexContent
      .split(/\r?\n/)
      .find((line) => line.includes(`\`${pkgPathToken}\``));
    if (!matchingIndexLine) {
      violations.push({
        file: "docs/subsystems/README.md",
        line: 1,
        rule: "MISSING_SUBSYSTEM_INDEX_ROW",
        detail: `Implemented package "${pkgPathToken}" is missing from docs/subsystems/README.md`,
      });
    } else {
      const linkMatch = /\[[^\]]+\]\(([^)]+\.md)\)/.exec(matchingIndexLine);
      if (!linkMatch || !linkMatch[1]) {
        violations.push({
          file: "docs/subsystems/README.md",
          line: 1,
          rule: "MISSING_SUBSYSTEM_DOC_LINK",
          detail: `Row for "${pkgPathToken}" in docs/subsystems/README.md must link to an owning *.md spec`,
        });
      } else {
        const linkedSpecAbs = path.resolve(path.dirname(subsystemIndexPath), linkMatch[1]);
        if (!fs.existsSync(linkedSpecAbs)) {
          violations.push({
            file: "docs/subsystems/README.md",
            line: 1,
            rule: "BROKEN_SUBSYSTEM_DOC_LINK",
            detail: `Linked subsystem spec "${linkMatch[1]}" for "${pkgPathToken}" does not exist`,
          });
        }
      }
    }

    // Scan source files for illegal cross-package relative traversal or undeclared @foundry/* imports.
    const srcDir = path.join(packagesDir, dirName, "src");
    const tsFiles = collectTsFiles(srcDir);
    const importRegex =
      /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g;

    for (const tsAbs of tsFiles) {
      const tsRel = path.relative(rootDir, tsAbs).split(path.sep).join("/");
      const srcText = fs.readFileSync(tsAbs, "utf8");
      const lines = srcText.split(/\r?\n/);

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? "";
        importRegex.lastIndex = 0;
        let match = importRegex.exec(line);
        while (match !== null) {
          const specifier = match[1] ?? "";
          if (specifier.startsWith(".")) {
            const resolvedTarget = path.resolve(path.dirname(tsAbs), specifier);
            const pkgRoot = path.join(packagesDir, dirName);
            if (!resolvedTarget.startsWith(pkgRoot + path.sep)) {
              violations.push({
                file: tsRel,
                line: i + 1,
                rule: "CROSS_PACKAGE_RELATIVE_IMPORT",
                detail: `Relative import "${specifier}" escapes package root "${pkgPathToken}"`,
              });
            }
          } else if (specifier.startsWith("@foundry/")) {
            const parts = specifier.split("/");
            const targetPkg = `${parts[0]}/${parts[1]}`;
            if (!allowedDeps.includes(targetPkg)) {
              violations.push({
                file: tsRel,
                line: i + 1,
                rule: "FORBIDDEN_LAYER_IMPORT",
                detail: `Import "${specifier}" violates allowed layer DAG for "${pkgName}"`,
              });
            } else if (!declaredRuntimeDeps.includes(targetPkg)) {
              violations.push({
                file: tsRel,
                line: i + 1,
                rule: "UNDECLARED_WORKSPACE_IMPORT",
                detail: `Import "${specifier}" must be declared in "${pkgJsonRel}" dependencies`,
              });
            }
          }
          match = importRegex.exec(line);
        }
      }
    }
  }

  return violations;
}

function runCli() {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const ossResult = scanWorkspaceForOssViolations(rootDir);
  const archViolations = scanArchitectureBoundaries(rootDir);
  const allViolations = [...ossResult.violations, ...archViolations];

  if (allViolations.length > 0) {
    process.stderr.write(
      `[guard:oss] FAILED with ${allViolations.length} violation(s) across ${ossResult.scannedFileCount} files:\n`,
    );
    for (const v of allViolations) {
      process.stderr.write(`  - ${v.file}:${v.line} [${v.rule}] ${v.detail}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `[guard:oss] OK — scanned ${ossResult.scannedFileCount} workspace files (0 OSS leaks, 0 boundary violations).\n`,
  );
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runCli();
}
