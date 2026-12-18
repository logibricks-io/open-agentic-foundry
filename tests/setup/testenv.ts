import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll } from "vitest";
import { scanArchitectureBoundaries } from "../../scripts/guard-oss.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const STRIPPED_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "GITHUB_TOKEN",
  "GITHUB_WEBHOOK_SECRET",
  "FOUNDRY_DECISION_HMAC_SECRET",
  "FOUNDRY_LLM_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "WECOM_AGENT_SECRET",
  "WECOM_CALLBACK_TOKEN",
  "WECOM_CALLBACK_AES_KEY",
  "SSH_AUTH_SOCK",
  "GIT_ASKPASS",
] as const;

const STAND_IN_BINARIES = [
  "security",
  "secret-tool",
  "cmdkey",
  "gh",
  "gcloud",
  "aws",
  "kubectl",
  "terraform",
] as const;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]);

function isAllowedLoopbackTarget(host: string | undefined): boolean {
  if (!host || host.length === 0) {
    return true;
  }
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

let savedEnv: NodeJS.ProcessEnv = {};
let ephemeralRoot = "";
let originalSocketConnect: typeof net.Socket.prototype.connect | undefined;
let originalFetch: typeof globalThis.fetch | undefined;

beforeAll(() => {
  savedEnv = { ...process.env };
  ephemeralRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-testenv-"));

  const homeDir = path.join(ephemeralRoot, "home");
  const xdgConfig = path.join(ephemeralRoot, "xdg-config");
  const xdgData = path.join(ephemeralRoot, "xdg-data");
  const xdgCache = path.join(ephemeralRoot, "xdg-cache");
  const xdgState = path.join(ephemeralRoot, "xdg-state");
  const appData = path.join(ephemeralRoot, "appdata");
  const shimsDir = path.join(ephemeralRoot, "shims");

  for (const dir of [homeDir, xdgConfig, xdgData, xdgCache, xdgState, appData, shimsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  for (const binName of STAND_IN_BINARIES) {
    const shimPath = path.join(shimsDir, binName);
    fs.writeFileSync(
      shimPath,
      `#!/bin/sh\necho "[foundry-testenv] blocked ambient binary: ${binName}" >&2\nexit 126\n`,
      { mode: 0o755 },
    );
  }

  fs.writeFileSync(
    path.join(homeDir, ".gitconfig"),
    [
      "[user]",
      "\tname = Foundry Test Runner",
      "\temail = test-runner@example.com",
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

  for (const key of STRIPPED_ENV_KEYS) {
    delete process.env[key];
  }

  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_DATA_HOME = xdgData;
  process.env.XDG_CACHE_HOME = xdgCache;
  process.env.XDG_STATE_HOME = xdgState;
  process.env.APPDATA = appData;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_TERMINAL_PROMPT = "0";
  process.env.FOUNDRY_TESTENV_ACTIVE = "1";
  process.env.FOUNDRY_TESTENV_ROOT = ephemeralRoot;
  process.env.PATH = `${shimsDir}${path.delimiter}${savedEnv.PATH ?? ""}`;

  // Intercept raw outbound TCP connections outside loopback/Unix sockets.
  originalSocketConnect = net.Socket.prototype.connect;
  const rawConnect = originalSocketConnect as (
    this: net.Socket,
    ...callArgs: unknown[]
  ) => net.Socket;
  const guardedConnect = function patchedConnect(
    this: net.Socket,
    ...args: unknown[]
  ): net.Socket {
    const first = args[0];
    if (typeof first === "object" && first !== null && !Array.isArray(first)) {
      const opts = first as { path?: unknown; host?: unknown; port?: unknown };
      if (typeof opts.path === "string") {
        return rawConnect.apply(this, args);
      }
      const host = typeof opts.host === "string" ? opts.host : undefined;
      if (!isAllowedLoopbackTarget(host)) {
        throw new Error(
          `[foundry-testenv] Outbound network egress blocked in deterministic testenv (${String(host)}:${String(opts.port ?? "?")})`,
        );
      }
    } else if (typeof first === "number") {
      const maybeHost = typeof args[1] === "string" ? args[1] : undefined;
      if (!isAllowedLoopbackTarget(maybeHost)) {
        throw new Error(
          `[foundry-testenv] Outbound network egress blocked in deterministic testenv (${String(maybeHost)}:${String(first)})`,
        );
      }
    }
    return rawConnect.apply(this, args);
  };
  net.Socket.prototype.connect = guardedConnect as typeof net.Socket.prototype.connect;

  // Intercept global fetch() calls targeting non-loopback hosts.
  originalFetch = globalThis.fetch;
  const rawFetch = originalFetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const parsed = new URL(urlStr);
    if (!isAllowedLoopbackTarget(parsed.hostname)) {
      throw new Error(
        `[foundry-testenv] Outbound HTTP fetch blocked in deterministic testenv (${parsed.origin})`,
      );
    }
    return rawFetch(input, init);
  };

  // Stage-4 Twin-Die: run architectural boundary checks even during single-package test runs.
  const boundaryViolations = scanArchitectureBoundaries(REPO_ROOT);
  if (boundaryViolations.length > 0) {
    const formatted = boundaryViolations
      .map((v) => `${v.file}:${String(v.line)} [${v.rule}] ${v.detail}`)
      .join("\n");
    throw new Error(`[foundry-twin-die] Architectural boundary violations:\n${formatted}`);
  }
});

afterAll(() => {
  if (originalSocketConnect) {
    net.Socket.prototype.connect = originalSocketConnect;
  }
  if (originalFetch) {
    globalThis.fetch = originalFetch;
  }

  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, savedEnv);

  if (ephemeralRoot && fs.existsSync(ephemeralRoot)) {
    fs.rmSync(ephemeralRoot, { recursive: true, force: true });
  }
});
