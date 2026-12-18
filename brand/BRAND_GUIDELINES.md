> **English** · [简体中文](BRAND_GUIDELINES.zh-CN.md)

# Open Agentic Foundry — Brand Identity & Design System (v1.0)

> **Design Read**: *International open-source autonomous software engineering infrastructure for Staff/Principal engineers and platform teams, spoken in a Swiss-Industrial & Precision Metallurgical Foundry visual language.*

---

## 1. Brand Philosophy: Why "Foundry"?

Raw large language models are **molten metal**—high-energy, fluid, and probabilistic. Left unconstrained, they cool into brittle, uneven shapes (*AI slop*).

A **Foundry** does not rely on wishful thinking; it channels molten intelligence through **precision dies, orthogonal anvils, destructive stress tests, and controlled soak cycles** until what emerges is **tempered, production-grade software**.

### Core Brand Messaging

| Element | Canonical English | Simplified Chinese |
| :--- | :--- | :--- |
| **Project Name** | **Open Agentic Foundry** | **Open Agentic Foundry**（开源智铸工坊） |
| **CLI Command** | `foundry` | `foundry` |
| **Primary Tagline** | **Autonomous Agents. Mechanical Laws. Tempered Software.** | **自治智能体 · 机械硬铁律 · 淬火铸软件** |
| **Elevator Pitch** | *Turn probabilistic coding agents into a deterministic, self-evolving software factory.* | *将概率性的编码智能体，锻造成确定性、自进化的软件研发工厂。* |

---

## 2. Domain Nomenclature (The Metallurgical Lexicon)

Every subsystem in `open-agentic-foundry` uses crisp, memorable industrial terminology instead of generic "AI workflow" buzzwords:

| Term | Engineering Meaning in Foundry |
| :--- | :--- |
| **Foundry (Control Plane)** | The standalone 24/7 daemon, SQLite WAL state engine, lease scheduler, and mechanical verification harness. |
| **Cartridge (`.foundry/manifest.yaml`)** | Any target software repository plugged into Foundry via a zero-invasion declarative manifest. |
| **Crucible (Worktree Sandbox)** | An isolated detached `git worktree` + ephemeral `$HOME` + dedicated OS process group where an agent works safely. |
| **Anvil Gates (`G1–G4`)** | Non-LLM deterministic gates executed by Foundry itself (`Diff-Stat Scope`, `Harm/Secret Scan`, `Mechanical Revert-to-Red`, `Audit Ledger`). |
| **Spark (`LESSONS.md`)** | Stage 1 of rule hardening: a post-merge regression or thin-verification pattern logged by the nightly audit. |
| **Alloy (`docs/code-standards.md`)** | Stage 2: a Spark observed on `>= 3` separate days, promoted permanently into the review constitution. |
| **Die (`tests/guards/*`)** | Stage 3: an Alloy rule compiled into a sub-second static AST or runtime contract guard test. |
| **Twin-Die (Package Guard Twin)** | Stage 4: a Die mirrored into shared package test hooks so partial test runs still fail immediately on violations. |
| **Soak (`rc` → `stable`)** | Automated burn-in window before a verified release promotes across distribution channels. |

---

## 3. Logo & Symbol: "The Orthogonal Anvil"

Master SVG sources live in `brand/svg/`:
- [foundry-mark.svg](svg/foundry-mark.svg) — `256 × 256` square icon mark (`16px` geometric grid)
- [foundry-banner-dark.svg](svg/foundry-banner-dark.svg) — `1200 × 320` dark-mode hero banner
- [foundry-banner-light.svg](svg/foundry-banner-light.svg) — `1200 × 320` light-mode hero banner

### Geometric Anatomy of the Mark
1. **Top — The Molten Spark (`#FF5A1F` + `#FFF7ED` core)**: A `45°` rotated diamond suspended above the die, representing raw multi-model agentic intelligence entering the pipeline.
2. **Upper — The Anvil Horn & Table (`#F4F3EF`)**: A wide trapezoidal strike table that bounds and shapes raw edits.
3. **Center — The Tempering Verification Seam (`#14B8A6`)**: A horizontal precision laser/quench bar separating unverified code from shipped artifacts (`Revert-to-Red → Green`).
4. **Base — The Keyed Ingot Pedestal (`#F4F3EF` with keyway cutout)**: Represents a locked, reproducible release with cryptographic provenance.

### Clearspace & Minimum Size
- Maintain at least `1/8` of the mark's width as clearspace on all sides.
- Minimum rendering size: `20 × 20 px` (for CLI/tray/favicon use simplified 3-shape silhouette without blueprint hairlines).

---

## 4. Color System (Zero "AI-Purple" Discipline)

`Open Agentic Foundry` strictly forbids generic AI-purple/magenta gradients, neon cyberpunk glows, and muddy slate-blue defaults. Our palette draws from **cast iron, warm titanium drafting paper, molten forge ember, and quenched steel**:

| Token Name | Hex | Role & Usage |
| :--- | :---: | :--- |
| `--foundry-obsidian` | `#0B0C0E` | Primary dark surface, terminal canvas, mark background |
| `--foundry-crucible` | `#14171C` | Elevated dark card / status pill surface |
| `--foundry-graphite` | `#262930` | Hairline structural borders & drafting grid (dark mode) |
| `--foundry-titanium` | `#F4F3EF` | Primary light surface (warm industrial paper, never harsh `#FFFFFF` full-bleed) |
| `--foundry-stone-border` | `#D5D2C8` | Structural hairline borders (light mode) |
| `--foundry-ember` | `#FF5A1F` / `#EA580C` | Primary brand accent: active forging, `Revert-to-Red` check, human decision gate |
| `--foundry-tempered-teal` | `#14B8A6` / `#0D9488` | Verified pass state, `Green` mechanical gate, healthy soak promotion |
| `--foundry-amber-hold` | `#D97706` | Parked task awaiting `DecisionGateway` human confirmation |
| `--foundry-crimson-halt` | `#DC2626` | `Harm-First` security block or secret-on-screen wipe |

---

## 5. Typography, CLI & Dashboard Craft Rules

- **Display & UI Sans**: `Geist` or `IBM Plex Sans` (fallback: `-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`). Tight tracking (`-0.02em`) on headings, tabular numerals (`font-variant-numeric: tabular-nums`) on all durations, SHAs, and pass ratios.
- **Code & Telemetry Mono**: `Geist Mono` or `JetBrains Mono` (`ui-monospace, SFMono-Regular, Menlo, monospace`). Used for commit SHAs, gate IDs (`G1`–`G4`), lease tokens, and CLI tables.
- **Anti-Slop Interface Constraints** (enforced in Foundry Web Console & CLI):
  1. **Drafting Precision over Decoration**: Use `1px` structural borders, corner registration ticks, and crisp status dots (`6px` circle) — never left-border colored stripes, glassmorphism blur soup, or decorative emojis in production UI/CLI output.
  2. **Icon Consistency**: Use `@phosphor-icons/react` (`regular` / `bold`, uniform stroke weight) exclusively in web views; never mix icon packs or hand-draw ad-hoc inline icons.
  3. **Motion Restraint**: Transitions reflect mechanical detents (`120ms–180ms` `cubic-bezier(0.2, 0, 0, 1)`), honoring `prefers-reduced-motion`.
