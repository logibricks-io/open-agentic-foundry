import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AgentDriverIdSchema,
  areDriversOrthogonal,
  type Clock,
  FailClosedError,
  loadCartridgeManifestFile,
  SystemClock,
  TASK_STATES,
  type TaskPriority,
  TaskPrioritySchema,
  TaskStateSchema,
} from "@foundry/contracts";
import { CrucibleSandboxManager, WorktreePathPolicy } from "@foundry/crucible-sandbox";
import { DecisionHmacSigner, LocalDecisionCliClient } from "@foundry/decision-gateway";
import { type ForensicSparkIncident, NightlyRetroAuditor } from "@foundry/orchestrator";
import { FoundryStateStore } from "@foundry/state-store";
import { getBooleanFlag, getStringFlag, parseCliArgs } from "./args.js";
import { FoundryDaemonRuntime } from "./daemon-runtime.js";
import { initializeTargetCartridge } from "./init-generator.js";

export interface CliIoStreams {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  clock?: Clock;
}

const FOUNDRY_CLI_VERSION = "0.1.0";

const KNOWN_AGENT_BINARIES: ReadonlyArray<{ driverId: string; binary: string }> = [
  { driverId: "claude-code", binary: "claude" },
  { driverId: "codex", binary: "codex" },
  { driverId: "antigravity", binary: "agy" },
  { driverId: "cursor", binary: "cursor-agent" },
  { driverId: "zcode", binary: "zcode" },
  { driverId: "kimi", binary: "kimi" },
  { driverId: "grok", binary: "grok" },
  { driverId: "copilot", binary: "copilot" },
];

function isExecutableOnPath(binary: string, envPath: string | undefined): boolean {
  if (!envPath) return false;
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return true;
      }
    } catch {
      // Continue searching PATH.
    }
  }
  return false;
}

function renderUsage(): string {
  return [
    "Open Agentic Foundry Control Plane CLI (v0.1.0)",
    "Autonomous Agents. Mechanical Laws. Tempered Software.",
    "",
    "Usage: foundry <command> [options]",
    "",
    "Commands:",
    "  init       Scaffold .foundry/manifest.yaml and Turn-0 governance files in a target repo",
    "  doctor     Verify Node/Git toolchain, worktree policy, SQLite WAL store, and agent CLIs",
    "  enqueue    Register cartridge/mirror and enqueue a prioritized task (P0..P3)",
    "  status     Inspect control-plane state summary, open DecisionTickets, or single task audit",
    "  decide     Resolve an open DecisionTicket via signed HTTP webhook or local state store",
    "  retro      Run Nightly Retro Auditor advancing LESSONS.md (Spark) and 3x Alloy promotions",
    "  daemon     Operate control-plane loop (recover | run-once | start)",
    "",
  ].join("\n");
}

export function normalizeLoopbackConnectHost(listenHost: string): string {
  const trimmed = listenHost.trim();
  if (trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]") {
    return "127.0.0.1";
  }
  return trimmed;
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

function resolveHmacSecret(
  flagVal: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const raw = flagVal ?? env.FOUNDRY_DECISION_HMAC_SECRET ?? "";
  if (!raw) {
    throw new FailClosedError(
      "SIGNATURE_INVALID",
      "FOUNDRY_DECISION_HMAC_SECRET (or --hmac-secret) is required",
    );
  }
  return raw;
}

export async function runFoundryCli(
  argv: readonly string[],
  io?: Partial<CliIoStreams>,
): Promise<number> {
  const env = io?.env ?? process.env;
  const cwd = io?.cwd ?? process.cwd();
  const clock = io?.clock ?? new SystemClock();
  const writeOut = io?.stdout ?? ((s: string) => process.stdout.write(s));
  const writeErr = io?.stderr ?? ((s: string) => process.stderr.write(s));

  try {
    const parsed = parseCliArgs(argv);
    if (getBooleanFlag(parsed.flags, "version")) {
      writeOut(`${FOUNDRY_CLI_VERSION}\n`);
      return 0;
    }

    const subcommand = parsed.positionals[0];
    if (!subcommand || getBooleanFlag(parsed.flags, "help")) {
      writeOut(renderUsage());
      return 0;
    }

    const jsonOut = getBooleanFlag(parsed.flags, "json");
    const dataDir = path.resolve(
      cwd,
      getStringFlag(parsed.flags, "data-dir") ?? env.FOUNDRY_DATA_DIR ?? "./.foundry-state",
    );
    const worktreeRoot =
      getStringFlag(parsed.flags, "worktree-root") ?? env.FOUNDRY_WORKTREE_ROOT;
    const allowTempWorktreeRoot = getBooleanFlag(parsed.flags, "allow-temp-worktree-root");

    // -------------------------------------------------------------------------
    // 1. `foundry init`
    // -------------------------------------------------------------------------
    if (subcommand === "init") {
      const targetDir = path.resolve(cwd, getStringFlag(parsed.flags, "target") ?? ".");
      const siblingRaw = getStringFlag(parsed.flags, "sibling-link");
      const siblingLinks = siblingRaw
        ? siblingRaw
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0)
            .map((entry) => {
              const sep = entry.indexOf(":");
              if (sep <= 0 || sep === entry.length - 1) {
                throw new FailClosedError(
                  "SCHEMA_INVALID",
                  `Invalid --sibling-link "${entry}" (expected <relativeAlias>:<upstreamProjectId>)`,
                );
              }
              return {
                alias: entry.slice(0, sep),
                upstreamProjectId: entry.slice(sep + 1),
              };
            })
        : undefined;

      const result = initializeTargetCartridge({
        targetDir,
        projectId: getStringFlag(parsed.flags, "project-id"),
        repoSlug: getStringFlag(parsed.flags, "repo"),
        defaultBranch: getStringFlag(parsed.flags, "branch"),
        siblingLinks,
        withGuardDie: getBooleanFlag(parsed.flags, "with-guard-die"),
        force: getBooleanFlag(parsed.flags, "force"),
      });

      if (jsonOut) {
        writeOut(
          `${JSON.stringify({
            status: "ok",
            manifestPath: result.manifestPath,
            projectId: result.manifest.project.id,
            language: result.manifest.project.language,
            createdContextFiles: result.createdContextFiles,
          })}\n`,
        );
      } else {
        writeOut(
          [
            `[OK] Cartridge initialized: ${result.manifest.project.id} (${result.manifest.project.language})`,
            `     Manifest : ${result.manifestPath}`,
            `     Created  : ${result.createdContextFiles.length > 0 ? result.createdContextFiles.join(", ") : "none (existing preserved)"}`,
            "",
          ].join("\n"),
        );
      }
      return 0;
    }

    // -------------------------------------------------------------------------
    // 2. `foundry doctor`
    // -------------------------------------------------------------------------
    if (subcommand === "doctor") {
      const checks: Array<{ name: string; status: "OK" | "WARN" | "HALT"; detail: string }> = [];

      const nodeMajor = Number(process.versions.node.split(".")[0] ?? "0");
      checks.push({
        name: "node_runtime",
        status: nodeMajor >= 22 ? "OK" : "HALT",
        detail: `Node.js v${process.versions.node}`,
      });

      try {
        const gitVer = execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
        checks.push({ name: "git_toolchain", status: "OK", detail: gitVer });
      } catch (err) {
        checks.push({ name: "git_toolchain", status: "HALT", detail: String(err) });
      }

      try {
        const policy = new WorktreePathPolicy({
          worktreeRoot,
          allowTempRootForTesting: allowTempWorktreeRoot,
        });
        checks.push({
          name: "worktree_root_policy",
          status: "OK",
          detail: policy.worktreeRoot,
        });
      } catch (err) {
        checks.push({
          name: "worktree_root_policy",
          status: "HALT",
          detail: err instanceof Error ? err.message : String(err),
        });
      }

      const store = new FoundryStateStore({
        dbPath: path.join(dataDir, "foundry.sqlite"),
        clock,
      });
      try {
        const mode = store.getJournalMode();
        const audit = store.verifyAuditChainIntegrity();
        checks.push({
          name: "sqlite_wal_store",
          status: mode === "wal" && audit.valid ? "OK" : "HALT",
          detail: `journal_mode=${mode}, audit_events=${String(audit.eventCount)}, chain_valid=${String(audit.valid)}`,
        });
      } finally {
        store.close();
      }

      const discoveredClis = KNOWN_AGENT_BINARIES.filter((b) =>
        isExecutableOnPath(b.binary, env.PATH),
      ).map((b) => b.driverId);

      checks.push({
        name: "agent_clis_on_path",
        status: discoveredClis.length >= 2 ? "OK" : "WARN",
        detail:
          discoveredClis.length > 0
            ? `discovered=[${discoveredClis.join(", ")}]`
            : "0 headless agent CLIs discovered on PATH",
      });

      const implCfg = AgentDriverIdSchema.safeParse(
        env.FOUNDRY_DRIVER_IMPLEMENTER ?? "claude-code",
      );
      const revCfg = AgentDriverIdSchema.safeParse(env.FOUNDRY_DRIVER_REVIEWER ?? "codex");
      const orthogonal =
        implCfg.success && revCfg.success
          ? areDriversOrthogonal(implCfg.data, revCfg.data)
          : false;
      checks.push({
        name: "orthogonal_role_pairing",
        status: orthogonal ? "OK" : "HALT",
        detail: `implementer=${String(implCfg.data ?? "invalid")} vs reviewer=${String(revCfg.data ?? "invalid")}`,
      });

      const hasHalt = checks.some((c) => c.status === "HALT");
      if (jsonOut) {
        writeOut(`${JSON.stringify({ healthy: !hasHalt, checks })}\n`);
      } else {
        writeOut("Foundry Host Doctor Report\n");
        writeOut("------------------------------------------------------------\n");
        for (const c of checks) {
          writeOut(`[${c.status.padEnd(4, " ")}] ${c.name.padEnd(26, " ")} ${c.detail}\n`);
        }
      }
      return hasHalt ? 1 : 0;
    }

    // -------------------------------------------------------------------------
    // 3. `foundry enqueue`
    // -------------------------------------------------------------------------
    if (subcommand === "enqueue") {
      const manifestFlag = getStringFlag(parsed.flags, "register-manifest");
      const sourceRepoFlag = getStringFlag(parsed.flags, "source-repo");
      const title = getStringFlag(parsed.flags, "title");
      if (!title) {
        throw new FailClosedError("SCHEMA_INVALID", "foundry enqueue requires --title <title>");
      }

      const priorityRaw = getStringFlag(parsed.flags, "priority");
      const priority: TaskPriority =
        priorityRaw !== undefined ? TaskPrioritySchema.parse(Number(priorityRaw)) : 2;
      const taskId = getStringFlag(parsed.flags, "id") ?? `task-${crypto.randomUUID().slice(0, 8)}`;

      const store = new FoundryStateStore({
        dbPath: path.join(dataDir, "foundry.sqlite"),
        clock,
      });
      try {
        let projectId = getStringFlag(parsed.flags, "project");
        if (manifestFlag) {
          const manifest = loadCartridgeManifestFile(path.resolve(cwd, manifestFlag));
          projectId = projectId ?? manifest.project.id;
          let mirrorPath: string | null = null;
          if (sourceRepoFlag) {
            const crucibleMgr = new CrucibleSandboxManager({
              dataDir,
              worktreeRoot,
              allowTempRootForTesting: allowTempWorktreeRoot,
            });
            mirrorPath = crucibleMgr.mirrorPool.ensureBareMirror(
              manifest.project.id,
              path.resolve(cwd, sourceRepoFlag),
            );
          }
          store.upsertProject({ manifest, bareMirrorPath: mirrorPath });
        }

        if (!projectId) {
          throw new FailClosedError(
            "SCHEMA_INVALID",
            "foundry enqueue requires --project <projectId> (or --register-manifest <path>)",
          );
        }

        const task = store.enqueueTask({
          id: taskId,
          projectId,
          title,
          priority,
          sourceIssueRef: getStringFlag(parsed.flags, "issue") ?? null,
          baseSha: getStringFlag(parsed.flags, "base-sha") ?? null,
        });

        if (jsonOut) {
          writeOut(`${JSON.stringify({ status: "enqueued", task })}\n`);
        } else {
          writeOut(
            `[OK] Enqueued ${task.id} (project=${task.project_id}, priority=P${String(task.priority)}, state=${task.state})\n`,
          );
        }
        return 0;
      } finally {
        store.close();
      }
    }

    // -------------------------------------------------------------------------
    // 4. `foundry status`
    // -------------------------------------------------------------------------
    if (subcommand === "status") {
      const store = new FoundryStateStore({
        dbPath: path.join(dataDir, "foundry.sqlite"),
        clock,
      });
      try {
        const singleTaskId = getStringFlag(parsed.flags, "task");
        if (singleTaskId) {
          const task = store.getTask(singleTaskId);
          if (!task) {
            throw new FailClosedError(
              "UNKNOWN_READ_FAILURE",
              `Task "${singleTaskId}" not found`,
            );
          }
          const activeTicket = task.active_ticket_id
            ? store.getDecisionTicket(task.active_ticket_id)
            : null;
          const events = store.listAuditEvents(task.id);
          if (jsonOut) {
            writeOut(`${JSON.stringify({ task, activeTicket, auditEvents: events })}\n`);
          } else {
            writeOut(
              [
                `Task ${task.id} [${task.state}] (P${String(task.priority)})`,
                `Title   : ${task.title}`,
                `Project : ${task.project_id}`,
                `Ticket  : ${activeTicket ? `${activeTicket.id} (${activeTicket.reason})` : "none"}`,
                `Events  : ${String(events.length)} recorded`,
                "",
              ].join("\n"),
            );
          }
          return 0;
        }

        const filterStateRaw = getStringFlag(parsed.flags, "state");
        const statesToQuery = filterStateRaw
          ? [TaskStateSchema.parse(filterStateRaw)]
          : [...TASK_STATES];

        const countsByState: Record<string, number> = {};
        const tasks: Array<{ id: string; projectId: string; priority: number; state: string; activeTicketId: string | null }> = [];

        for (const st of statesToQuery) {
          const list = store.listTasksByState(st);
          countsByState[st] = list.length;
          for (const t of list) {
            tasks.push({
              id: t.id,
              projectId: t.project_id,
              priority: t.priority,
              state: t.state,
              activeTicketId: t.active_ticket_id,
            });
          }
        }

        const auditCheck = store.verifyAuditChainIntegrity();
        if (jsonOut) {
          writeOut(`${JSON.stringify({ countsByState, tasks, auditIntegrity: auditCheck })}\n`);
        } else {
          writeOut(`Foundry Control-Plane Status (total=${String(tasks.length)}, audit_chain=${auditCheck.valid ? "OK" : "BROKEN"})\n`);
          for (const t of tasks) {
            writeOut(
              `  - ${t.id.padEnd(20, " ")} P${String(t.priority)}  ${t.state.padEnd(16, " ")} ${t.projectId}${t.activeTicketId ? ` [ticket:${t.activeTicketId}]` : ""}\n`,
            );
          }
        }
        return 0;
      } finally {
        store.close();
      }
    }

    // -------------------------------------------------------------------------
    // 5. `foundry decide <ticketId> --option <opt> --sha <sha>`
    // -------------------------------------------------------------------------
    if (subcommand === "decide") {
      const ticketId = parsed.positionals[1] ?? getStringFlag(parsed.flags, "ticket");
      const optionId = getStringFlag(parsed.flags, "option");
      const reviewedSha = getStringFlag(parsed.flags, "sha");
      const actorId = getStringFlag(parsed.flags, "actor") ?? "cli-operator@example.com";
      const note = getStringFlag(parsed.flags, "note");

      if (!ticketId || !optionId || !reviewedSha) {
        throw new FailClosedError(
          "SCHEMA_INVALID",
          "Usage: foundry decide <ticketId> --option <optionId> --sha <reviewedHeadSha>",
        );
      }

      const hmacSecret = resolveHmacSecret(getStringFlag(parsed.flags, "hmac-secret"), env);

      if (getBooleanFlag(parsed.flags, "direct-store")) {
        const signer = new DecisionHmacSigner(hmacSecret);
        const store = new FoundryStateStore({
          dbPath: path.join(dataDir, "foundry.sqlite"),
          clock,
        });
        try {
          const ticket = store.getDecisionTicket(ticketId);
          if (!ticket) {
            throw new FailClosedError("TICKET_NOT_OPEN", `Ticket "${ticketId}" not found`);
          }
          signer.verifyTicket(ticket);
          const payloadDigest = crypto
            .createHash("sha256")
            .update(`${ticketId}:${optionId}:${reviewedSha}:${actorId}`, "utf8")
            .digest("hex");

          const outcome = store.resolveDecisionTicket({
            resolutionId: `res-${crypto.randomUUID()}`,
            ticketId,
            selectedOptionId: optionId,
            actorId,
            channel: "local-api",
            deliveryId: `cli-direct-${crypto.randomUUID()}`,
            reviewedHeadSha: reviewedSha,
            guidanceNote: note,
            rawPayloadSha256: payloadDigest,
          });

          if (jsonOut) {
            writeOut(`${JSON.stringify(outcome)}\n`);
          } else {
            writeOut(
              `[OK] Resolved ticket ${ticketId} -> task ${outcome.task.id} transitioned to ${outcome.task.state}\n`,
            );
          }
          return 0;
        } finally {
          store.close();
        }
      }

      const port = env.FOUNDRY_PORT ?? "4310";
      const host = normalizeLoopbackConnectHost(env.FOUNDRY_HOST ?? "127.0.0.1");
      const serverUrl =
        getStringFlag(parsed.flags, "server-url") ?? `http://${host}:${port}`;

      const client = new LocalDecisionCliClient({
        baseUrl: serverUrl,
        hmacSecret,
        clock,
      });
      const resolved = await client.resolveTicket({
        ticketId,
        selectedOptionId: optionId,
        actorId,
        reviewedHeadSha: reviewedSha,
        guidanceNote: note,
      });

      if (jsonOut) {
        writeOut(`${JSON.stringify(resolved)}\n`);
      } else {
        writeOut(
          `[OK] Resolved ticket ${ticketId} via ${serverUrl} -> task ${resolved.task.id} is now ${resolved.task.state}\n`,
        );
      }
      return 0;
    }

    // -------------------------------------------------------------------------
    // 6. `foundry retro`
    // -------------------------------------------------------------------------
    if (subcommand === "retro") {
      const lessonsPath = path.resolve(
        cwd,
        getStringFlag(parsed.flags, "lessons") ?? "LESSONS.md",
      );
      const standardsPath = path.resolve(
        cwd,
        getStringFlag(parsed.flags, "standards") ?? "docs/code-standards.md",
      );
      const incidentsPath = getStringFlag(parsed.flags, "incidents-file");
      const cursorTag =
        getStringFlag(parsed.flags, "cursor") ?? `retro-${clock.nowIso().slice(0, 10)}`;
      const dryRun = getBooleanFlag(parsed.flags, "dry-run");

      let incidents: ForensicSparkIncident[] = [];
      if (incidentsPath) {
        const rawJson = fs.readFileSync(path.resolve(cwd, incidentsPath), "utf8");
        incidents = JSON.parse(rawJson) as ForensicSparkIncident[];
      }

      const auditor = new NightlyRetroAuditor();
      const report = dryRun
        ? auditor.auditAndPromote({
            lessonsMarkdown: fs.readFileSync(lessonsPath, "utf8"),
            standardsMarkdown: fs.readFileSync(standardsPath, "utf8"),
            incidents,
            newCursorTag: cursorTag,
            auditedAtIso: clock.nowIso(),
          })
        : auditor.applyToWorkspaceFiles({
            lessonsFilePath: lessonsPath,
            standardsFilePath: standardsPath,
            incidents,
            newCursorTag: cursorTag,
            auditedAtIso: clock.nowIso(),
          });

      if (jsonOut) {
        writeOut(
          `${JSON.stringify({
            dryRun,
            reviewedThroughCursor: report.reviewedThroughCursor,
            totalSparksTracked: report.totalSparksTracked,
            alloyPromotions: report.alloyPromotions,
          })}\n`,
        );
      } else {
        writeOut(
          `[OK] Nightly Retro complete (sparks=${String(report.totalSparksTracked)}, alloy_promotions=${String(report.alloyPromotions.length)}, dry_run=${String(dryRun)})\n`,
        );
      }
      return 0;
    }

    // -------------------------------------------------------------------------
    // 7. `foundry daemon <recover|run-once|start>`
    // -------------------------------------------------------------------------
    if (subcommand === "daemon") {
      const action = parsed.positionals[1] ?? "run-once";
      const hmacSecret = resolveHmacSecret(getStringFlag(parsed.flags, "hmac-secret"), env);
      const host = getStringFlag(parsed.flags, "host") ?? env.FOUNDRY_HOST ?? "127.0.0.1";
      const port = Number(getStringFlag(parsed.flags, "port") ?? env.FOUNDRY_PORT ?? "4310");
      const shadowMerge = getBooleanFlag(parsed.flags, "shadow-merge");

      const wecomConfig =
        env.WECOM_CORP_ID && env.WECOM_CALLBACK_TOKEN && env.WECOM_CALLBACK_AES_KEY
          ? {
              corpId: env.WECOM_CORP_ID,
              callbackToken: env.WECOM_CALLBACK_TOKEN,
              encodingAesKey: env.WECOM_CALLBACK_AES_KEY,
            }
          : undefined;
      const feishuConfig = env.FEISHU_ENCRYPT_KEY
        ? {
            encryptKey: env.FEISHU_ENCRYPT_KEY,
            verificationToken: env.FEISHU_VERIFICATION_TOKEN || undefined,
          }
        : undefined;

      const runtime = new FoundryDaemonRuntime({
        dataDir,
        worktreeRoot,
        allowTempRootForTesting: allowTempWorktreeRoot,
        hmacSecret,
        githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET || undefined,
        wecomConfig,
        slackSigningSecret: env.SLACK_SIGNING_SECRET || undefined,
        feishuConfig,
        host,
        port,
        lightSlots: parseOptionalPositiveInt(env.FOUNDRY_LIGHT_SLOTS),
        heavySlots: parseOptionalPositiveInt(env.FOUNDRY_HEAVY_VERIFY_SLOTS),
        pollIntervalMs: parseOptionalPositiveInt(env.FOUNDRY_POLL_INTERVAL_MS),
        diskWatermarkPct: parseOptionalPositiveInt(env.FOUNDRY_DISK_GC_WATERMARK_PCT),
        shadowMergeOnly: shadowMerge,
        clock,
      });

      if (action === "recover") {
        try {
          const reclaimed = await runtime.bootRecover();
          if (jsonOut) {
            writeOut(`${JSON.stringify({ reclaimed })}\n`);
          } else {
            writeOut(`[OK] Boot crash recovery reclaimed ${String(reclaimed.length)} expired lease(s)\n`);
          }
          return 0;
        } finally {
          await runtime.stop();
        }
      }

      if (action === "run-once") {
        try {
          const reclaimed = await runtime.bootRecover();
          const tick = await runtime.runSingleTick();
          if (jsonOut) {
            writeOut(`${JSON.stringify({ reclaimed, ...tick })}\n`);
          } else {
            writeOut(
              `[OK] Daemon tick complete (status=${tick.pipelineReport.status}, soak_checked=${String(tick.soakEvaluatedCount)})\n`,
            );
          }
          return 0;
        } finally {
          await runtime.stop();
        }
      }

      if (action === "start") {
        const started = await runtime.start();
        writeOut(
          `[OK] Foundry daemon listening at ${started.webhookBaseUrl} (reclaimed=${String(started.reclaimedLeases.length)})\n`,
        );

        await new Promise<void>((resolve) => {
          const shutdown = (): void => {
            process.removeListener("SIGINT", shutdown);
            process.removeListener("SIGTERM", shutdown);
            resolve();
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });

        await runtime.stop();
        writeOut("[OK] Foundry daemon stopped cleanly\n");
        return 0;
      }

      await runtime.stop();
      throw new FailClosedError(
        "SCHEMA_INVALID",
        `Unknown daemon action "${action}" (expected recover | run-once | start)`,
      );
    }

    throw new FailClosedError("SCHEMA_INVALID", `Unknown foundry subcommand "${subcommand}"`);
  } catch (err) {
    const code = err instanceof FailClosedError ? err.code : "SUBSYSTEM_INVARIANT_VIOLATION";
    const msg = err instanceof Error ? err.message : String(err);
    writeErr(`[HALT] ${code}: ${msg}\n`);
    return 1;
  }
}
