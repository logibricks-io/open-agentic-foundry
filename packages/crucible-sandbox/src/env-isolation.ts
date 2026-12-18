import fs from "node:fs";
import path from "node:path";
import { FailClosedError } from "@foundry/contracts";

const EXPLICIT_STRIPPED_ENV_KEYS = new Set([
  "GITHUB_TOKEN",
  "GITHUB_WEBHOOK_SECRET",
  "GH_TOKEN",
  "GLAB_TOKEN",
  "FOUNDRY_DECISION_HMAC_SECRET",
  "FOUNDRY_LLM_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "MOONSHOT_API_KEY",
  "WECOM_CORP_ID",
  "WECOM_AGENT_ID",
  "WECOM_AGENT_SECRET",
  "WECOM_CALLBACK_TOKEN",
  "WECOM_CALLBACK_AES_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
]);

const SENSITIVE_ENV_SUFFIX_REGEX =
  /(?:_TOKEN|_SECRET|_API_KEY|_PRIVATE_KEY|_PASSWORD|_PASSWD|_CREDENTIAL|_CREDENTIALS)$/i;

export const DEFAULT_STAND_IN_SHIMS = [
  "security",
  "secret-tool",
  "cmdkey",
  "gcloud",
  "aws",
  "kubectl",
  "terraform",
] as const;

export interface ProvisionSandboxEnvOptions {
  baseDir: string;
  taskSlug: string;
  isolateHome?: boolean;
  stripHostCredentials?: boolean;
  standInBinaries?: readonly string[];
  allowedEnvKeys?: readonly string[];
  extraEnv?: Readonly<Record<string, string>>;
  baseEnv?: NodeJS.ProcessEnv;
}

export interface EphemeralSandboxEnv {
  rootDir: string;
  homeDir: string;
  shimsDir: string;
  tmpDir: string;
  env: Record<string, string>;
  destroy(): void;
}

export class SandboxEnvironmentBuilder {
  public static provision(options: ProvisionSandboxEnvOptions): EphemeralSandboxEnv {
    const isolateHome = options.isolateHome ?? true;
    const stripCredentials = options.stripHostCredentials ?? true;
    const allowedSet = new Set(options.allowedEnvKeys ?? []);
    const sourceEnv = options.baseEnv ?? process.env;

    const rootDir = path.resolve(options.baseDir, `env-${options.taskSlug}`);
    const homeDir = path.join(rootDir, "home");
    const xdgConfig = path.join(rootDir, "xdg-config");
    const xdgData = path.join(rootDir, "xdg-data");
    const xdgCache = path.join(rootDir, "xdg-cache");
    const xdgState = path.join(rootDir, "xdg-state");
    const appData = path.join(rootDir, "appdata");
    const tmpDir = path.join(rootDir, "tmp");
    const shimsDir = path.join(rootDir, "shims");

    for (const dir of [
      rootDir,
      homeDir,
      xdgConfig,
      xdgData,
      xdgCache,
      xdgState,
      appData,
      tmpDir,
      shimsDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const shims = options.standInBinaries ?? DEFAULT_STAND_IN_SHIMS;
    for (const binName of shims) {
      const shimPath = path.join(shimsDir, binName);
      fs.writeFileSync(
        shimPath,
        `#!/bin/sh\necho "[foundry-crucible] blocked untrusted access to ${binName}" >&2\nexit 126\n`,
        { mode: 0o755 },
      );
    }

    const env: Record<string, string> = {};
    for (const [key, val] of Object.entries(sourceEnv)) {
      if (typeof val !== "string") {
        continue;
      }
      if (
        stripCredentials &&
        !allowedSet.has(key) &&
        (EXPLICIT_STRIPPED_ENV_KEYS.has(key) || SENSITIVE_ENV_SUFFIX_REGEX.test(key))
      ) {
        continue;
      }
      env[key] = val;
    }

    if (isolateHome) {
      fs.writeFileSync(
        path.join(homeDir, ".gitconfig"),
        [
          "[user]",
          "\tname = LogiBricks.AI Labs",
          "\temail = contact@logibricks.ai",
          "[init]",
          "\tdefaultBranch = main",
          "[commit]",
          "\tgpgsign = false",
          "[credential]",
          "\thelper =",
          "",
        ].join("\n"),
        "utf8",
      );

      env.HOME = homeDir;
      env.USERPROFILE = homeDir;
      env.XDG_CONFIG_HOME = xdgConfig;
      env.XDG_DATA_HOME = xdgData;
      env.XDG_CACHE_HOME = xdgCache;
      env.XDG_STATE_HOME = xdgState;
      env.APPDATA = appData;
      env.TMPDIR = tmpDir;
      env.TMP = tmpDir;
      env.TEMP = tmpDir;
    }

    if (stripCredentials) {
      env.GIT_CONFIG_NOSYSTEM = "1";
      env.GIT_TERMINAL_PROMPT = "0";
      env.GIT_ASKPASS = "";
      env.GIT_AUTHOR_NAME = "LogiBricks.AI Labs";
      env.GIT_AUTHOR_EMAIL = "contact@logibricks.ai";
      env.GIT_COMMITTER_NAME = "LogiBricks.AI Labs";
      env.GIT_COMMITTER_EMAIL = "contact@logibricks.ai";
    }

    env.PATH = `${shimsDir}${path.delimiter}${env.PATH ?? "/usr/bin:/bin"}`;
    env.FOUNDRY_CRUCIBLE_ISOLATED = "1";

    if (options.extraEnv) {
      Object.assign(env, options.extraEnv);
    }

    return {
      rootDir,
      homeDir,
      shimsDir,
      tmpDir,
      env,
      destroy(): void {
        if (fs.existsSync(rootDir)) {
          fs.rmSync(rootDir, { recursive: true, force: true });
        }
      },
    };
  }
}

/**
 * Safely expands `manifest.verification.targeted_test_cmd` (`{{test_files}}`)
 * into a shell-free `{ command, args }` argv vector.
 */
export function expandTargetedTestArgv(
  templateCmd: string,
  testFiles: readonly string[],
): { command: string; args: string[] } {
  if (testFiles.length === 0) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      "expandTargetedTestArgv requires at least one test file",
    );
  }
  if (/[;&|`$\r\n]/.test(templateCmd)) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      `Unsafe shell metacharacters in targeted_test_cmd "${templateCmd}"`,
    );
  }
  if (!templateCmd.includes("{{test_files}}")) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      `targeted_test_cmd "${templateCmd}" is missing "{{test_files}}" placeholder`,
    );
  }

  for (const tf of testFiles) {
    if (tf.trim().length === 0 || tf.includes("\0")) {
      throw new FailClosedError("SCHEMA_INVALID", `Invalid test file path "${tf}"`);
    }
  }

  const rawTokens = templateCmd
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  const expanded: string[] = [];
  for (const token of rawTokens) {
    if (token === "{{test_files}}") {
      expanded.push(...testFiles);
    } else if (token.includes("{{test_files}}")) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        '"{{test_files}}" must appear as a standalone whitespace-delimited argv token',
      );
    } else {
      expanded.push(token);
    }
  }

  const command = expanded[0];
  if (!command) {
    throw new FailClosedError("SCHEMA_INVALID", "targeted_test_cmd produced empty command");
  }

  return {
    command,
    args: expanded.slice(1),
  };
}
