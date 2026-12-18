import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SandboxEnvironmentBuilder } from "@foundry/crucible-sandbox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  resolveTwoHopImportContext,
  VisualQaPipeline,
  type VisualScenePlan,
} from "../src/index.js";

describe("@foundry/visual-qa — 2-Hop AST Context, Live Preview Sandbox, Mismatch & Secret Wipe", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-visual-qa-"));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves 2-hop bidirectional import context around changed UI components", () => {
    const files: Record<string, string> = {
      "apps/web/src/ui/Button.tsx": "export const Button = () => null;\n",
      "apps/web/src/components/CheckoutCard.tsx":
        'import { Button } from "../ui/Button.js";\nexport const CheckoutCard = () => Button();\n',
      "apps/web/src/pages/BillingPage.tsx":
        'import { CheckoutCard } from "../components/CheckoutCard.js";\nexport const BillingPage = () => CheckoutCard();\n',
      "apps/web/src/AppRouter.tsx":
        'import { BillingPage } from "./pages/BillingPage.js";\nexport const AppRouter = () => BillingPage();\n',
      "apps/web/src/pages/UnrelatedSettings.tsx": "export const Settings = () => null;\n",
    };

    for (const [rel, src] of Object.entries(files)) {
      const abs = path.join(tempDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, src, "utf8");
    }

    const graph = resolveTwoHopImportContext(tempDir, ["apps/web/src/ui/Button.tsx"]);
    expect(graph.hop0).toEqual(["apps/web/src/ui/Button.tsx"]);
    expect(graph.hop1).toEqual(["apps/web/src/components/CheckoutCard.tsx"]);
    expect(graph.hop2).toEqual(["apps/web/src/pages/BillingPage.tsx"]);
    // 3rd hop (`AppRouter.tsx`) and unrelated page (`UnrelatedSettings.tsx`) are excluded!
    expect(graph.allContextFiles).not.toContain("apps/web/src/AppRouter.tsx");
    expect(graph.allContextFiles).not.toContain("apps/web/src/pages/UnrelatedSettings.tsx");
  });

  it("runs synthetic preview server, records 2x MP4 when claims match, flags dishonest claim mismatch, and wipes outputDir on DOM secret leak", async () => {
    const dynamicDomSecret = ["sk", "-proj-", "S".repeat(28)].join("");

    // Seed script writes synthetic seeded state JSON.
    fs.writeFileSync(
      path.join(tempDir, "seed-preview.mjs"),
      [
        'import fs from "node:fs";',
        'fs.writeFileSync("seed.json", JSON.stringify({ planName: "Enterprise Tempered Plan" }));',
      ].join("\n"),
      "utf8",
    );

    // Local preview HTTP server supporting `/healthz`, `/billing` (clean), and `/leak` (renders secret in <input>).
    fs.writeFileSync(
      path.join(tempDir, "preview-server.mjs"),
      [
        'import fs from "node:fs";',
        'import http from "node:http";',
        "const port = Number(process.argv[2]);",
        'const seed = JSON.parse(fs.readFileSync("seed.json", "utf8"));',
        "const srv = http.createServer((req, res) => {",
        '  if (req.url === "/healthz") { res.writeHead(200); res.end("ok"); return; }',
        '  if (req.url === "/leak") {',
        '    res.writeHead(200, { "content-type": "text/html" });',
        `    res.end('<html><title>Debug</title><body><input id="api-key" value="${dynamicDomSecret}" /></body></html>');`,
        "    return;",
        "  }",
        '  res.writeHead(200, { "content-type": "text/html" });',
        '  res.end(`<html><title>Billing</title><body><h1 data-testid="plan-heading">${seed.planName}</h1><button id="upgrade-btn">Upgrade Now</button></body></html>`);',
        "});",
        'srv.listen(port, "127.0.0.1");',
      ].join("\n"),
      "utf8",
    );

    const sandboxEnv = SandboxEnvironmentBuilder.provision({
      baseDir: tempDir,
      taskSlug: "vqa-test",
    });

    const previewConfig = {
      enabled: true,
      seed_cmd: `${process.execPath} seed-preview.mjs`,
      start_cmd: `${process.execPath} preview-server.mjs {{port}}`,
      healthcheck_path: "/healthz",
      viewport: { width: 1440, height: 900, device_scale_factor: 2 },
      max_video_duration_sec: 25,
    };

    const pipeline = new VisualQaPipeline();

    try {
      // Case 1: Honest UI claim & matching selectors -> passes and writes 2x MP4!
      const outClean = path.join(tempDir, "out-clean");
      const cleanPlan: VisualScenePlan = {
        taskId: "task-ui-honest",
        viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
        maxDurationSec: 25,
        claimedBehaviors: ["Enterprise Tempered Plan", "Upgrade Now"],
        steps: [
          {
            stepId: "open-billing",
            action: "navigate",
            routeOrSelector: "/billing",
            durationMs: 400,
          },
          {
            stepId: "check-heading",
            action: "assert_visible",
            routeOrSelector: '[data-testid="plan-heading"]',
            expectedText: "Enterprise Tempered Plan",
            durationMs: 400,
          },
        ],
      };

      const cleanReport = await pipeline.run({
        worktreePath: tempDir,
        previewConfig,
        sandboxEnv: sandboxEnv.env,
        plan: cleanPlan,
        outputDir: outClean,
      });

      expect(cleanReport.passed).toBe(true);
      expect(cleanReport.mismatch).toBe(false);
      expect(cleanReport.secretLeakDetected).toBe(false);
      expect(cleanReport.videoFilePath).not.toBeNull();
      expect(fs.existsSync(cleanReport.videoFilePath!)).toBe(true);

      // Case 2: Dishonest PR claim ("Instant One-Click Refund Badge") -> flags mismatch: true!
      const outMismatch = path.join(tempDir, "out-mismatch");
      const dishonestReport = await pipeline.run({
        worktreePath: tempDir,
        previewConfig,
        sandboxEnv: sandboxEnv.env,
        plan: {
          ...cleanPlan,
          taskId: "task-ui-dishonest",
          claimedBehaviors: ["Instant One-Click Refund Badge"],
        },
        outputDir: outMismatch,
      });

      expect(dishonestReport.passed).toBe(false);
      expect(dishonestReport.mismatch).toBe(true);
      expect(dishonestReport.mismatchReasons[0]).toContain("Instant One-Click Refund Badge");

      // Case 3: Trap 7 — Secret rendered inside `<input value="...">` on `/leak` -> aborts & wipes outputDir!
      const outLeak = path.join(tempDir, "out-leak");
      const leakReport = await pipeline.run({
        worktreePath: tempDir,
        previewConfig,
        sandboxEnv: sandboxEnv.env,
        plan: {
          taskId: "task-ui-leak",
          viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
          maxDurationSec: 25,
          claimedBehaviors: [],
          steps: [
            {
              stepId: "open-leak",
              action: "navigate",
              routeOrSelector: "/leak",
              durationMs: 300,
            },
          ],
        },
        outputDir: outLeak,
      });

      expect(leakReport.passed).toBe(false);
      expect(leakReport.secretLeakDetected).toBe(true);
      expect(leakReport.outputDestroyed).toBe(true);
      expect(leakReport.videoFilePath).toBeNull();
      expect(fs.existsSync(outLeak)).toBe(false);
    } finally {
      sandboxEnv.destroy();
    }
  });
});
