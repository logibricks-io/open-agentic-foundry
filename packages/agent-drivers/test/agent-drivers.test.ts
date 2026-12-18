import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  computeErrorSignatureHash,
  createAntigravityDriver,
  createClaudeCodeDriver,
  createCodexDriver,
  createGrokDriver,
  createKimiDriver,
  HeterogeneousRoleDispatcher,
  OpenAICompatDriver,
  ScriptedFakeAgentDriver,
  ThreeDimensionalWatchdog,
} from "../src/index.js";

describe("@foundry/agent-drivers — Heterogeneous CLI Drivers, 3D Watchdog & Quota Failover", () => {
  let tempDir = "";
  let server: http.Server | null = null;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-agent-drivers-"));
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("streams NDJSON from stand-in headless CLIs and reaps silent hung processes via Stream Heartbeat Watchdog", async () => {
    const fakeClaudeBin = path.join(tempDir, "fake-claude.sh");
    fs.writeFileSync(
      fakeClaudeBin,
      [
        "#!/bin/sh",
        'printf \'{"type":"tool_use","name":"read_file"}\\n\'',
        'printf \'{"type":"result","result":"Implemented billing fix cleanly."}\\n\'',
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const claudeDriver = createClaudeCodeDriver(fakeClaudeBin);
    const events: string[] = [];
    const okRes = await claudeDriver.executeTurn({
      taskId: "t-1",
      role: "implementer",
      turnNumber: 1,
      prompt: "Fix billing bug",
      worktreePath: tempDir,
      onStreamEvent: (ev) => events.push(ev.kind),
    });

    expect(okRes.ok).toBe(true);
    expect(okRes.outputText).toBe("Implemented billing fix cleanly.");
    expect(events).toEqual(["tool_use", "text"]);

    // Silent hung CLI binary must trip STREAM_HEARTBEAT_STALL and be reaped via -PGID.
    const hungCodexBin = path.join(tempDir, "hung-codex.sh");
    fs.writeFileSync(
      hungCodexBin,
      "#!/bin/sh\nsleep 30\n",
      { mode: 0o755 },
    );
    const codexDriver = createCodexDriver(hungCodexBin);
    const stalledRes = await codexDriver.executeTurn({
      taskId: "t-stall",
      role: "reviewer",
      turnNumber: 1,
      prompt: "Review diff",
      worktreePath: tempDir,
      maxHeartbeatSilenceMs: 120,
    });

    expect(stalledRes.ok).toBe(false);
    expect(stalledRes.failureCategory).toBe("STREAM_HEARTBEAT_STALL");

    // Missing binary classifies as BINARY_UNAVAILABLE.
    const missingAgy = createAntigravityDriver(path.join(tempDir, "nonexistent-agy"));
    const missingRes = await missingAgy.executeTurn({
      taskId: "t-missing",
      role: "visual_qa",
      turnNumber: 1,
      prompt: "Plan UI scenes",
      worktreePath: tempDir,
    });
    expect(missingRes.failureCategory).toBe("BINARY_UNAVAILABLE");
  });

  it("supports OpenAICompatDriver for fast triage and classifies HTTP 429 quota responses", async () => {
    let mode: "ok" | "429" = "ok";
    server = http.createServer((_req, res) => {
      if (mode === "429") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Quota hit" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"priority":1,"category":"bugfix"}' } }],
        }),
      );
    });

    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    const driver = new OpenAICompatDriver({
      baseUrl: `http://127.0.0.1:${String(addr.port)}/v1`,
      apiKey: "synthetic-local-key",
      model: "kimi-k2-fast",
      modelFamily: "moonshot",
    });

    const first = await driver.executeTurn({
      taskId: "t-triage",
      role: "fast_triage",
      turnNumber: 1,
      prompt: "Triage issue #12",
      worktreePath: tempDir,
    });
    expect(first.ok).toBe(true);
    expect(first.outputText).toContain('"priority":1');

    mode = "429";
    const second = await driver.executeTurn({
      taskId: "t-triage",
      role: "fast_triage",
      turnNumber: 2,
      prompt: "Triage issue #13",
      worktreePath: tempDir,
    });
    expect(second.ok).toBe(false);
    expect(second.failureCategory).toBe("QUOTA_OR_RATE_LIMIT");
  });

  it("enforces orthogonal reviewer pairing and fails over transparently on quota exhaustion", async () => {
    const claudeQuotaHit = new ScriptedFakeAgentDriver({
      driverId: "claude-code",
      modelFamily: "anthropic",
      handler: () => ({
        ok: false,
        failureCategory: "QUOTA_OR_RATE_LIMIT",
        errorOutput: "429 credit balance is too low",
      }),
    });
    const cursorBackup = new ScriptedFakeAgentDriver({
      driverId: "cursor",
      modelFamily: "ide-hybrid",
      handler: () => ({
        ok: true,
        outputText: "Completed via Cursor failover",
      }),
    });
    const copilotSameAsCodex = new ScriptedFakeAgentDriver({
      driverId: "copilot",
      modelFamily: "openai",
      handler: () => ({
        ok: true,
        outputText: "Should never run against codex implementer!",
      }),
    });
    const antigravityOrthogonal = new ScriptedFakeAgentDriver({
      driverId: "antigravity",
      modelFamily: "google",
      handler: () => ({
        ok: true,
        outputText: "Approved by orthogonal Antigravity reviewer",
      }),
    });

    const dispatcher = new HeterogeneousRoleDispatcher([
      claudeQuotaHit,
      cursorBackup,
      copilotSameAsCodex,
      antigravityOrthogonal,
    ]);

    // 1. Implementer primary hits quota -> fails over cleanly to Cursor.
    const implOut = await dispatcher.dispatchSingleTurn(
      {
        taskId: "t-failover",
        role: "implementer",
        turnNumber: 1,
        prompt: "Implement feature",
        worktreePath: tempDir,
      },
      { primary: "claude-code", fallback: "cursor" },
    );
    expect(implOut.ok).toBe(true);
    expect(implOut.failoverOccurred).toBe(true);
    expect(implOut.usedDriverId).toBe("cursor");

    // 2. Reviewer chain [copilot (openai), antigravity (google)] against codex (openai) implementer
    // skips copilot mechanically and dispatches antigravity!
    const revOut = await dispatcher.dispatchSingleTurn(
      {
        taskId: "t-ortho",
        role: "reviewer",
        turnNumber: 1,
        prompt: "Adversarial review",
        worktreePath: tempDir,
      },
      {
        primary: "copilot",
        fallback: "antigravity",
        requireOrthogonalTo: "codex",
      },
    );
    expect(revOut.ok).toBe(true);
    expect(revOut.usedDriverId).toBe("antigravity");
    expect(revOut.attempts.map((a) => a.driverId)).toEqual(["antigravity"]);
  });

  it("trips 3D Watchdog on 3 identical normalized compiler errors with zero workspace delta, resets for fallback, and escalates deadlock", async () => {
    // Error signatures normalize timestamps, durations, and temp paths identically.
    const h1 = computeErrorSignatureHash(
      "2026-06-15T12:00:01.100Z error TS2345 in /tmp/run-1/calc.ts (took 142ms) pid=991",
    );
    const h2 = computeErrorSignatureHash(
      "2026-06-15T12:04:59.999Z error TS2345 in /tmp/run-2/calc.ts (took 889ms) pid=4402",
    );
    expect(h1).toBe(h2);

    // Primary spins 3 turns without modifying worktree -> fallback also spins 3 turns -> escalates SPIN_LOOP_DEADLOCK!
    const primarySpinner = new ScriptedFakeAgentDriver({
      driverId: "claude-code",
      modelFamily: "anthropic",
      handler: (_req, idx) => ({
        ok: false,
        errorOutput: `2026-06-15T12:00:0${String(idx)}Z TS2322: Type string is not assignable to number (${String(idx * 10 + 5)}ms)`,
      }),
    });
    const fallbackSpinner = new ScriptedFakeAgentDriver({
      driverId: "cursor",
      modelFamily: "ide-hybrid",
      handler: () => ({
        ok: false,
        errorOutput: "TS2322: Type string is not assignable to number (50ms)",
      }),
    });

    const dispatcher = new HeterogeneousRoleDispatcher([primarySpinner, fallbackSpinner]);
    const deadlocked = await dispatcher.runSupervisedRepairLoop({
      baseRequest: {
        taskId: "t-spin",
        role: "implementer",
        worktreePath: tempDir,
      },
      chain: { primary: "claude-code", fallback: "cursor" },
      maxTurns: 10,
      watchdog: new ThreeDimensionalWatchdog({ maxIdenticalErrorTurns: 3 }),
      buildPrompt: (turn, _lastErr, isReset) =>
        isReset ? `Fresh fallback reset at turn ${String(turn)}` : `Turn ${String(turn)}`,
    });

    expect(deadlocked.ok).toBe(false);
    expect(deadlocked.failoverOccurred).toBe(true);
    expect(deadlocked.escalateToHumanDecision).toBe(true);
    expect(deadlocked.escalationReason).toBe("SPIN_LOOP_DEADLOCK");
    // Exactly 3 turns on claude-code + 3 turns on cursor = 6 total turns (stopped well before maxTurns=10!).
    expect(deadlocked.attempts).toHaveLength(6);
    expect(deadlocked.attempts.slice(0, 3).every((a) => a.driverId === "claude-code")).toBe(true);
    expect(deadlocked.attempts.slice(3).every((a) => a.driverId === "cursor")).toBe(true);
  });

  it("parses real Codex item.completed, Kimi stream-json (filtering meta lines), and Grok stream-json (filtering thinking deltas)", async () => {
    const fakeCodex = path.join(tempDir, "fake-codex.sh");
    fs.writeFileSync(
      fakeCodex,
      [
        "#!/bin/sh",
        `printf '%s\\n' '${JSON.stringify({ type: "thread.started", thread_id: "t-01" })}'`,
        `printf '%s\\n' '${JSON.stringify({
          type: "item.completed",
          item: {
            id: "item_1",
            type: "agent_message",
            text: '{"approved":true,"summary":"codex-verified"}',
          },
        })}'`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    const codexOut = await createCodexDriver(fakeCodex).executeTurn({
      taskId: "t-codex",
      role: "reviewer",
      turnNumber: 1,
      prompt: "Review commit",
      worktreePath: tempDir,
    });
    expect(codexOut.ok).toBe(true);
    expect(codexOut.outputText).toBe('{"approved":true,"summary":"codex-verified"}');

    const fakeKimi = path.join(tempDir, "fake-kimi.sh");
    fs.writeFileSync(
      fakeKimi,
      [
        "#!/bin/sh",
        `printf '%s\\n' '${JSON.stringify({ role: "meta", type: "system.version", version: "2.10.1" })}'`,
        `printf '%s\\n' '${JSON.stringify({
          role: "assistant",
          content: '{"approved":true,"summary":"kimi-verified"}',
        })}'`,
        `printf '%s\\n' '${JSON.stringify({
          role: "meta",
          type: "session.resume_hint",
          content: "To resume: kimi -r 123",
        })}'`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    const kimiOut = await createKimiDriver(fakeKimi).executeTurn({
      taskId: "t-kimi",
      role: "reviewer",
      turnNumber: 1,
      prompt: "Review commit",
      worktreePath: tempDir,
    });
    expect(kimiOut.ok).toBe(true);
    expect(kimiOut.outputText).toBe('{"approved":true,"summary":"kimi-verified"}');

    const fakeGrok = path.join(tempDir, "fake-grok.sh");
    fs.writeFileSync(
      fakeGrok,
      [
        "#!/bin/sh",
        `printf '%s\\n' '${JSON.stringify({
          type: "thinking",
          subtype: "delta",
          text: "Thinking about diff...",
        })}'`,
        `printf '%s\\n' '${JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: '{"approved":true,"summary":"grok-verified"}' }],
          },
        })}'`,
        `printf '%s\\n' '${JSON.stringify({
          type: "result",
          subtype: "success",
          result: '{"approved":true,"summary":"grok-verified"}',
        })}'`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    const grokOut = await createGrokDriver(fakeGrok).executeTurn({
      taskId: "t-grok",
      role: "reviewer",
      turnNumber: 1,
      prompt: "Review commit",
      worktreePath: tempDir,
    });
    expect(grokOut.ok).toBe(true);
    expect(grokOut.outputText).toBe('{"approved":true,"summary":"grok-verified"}');
  });
});
