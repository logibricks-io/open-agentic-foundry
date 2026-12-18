# Subsystem 6: Visual QA & Privilege-Isolated Scene Recorder (`@foundry/visual-qa`)

## 1. Responsibility & Architectural Boundary

`packages/visual-qa` (`@foundry/visual-qa`) executes Role 5's three-stage privilege-isolated UI verification pipeline whenever Anvil Gate `G1` detects edits matching `manifest.boundaries.ui_globs`. It seeds synthetic preview state, constructs a `2x` Retina scene plan from git diffs + 2-hop AST import graphs + live DOM outlines, flags dishonest PR/UI claims (`mismatch`), and zero-wipes any recording output directory if a secret token renders on screen.

- **Package**: `@foundry/visual-qa` (`packages/visual-qa/src/index.ts`)
- **Allowed `@foundry/*` Dependencies**: `["@foundry/contracts", "@foundry/crucible-sandbox"]`

## 2. Three-Stage Pipeline & Owned Symbols

| Stage / Module | Primary Symbols | Security & Verification Guarantee |
| :--- | :--- | :--- |
| **Stage 1: Synthetic Preview Sandbox** (`packages/visual-qa/src/preview-sandbox.ts`) | `IsolatedPreviewServerRunner`, `allocateEphemeralLoopbackPort` | Allocates an ephemeral `127.0.0.1` port, executes `seed_cmd` and `start_cmd` (`{{port}}` argv-tokenized, shell-metacharacter-free) inside a stripped `SandboxEnvironmentBuilder` and dedicated `-PGID`, polls `healthcheck_path` for HTTP `200`, and reaps `-PGID` unconditionally on teardown. |
| **Stage 2: 2-Hop AST + Live DOM Scene Planner** (`packages/visual-qa/src/scene-planner.ts`) | `VisualScenePlanSchema`, `resolveTwoHopImportContext`, `extractDomOutlineFromHtml`, `evaluateSceneAndClaimMismatch` | Traverses bidirectional ESM/TS import edges up to 2 hops from changed UI files, extracts semantic DOM outlines (`title`, headings, controls, `id`/`data-testid`/`role` attributes across all HTML and custom elements, `<input value>`), and compares declared UI claims/selectors against rendered DOM (`mismatch: true` on discrepancy). |
| **Stage 3: 2x Recorder & Secret Wipe** (`packages/visual-qa/src/visual-pipeline.ts`) | `VisualQaPipeline`, `VisualBrowserRunner`, `LoopbackHttpVisualRunner`, `scanCapturedFramesForSecrets`, `wipeVisualOutputDirectory` | Executes `VisualScenePlan` (`deviceScaleFactor >= 2`), scans every frame, DOM node, and `<input>` value for credentials (`sk-*`, `ghp_*`, `AKIA*`, `AIza*`, PEM, JWT, Bearer headers, and runtime canary substrings), and zero-overwrites + deletes `outputDir` immediately on any match (`secretLeakDetected: true`, `outputDestroyed: true`). |

## 3. Verification

```bash
pnpm guard:oss
pnpm typecheck
pnpm vitest run packages/visual-qa
```
