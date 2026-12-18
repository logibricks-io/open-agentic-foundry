import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { UiPreviewConfigSchema } from "@foundry/contracts";
import type { z } from "zod";
import { IsolatedPreviewServerRunner } from "./preview-sandbox.js";
import {
  type DomOutline,
  evaluateSceneAndClaimMismatch,
  extractDomOutlineFromHtml,
  type VisualScenePlan,
  VisualScenePlanSchema,
} from "./scene-planner.js";

type UiPreviewConfig = z.infer<typeof UiPreviewConfigSchema>;

const ON_SCREEN_SECRET_PATTERNS = [
  {
    rule: "ON_SCREEN_OPENAI_OR_SK_KEY",
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    rule: "ON_SCREEN_GITHUB_PAT",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/,
  },
  {
    rule: "ON_SCREEN_AWS_KEY",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    rule: "ON_SCREEN_GOOGLE_KEY",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    rule: "ON_SCREEN_PEM_KEY",
    regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  {
    rule: "ON_SCREEN_JWT",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/,
  },
  {
    rule: "ON_SCREEN_BEARER_HEADER",
    regex: /\bAuthorization:\s*Bearer\s+[A-Za-z0-9._-]{16,}/i,
  },
] as const;

export interface CapturedVisualFrame {
  stepId: string;
  url: string;
  domHtml: string;
  domOutline: DomOutline;
  frameTextOverlay?: string;
}

export interface VisualBrowserExecutionOutput {
  frames: CapturedVisualFrame[];
  videoFilePath: string;
}

export interface VisualBrowserRunner {
  executePlan(input: {
    baseUrl: string;
    plan: VisualScenePlan;
    outputDir: string;
  }): Promise<VisualBrowserExecutionOutput>;
}

/**
 * Deterministic loopback HTTP + synthetic 2x Retina MP4 container writer for headless CI / Proving Ground,
 * exercising real preview HTTP routes, live DOM inspection, and on-disk artifact creation/wipe verification.
 */
export class LoopbackHttpVisualRunner implements VisualBrowserRunner {
  public async executePlan(input: {
    baseUrl: string;
    plan: VisualScenePlan;
    outputDir: string;
  }): Promise<VisualBrowserExecutionOutput> {
    fs.mkdirSync(input.outputDir, { recursive: true });
    const frames: CapturedVisualFrame[] = [];
    let currentPath = "/";

    for (const step of input.plan.steps) {
      if (step.action === "navigate" && step.routeOrSelector.startsWith("/")) {
        currentPath = step.routeOrSelector;
      }

      const targetUrl = `${input.baseUrl}${currentPath}`;
      const resp = await fetch(targetUrl);
      const html = await resp.text();
      const outline = extractDomOutlineFromHtml(html);

      const frameRecordPath = path.join(input.outputDir, `frame-${step.stepId}.json`);
      fs.writeFileSync(
        frameRecordPath,
        JSON.stringify({
          stepId: step.stepId,
          viewport: input.plan.viewport,
          url: targetUrl,
          title: outline.title,
        }),
        "utf8",
      );

      frames.push({
        stepId: step.stepId,
        url: targetUrl,
        domHtml: html,
        domOutline: outline,
      });
    }

    const videoFilePath = path.join(input.outputDir, `preview-${input.plan.taskId}-2x.mp4`);
    // Write deterministic ISO-BMFF `ftypisom` synthetic MP4 container header + scene manifest hash.
    const ftypHeader = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
      0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
    ]);
    const metadataDigest = crypto
      .createHash("sha256")
      .update(JSON.stringify({ taskId: input.plan.taskId, frameCount: frames.length }))
      .digest();
    fs.writeFileSync(videoFilePath, Buffer.concat([ftypHeader, metadataDigest]));

    return {
      frames,
      videoFilePath,
    };
  }
}

export function scanCapturedFramesForSecrets(
  frames: readonly CapturedVisualFrame[],
  knownSecretSubstrings: readonly string[] = [],
): string[] {
  const detections: string[] = [];
  const filteredKnown = knownSecretSubstrings
    .map((s) => s.trim())
    .filter((s) => s.length >= 8);

  for (const frame of frames) {
    const surfaces = [
      frame.domHtml,
      frame.domOutline.visibleTextCorpus,
      ...frame.domOutline.inputValues,
      frame.frameTextOverlay ?? "",
    ];

    for (const text of surfaces) {
      for (const pat of ON_SCREEN_SECRET_PATTERNS) {
        if (pat.regex.test(text)) {
          detections.push(`Step "${frame.stepId}": matched ${pat.rule}`);
        }
      }
      for (const secretLiteral of filteredKnown) {
        if (text.includes(secretLiteral)) {
          detections.push(`Step "${frame.stepId}": matched known runtime secret substring`);
        }
      }
    }
  }

  return [...new Set(detections)];
}

/**
 * Overwrites every file in `outputDir` with zeroes before unlinking the directory tree
 * so leaked DOM/frame pixels never linger in preview artifact folders.
 */
export function wipeVisualOutputDirectory(outputDir: string): void {
  if (!fs.existsSync(outputDir)) {
    return;
  }
  for (const entry of fs.readdirSync(outputDir, { withFileTypes: true })) {
    const full = path.join(outputDir, entry.name);
    if (entry.isDirectory()) {
      wipeVisualOutputDirectory(full);
    } else if (entry.isFile()) {
      const size = fs.statSync(full).size;
      if (size > 0) {
        fs.writeFileSync(full, Buffer.alloc(Math.min(size, 65_536), 0));
      }
      fs.unlinkSync(full);
    } else {
      fs.unlinkSync(full);
    }
  }
  fs.rmSync(outputDir, { recursive: true, force: true });
}

export interface RunVisualQaPipelineInput {
  worktreePath: string;
  previewConfig: UiPreviewConfig;
  sandboxEnv: Readonly<Record<string, string>>;
  plan: VisualScenePlan;
  outputDir: string;
  knownSecretSubstrings?: readonly string[];
  startupTimeoutMs?: number;
}

export interface VisualQaReport {
  passed: boolean;
  mismatch: boolean;
  mismatchReasons: string[];
  secretLeakDetected: boolean;
  secretDetections: string[];
  outputDestroyed: boolean;
  videoFilePath: string | null;
  frameCount: number;
}

export class VisualQaPipeline {
  private readonly previewServerRunner: IsolatedPreviewServerRunner;
  private readonly browserRunner: VisualBrowserRunner;

  public constructor(options?: {
    previewServerRunner?: IsolatedPreviewServerRunner;
    browserRunner?: VisualBrowserRunner;
  }) {
    this.previewServerRunner = options?.previewServerRunner ?? new IsolatedPreviewServerRunner();
    this.browserRunner = options?.browserRunner ?? new LoopbackHttpVisualRunner();
  }

  public async run(input: RunVisualQaPipelineInput): Promise<VisualQaReport> {
    const validatedPlan = VisualScenePlanSchema.parse(input.plan);
    const session = await this.previewServerRunner.start({
      worktreePath: input.worktreePath,
      previewConfig: input.previewConfig,
      sandboxEnv: input.sandboxEnv,
      startupTimeoutMs: input.startupTimeoutMs,
    });

    try {
      const captured = await this.browserRunner.executePlan({
        baseUrl: session.baseUrl,
        plan: validatedPlan,
        outputDir: input.outputDir,
      });

      // Stage 3 Security Invariant: Scan every frame & DOM input for secrets BEFORE trusting output!
      const secretDetections = scanCapturedFramesForSecrets(
        captured.frames,
        input.knownSecretSubstrings,
      );

      if (secretDetections.length > 0) {
        wipeVisualOutputDirectory(input.outputDir);
        return {
          passed: false,
          mismatch: false,
          mismatchReasons: [],
          secretLeakDetected: true,
          secretDetections,
          outputDestroyed: !fs.existsSync(input.outputDir),
          videoFilePath: null,
          frameCount: captured.frames.length,
        };
      }

      const mismatchEval = evaluateSceneAndClaimMismatch({
        plan: validatedPlan,
        capturedOutlines: captured.frames.map((f) => f.domOutline),
      });

      return {
        passed: !mismatchEval.mismatch,
        mismatch: mismatchEval.mismatch,
        mismatchReasons: mismatchEval.mismatchReasons,
        secretLeakDetected: false,
        secretDetections: [],
        outputDestroyed: false,
        videoFilePath: captured.videoFilePath,
        frameCount: captured.frames.length,
      };
    } finally {
      await session.stop();
    }
  }
}
