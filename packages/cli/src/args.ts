import { FailClosedError } from "@foundry/contracts";

export interface ParsedCliArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "json",
  "force",
  "dry-run",
  "shadow-merge",
  "direct-store",
  "allow-temp-worktree-root",
  "with-guard-die",
]);

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;
    if (token === "-h") {
      flags.set("help", true);
      i += 1;
      continue;
    }
    if (token === "-v") {
      flags.set("version", true);
      i += 1;
      continue;
    }

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx).trim();
        const val = token.slice(eqIdx + 1);
        flags.set(key, BOOLEAN_FLAGS.has(key) ? val !== "false" : val);
        i += 1;
        continue;
      }

      const key = token.slice(2).trim();
      if (BOOLEAN_FLAGS.has(key)) {
        flags.set(key, true);
        i += 1;
        continue;
      }

      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new FailClosedError(
          "SCHEMA_INVALID",
          `CLI option "--${key}" requires a value`,
        );
      }
      flags.set(key, next);
      i += 2;
      continue;
    }

    positionals.push(token);
    i += 1;
  }

  return { positionals, flags };
}

export function getStringFlag(
  flags: ReadonlyMap<string, string | boolean>,
  name: string,
): string | undefined {
  const val = flags.get(name);
  return typeof val === "string" ? val : undefined;
}

export function getBooleanFlag(
  flags: ReadonlyMap<string, string | boolean>,
  name: string,
): boolean {
  return flags.get(name) === true;
}
