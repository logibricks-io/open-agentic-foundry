# Security Policy & Harm-First Execution Model

`open-agentic-foundry` orchestrates autonomous coding agents that inspect issues, modify source trees, execute test suites, record UI previews, and promote releases. Because autonomous code execution carries inherent supply-chain and credential-exposure risks, security is enforced mechanically in the control plane rather than delegated to LLM prompts.

## 1. Control Plane vs. Cartridge Plane Separation

- **Control Plane (`/opt/foundry`)**: Holds the SQLite WAL state database, GitHub App/PAT tokens, HMAC signing secrets for human decision callbacks, and release credentials. Target repository code NEVER executes inside the control-plane process or shares its environment variables.
- **Cartridge Sandbox Plane (`$FOUNDRY_WORKTREE_ROOT/<repo>/<task>`)**: Every task executes inside a dedicated detached `git worktree` with:
  - An ephemeral `$HOME` / `$XDG_CONFIG_HOME` / `$USERPROFILE` directory;
  - Inert failing stand-in shims placed first on `PATH` for system keychains (`security`, `secret-tool`) and cloud deployment CLIs during untrusted verification turns;
  - Stripped credentials (workers and tests receive zero control-plane secrets);
  - Dedicated OS process groups (`PGID`) terminated atomically on timeout.

## 2. "Look for Harm First" Deterministic Pre-Execution Gate

Before running any external contributor's pull request, patch branch, or agent-proposed change that touches sensitive boundaries, the deterministic `HarmFirstScanner` inspects the raw git diff. Execution halts immediately and parks for human authorization (`DecisionTicket`) if the diff:

1. Modifies `.github/` (workflows, actions, permissions), `.foundry/` manifests, release/publish scripts, container `Dockerfile`s, or deployment manifests;
2. Introduces new outbound network hosts, telemetry endpoints, or credential/cookie reads outside the declared scope;
3. Modifies dependency manifests (`package.json`, `go.mod`, `Cargo.toml`, `pom.xml`, lockfiles), adds lifecycle install scripts (`preinstall`/`postinstall`), or commits binary/minified/encoded blobs;
4. Touches database schema migration directories without an approved migration ticket.

## 3. Three-Stage Privilege Split for UI Recording & Releases

- **UI Preview Recording**: Untrusted PR code runs in a read-only sandbox seeded strictly with synthetic data (`seed`), with zero repository write permissions. Every captured frame and DOM input is scanned against secret substrings before encoding; any match aborts and wipes the output directory.
- **Cryptographic Human Decisions**: Human approvals arriving via Webhook (GitHub, WeCom, Slack, or CLI) are verified using HMAC-SHA256 bound to `(ticketId + reviewedHeadSha)` and persisted in SQLite. Model-generated text can never self-authorize a gated action.

## 4. Public Open-Source Hygiene (`guard:oss`)

As a public open-source project, `open-agentic-foundry` enforces automated pre-commit and CI scans blocking:
- Secret tokens (`sk-*`, `ghp_*`, `github_pat_*`, `AKIA*`, `AIza*`, PEM private keys, signed JWTs);
- Raw binary documents or archives (`.pdf`, `.xlsx`, `.docx`, `.zip`) outside synthetic test generators;
- Personal local filesystem paths (`/Users/<name>`, `/home/<name>`) and non-synthetic email addresses or phone numbers.

## 5. Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Report suspected vulnerabilities privately to **contact@logibricks.ai** with reproduction steps and affected components. We acknowledge reports within 48 hours.
