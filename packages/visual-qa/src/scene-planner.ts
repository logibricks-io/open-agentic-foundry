import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export const VisualSceneActionSchema = z
  .object({
    stepId: z.string().min(1).max(64),
    action: z.enum(["navigate", "hover", "click", "fill", "assert_visible", "pause"]),
    routeOrSelector: z.string().min(1).max(512),
    inputValue: z.string().max(512).optional(),
    expectedText: z.string().max(512).optional(),
    durationMs: z.number().int().min(50).max(10_000).default(600),
  })
  .strict();

export type VisualSceneAction = z.infer<typeof VisualSceneActionSchema>;

export const VisualScenePlanSchema = z
  .object({
    taskId: z.string().min(1),
    viewport: z
      .object({
        width: z.number().int().min(320).max(3840).default(1440),
        height: z.number().int().min(320).max(2160).default(900),
        deviceScaleFactor: z.number().min(2).max(3).default(2),
      })
      .strict(),
    maxDurationSec: z.number().int().min(1).max(120).default(25),
    claimedBehaviors: z.array(z.string().min(1)).default([]),
    steps: z.array(VisualSceneActionSchema).min(1),
  })
  .strict();

export type VisualScenePlan = z.infer<typeof VisualScenePlanSchema>;

export interface DomOutlineElement {
  tag: string;
  id?: string;
  testId?: string;
  role?: string;
  text: string;
}

export interface DomOutline {
  title: string;
  elements: DomOutlineElement[];
  visibleTextCorpus: string;
  inputValues: string[];
}

const IMPORT_SPECIFIER_REGEX =
  /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["'](\.[^"']+)["']/g;

const SOURCE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".mjs"];

function collectSourceFiles(rootDir: string, currentDir = rootDir, acc: string[] = []): string[] {
  if (!fs.existsSync(currentDir)) return acc;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".git" ||
      entry.name === "dist" ||
      entry.name === "build"
    ) {
      continue;
    }
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(rootDir, full, acc);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      acc.push(path.relative(rootDir, full).split(path.sep).join("/"));
    }
  }
  return acc;
}

function resolveRelativeModule(
  rootDir: string,
  importerRel: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | null {
  const importerDir = path.posix.dirname(importerRel);
  const rawJoined = path.posix.normalize(path.posix.join(importerDir, specifier));
  const strippedJs = rawJoined.replace(/\.(?:js|jsx|mjs)$/, "");

  const candidates = [
    rawJoined,
    ...SOURCE_EXTENSIONS.map((ext) => `${strippedJs}${ext}`),
    ...SOURCE_EXTENSIONS.map((ext) => `${rawJoined}/index${ext}`),
  ];

  for (const c of candidates) {
    if (knownFiles.has(c)) {
      return c;
    }
    if (fs.existsSync(path.join(rootDir, c)) && fs.statSync(path.join(rootDir, c)).isFile()) {
      return c;
    }
  }
  return null;
}

/**
 * Computes the 2-hop static import + reverse-importer AST context around `changedUiFiles`
 * so parent pages/routes affected by leaf UI edits are automatically included in scene planning.
 */
export function resolveTwoHopImportContext(
  worktreePath: string,
  changedUiFiles: readonly string[],
): {
  hop0: string[];
  hop1: string[];
  hop2: string[];
  allContextFiles: string[];
} {
  const allFiles = collectSourceFiles(worktreePath);
  const fileSet = new Set(allFiles);
  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();

  for (const f of allFiles) {
    outgoing.set(f, new Set());
    incoming.set(f, new Set());
  }

  for (const fileRel of allFiles) {
    const content = fs.readFileSync(path.join(worktreePath, fileRel), "utf8");
    IMPORT_SPECIFIER_REGEX.lastIndex = 0;
    let m = IMPORT_SPECIFIER_REGEX.exec(content);
    while (m !== null) {
      const spec = m[1] ?? "";
      const target = resolveRelativeModule(worktreePath, fileRel, spec, fileSet);
      if (target) {
        outgoing.get(fileRel)?.add(target);
        incoming.get(target)?.add(fileRel);
      }
      m = IMPORT_SPECIFIER_REGEX.exec(content);
    }
  }

  const hop0 = changedUiFiles
    .map((f) => f.replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter((f) => fileSet.has(f));

  const visited = new Set<string>(hop0);
  const neighborsOf = (nodes: readonly string[]): string[] => {
    const next = new Set<string>();
    for (const n of nodes) {
      for (const target of outgoing.get(n) ?? []) {
        if (!visited.has(target)) {
          visited.add(target);
          next.add(target);
        }
      }
      for (const caller of incoming.get(n) ?? []) {
        if (!visited.has(caller)) {
          visited.add(caller);
          next.add(caller);
        }
      }
    }
    return [...next].sort();
  };

  const hop1 = neighborsOf(hop0);
  const hop2 = neighborsOf(hop1);

  return {
    hop0: [...hop0].sort(),
    hop1,
    hop2,
    allContextFiles: [...visited].sort(),
  };
}

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i");
  return re.exec(attrs)?.[1];
}

/**
 * Extracts a deterministic semantic DOM outline and input value inventory from live HTML.
 */
export function extractDomOutlineFromHtml(html: string): DomOutline {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch?.[1] ? stripHtmlTags(titleMatch[1]) : "";

  const elements: DomOutlineElement[] = [];
  const seenKeyedElements = new Set<string>();
  const tagRegex =
    /<(h[1-6]|button|a|label|nav|main|section|form|span|p|div)([^>]*)>([\s\S]*?)<\/\1>/gi;
  let m = tagRegex.exec(html);
  while (m !== null) {
    const tag = (m[1] ?? "").toLowerCase();
    const attrs = m[2] ?? "";
    const inner = stripHtmlTags(m[3] ?? "");
    const id = extractAttr(attrs, "id");
    const testId = extractAttr(attrs, "data-testid");
    const role = extractAttr(attrs, "role");
    if (id) seenKeyedElements.add(`id:${id}`);
    if (testId) seenKeyedElements.add(`testid:${testId}`);
    elements.push({
      tag,
      ...(id ? { id } : {}),
      ...(testId ? { testId } : {}),
      ...(role ? { role } : {}),
      text: inner.slice(0, 200),
    });
    m = tagRegex.exec(html);
  }

  // Index any remaining HTML or custom element tags carrying `id`, `data-testid`, or `role`.
  const anyAttrTagRegex = /<([a-z][a-z0-9-]*)\b([^>]*)\/?>/gi;
  let am = anyAttrTagRegex.exec(html);
  while (am !== null) {
    const tag = (am[1] ?? "").toLowerCase();
    if (tag !== "input") {
      const attrs = am[2] ?? "";
      const id = extractAttr(attrs, "id");
      const testId = extractAttr(attrs, "data-testid");
      const role = extractAttr(attrs, "role");
      const hasNewKey =
        (id && !seenKeyedElements.has(`id:${id}`)) ||
        (testId && !seenKeyedElements.has(`testid:${testId}`));
      if (hasNewKey) {
        if (id) seenKeyedElements.add(`id:${id}`);
        if (testId) seenKeyedElements.add(`testid:${testId}`);
        elements.push({
          tag,
          ...(id ? { id } : {}),
          ...(testId ? { testId } : {}),
          ...(role ? { role } : {}),
          text: "",
        });
      }
    }
    am = anyAttrTagRegex.exec(html);
  }

  const inputValues: string[] = [];
  const inputRegex = /<input\b([^>]*)\/?>/gi;
  let im = inputRegex.exec(html);
  while (im !== null) {
    const attrs = im[1] ?? "";
    const val = extractAttr(attrs, "value");
    if (val !== undefined && val.length > 0) {
      inputValues.push(val);
    }
    const id = extractAttr(attrs, "id");
    const testId = extractAttr(attrs, "data-testid");
    const placeholder = extractAttr(attrs, "placeholder") ?? "";
    elements.push({
      tag: "input",
      ...(id ? { id } : {}),
      ...(testId ? { testId } : {}),
      text: placeholder,
    });
    im = inputRegex.exec(html);
  }

  return {
    title,
    elements,
    visibleTextCorpus: stripHtmlTags(html),
    inputValues,
  };
}

export interface ClaimMismatchEvaluation {
  mismatch: boolean;
  mismatchReasons: string[];
}

/**
 * Verifies declared UI assertions & PR claims against the rendered DOM outline.
 * Any missing expected text or selector flags `mismatch: true` deterministically (Trap 7).
 */
export function evaluateSceneAndClaimMismatch(input: {
  plan: VisualScenePlan;
  capturedOutlines: readonly DomOutline[];
}): ClaimMismatchEvaluation {
  const reasons: string[] = [];
  const combinedText = input.capturedOutlines
    .map((o) => `${o.title} ${o.visibleTextCorpus}`)
    .join(" ")
    .toLowerCase();

  const knownIds = new Set<string>();
  const knownTestIds = new Set<string>();
  for (const o of input.capturedOutlines) {
    for (const el of o.elements) {
      if (el.id) knownIds.add(`#${el.id}`);
      if (el.testId) knownTestIds.add(`[data-testid="${el.testId}"]`);
    }
  }

  for (const step of input.plan.steps) {
    if (step.action === "assert_visible") {
      if (
        step.routeOrSelector.startsWith("#") &&
        !knownIds.has(step.routeOrSelector)
      ) {
        reasons.push(
          `Step "${step.stepId}": selector "${step.routeOrSelector}" not present in rendered DOM`,
        );
      } else if (
        step.routeOrSelector.startsWith("[data-testid=") &&
        !knownTestIds.has(step.routeOrSelector)
      ) {
        reasons.push(
          `Step "${step.stepId}": testId selector ${step.routeOrSelector} not present in rendered DOM`,
        );
      }

      if (step.expectedText && !combinedText.includes(step.expectedText.toLowerCase())) {
        reasons.push(
          `Step "${step.stepId}": expected visible copy "${step.expectedText}" missing from rendered DOM`,
        );
      }
    }
  }

  for (const claim of input.plan.claimedBehaviors) {
    if (!combinedText.includes(claim.toLowerCase())) {
      reasons.push(
        `PR/Task UI claim mismatch: claimed "${claim}" was not observed in live rendered UI`,
      );
    }
  }

  return {
    mismatch: reasons.length > 0,
    mismatchReasons: reasons,
  };
}
