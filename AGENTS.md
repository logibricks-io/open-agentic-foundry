# Notes for Coding Agents — Open Agentic Foundry

`open-agentic-foundry` is an **open-source, public** autonomous software engineering control plane developed by **LogiBricks.AI Labs** (`https://github.com/logibricks-io/open-agentic-foundry`).

## 1. Public Open-Source Zero-Leakage Redlines (CRITICAL)

This repository is **100% public**. Every commit, test fixture, comment, documentation page, and script MUST obey these non-negotiable rules:

1. **Zero Internal / Private Project References**: Never mention internal company project names, private repository slugs, internal gateway domains, private cloud IPs, database instance names, or internal IM tenant IDs anywhere in code, docs, tests, or commit messages. Use synthetic identifiers only (e.g., `acme-org/core-service`, `acme-org/ext-plugins`, `https://llm-gateway.example.com/v1`).
2. **Zero Personal Machine Paths or Secrets**: Never hardcode personal OS usernames (e.g., `/Users/<username>/...`), API keys, tokens, PEM blocks, or real email addresses (except the official public `contact@logibricks.ai` and synthetic `@example.com` domains). All host-specific roots (`FOUNDRY_HOME`, `FOUNDRY_WORKTREE_ROOT`) come from environment variables or runtime discovery.
3. **Run `pnpm guard:oss` Before Every Commit**: Once Milestone 1 lands the guard suite, every commit must pass the zero-leakage and architectural guard tests before staging or pushing.

## 2. Progressive Architecture & Subsystem Routing

Do not guess contracts. Read the owning specification before modifying any module:

- **Master Architecture & Milestones (M1–M5)**: [docs/architecture/00-master-blueprint.md](docs/architecture/00-master-blueprint.md)
- **Subsystem Design Index**: [docs/subsystems/README.md](docs/subsystems/README.md)
- **Code & Verification Standards**: [docs/code-standards.md](docs/code-standards.md)
- **Self-Evolving Retrospective Ledger**: [LESSONS.md](LESSONS.md)
- **Security & Harm-First Policy**: [SECURITY.md](SECURITY.md)
- **Brand & Visual Design System**: [brand/BRAND_GUIDELINES.md](brand/BRAND_GUIDELINES.md)
- **Target Repo Cartridge Schema**: [examples/cartridge-manifest.example.yaml](examples/cartridge-manifest.example.yaml)

## 3. Git Identity, Worktree Isolation & Commit Discipline

1. **Git Identity**: Verify `git config user.name` is `LogiBricks.AI Labs` and `git config user.email` is `contact@logibricks.ai` before creating any commit. Never commit under a personal identity or rewrite pushed history silently.
2. **Unified Worktree Directory**:
   - Every parallel task worktree MUST be created inside `$FOUNDRY_WORKTREE_ROOT/<repo-name>/<branch-or-task-slug>` (defaulting on developer/host machines to `~/Documents/GitHub/worktrees.repo/<repo-name>/<branch-or-task-slug>`).
   - Never create ad-hoc worktrees in `../`, `/tmp/`, or inside the repository tree.
   - Once merged (`git merge-base --is-ancestor` verified) and clean (`git status --porcelain` empty), remove the temporary worktree and delete the merged local branch immediately.
3. **One Commit, One Goal & Full Verification Record**:
   - Follow Conventional Commits in English (`feat(state): ...`, `fix(verifier): ...`).
   - Every behavior change or bug fix must include a test proven **Red before the change** and **Green after** (`Mechanical Revert-to-Red`), update its owning `docs/subsystems/*.md` contract in the same commit, and record what was run (and `Not run:`) in the commit body.
