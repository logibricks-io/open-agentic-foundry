> [English](README.md) · **简体中文**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./brand/svg/foundry-banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./brand/svg/foundry-banner-light.svg" />
    <img alt="Open Agentic Foundry — 自治智能体 · 机械硬铁律 · 淬火铸软件" src="./brand/svg/foundry-banner-dark.svg" width="100%" />
  </picture>
</p>

# Open Agentic Foundry（开源智铸工坊）

面向研发团队的独立、多语言无关的自治软件工程控制面（Control Plane）——用确定性的机械门禁与异构智能体编排，将概率性的编码智能体锻造为从需求分诊、隔离编码、对抗审查到分级浸泡发布的自进化软件研发工厂。

---

## 状态

**v0.1.0-alpha（Milestone 1–5 已全部完成 —— 完整控制面、双语三步网页研发工作台、`foundry` CLI、Docker 容器试用栈、八大对抗陷阱靶场与 7×24h `launchd` 守护套件全绿验证）。**  
全部 9 大运行时子包（`@foundry/contracts`、`@foundry/state-store`、`@foundry/crucible-sandbox`、`@foundry/anvil-gates`、`@foundry/agent-drivers`、`@foundry/visual-qa`、`@foundry/decision-gateway`、`@foundry/orchestrator`、`@foundry/cli`）、11 份子系统契约文档（[docs/subsystems/README.md](docs/subsystems/README.md)）、五大决策通知与回调通道（`CLI`、`GitHub`、企业微信 `WeCom`、`Slack`、飞书 `Feishu`）、中英双语三步网页研发工作台与 Prometheus 指标端点（`/dashboard` 与 `/metrics`）、Docker 一键试用栈（[deploy/docker/README.md](deploy/docker/README.md)）、Mac mini `launchd` 常驻部署套件（[deploy/macos-launchd/README.md](deploy/macos-launchd/README.md)）、Tier-1/Tier-4 混沌与 72 小时浸泡测试（`tests/chaos/`）以及 Tier-2/Tier-3 八大对抗陷阱与跨仓配对影子演练套件（`tests/proving-ground/`）均已完整落盘验证。

---

## 核心架构特性

大多数多智能体编码流水线在演进数百次提交后会迅速腐化，根源在于依赖**软性的提示词口头约定**而非**非模型的机械不变量**，且把工作流脚本与单一业务仓库强耦合。

`open-agentic-foundry` 通过控制面解耦与硬核工程铁律解决这一问题：

- **控制面与目标卡带彻底分离（Control Plane vs. Cartridge Plane）**：任何目标代码仓库（TypeScript、Go、Rust、Java、Python，单仓或多仓联动生态）对 Foundry **零运行时依赖**，仅需通过声明式 `.foundry/manifest.yaml` 卡带即可无侵入接入。
- **7 大专职角色与异构正交配对（Orthogonal Model Pairing）**：在“编码实现”（如 `Claude Code`）与“对抗式独立审查”（如 `Codex` / `Antigravity`）之间强制使用不同模型家族交叉背靠背核验，彻底消除同源模型盲区与“自己写代码自己放行”。
- **4 道非大模型机械铁砧门禁（Anvil Gates `G1–G4`）**：
  - `G1` **作用域与红线围栏** —— 物理拦截未授权的工作流、数据库迁移、权限配置篡改，以及因脏工作树导致的跨模块误删。
  - `G2` **零泄露与架构模具守卫** —— 扫描密钥、二进制大文件魔数、个人机器路径，并在 `< 5s` 内跑完目标仓架构契约守卫（Guard Dies）。
  - `G3` **机械回退验红（Mechanical Revert-to-Red）** —— 引擎在隔离沙箱中自动将非测试业务代码临时回退至修改前，实测新增测试**必须真实失败（Red）**，恢复业务代码后**必须全绿（Green）**；永远通过的“假测试”在零审查 Token 消耗下直接打回。
  - `G4` **提交审计台账校验** —— 强制要求结构化记录修改前复现证据、实际执行验证项以及显式的 `Not run:` 未覆盖边界。
- **多仓拓扑（`RepoGraph`）与配对任务舱（Paired Task Capsules）**：内置 `SiblingLinkResolver` 与跨仓有向无环图调度，原生解决隔离工作树下的跨仓相对路径依赖联调与下游发布后的锁文件回写。
- **非阻塞式人工决策网关（`DecisionGateway`）**：遇到红线越界或需求歧义时，任务原子落盘为 `AWAITING_HUMAN` 并**立即释放全部算力槽位**；收到经 HMAC 签名校验的入站 HTTPS Webhook（支持 `CLI`、`GitHub`、企业微信互动卡片 `WeCom`、`Slack`）后秒级断点续跑。
- **四阶规则自进化飞轮**：每日夜间复盘审计自动将逃逸缺陷从 **Spark 星火**（`LESSONS.md`）→ **Alloy 合金规范**（跨 3 天复现自动提 PR 升格至 `docs/code-standards.md`）→ **Die 钢模守卫**（`tests/guards/*`）→ **Twin-Die 双生模具**逐级硬化。

---

## 环境要求

- **Node.js** `>= 22.0.0`
- **pnpm** `>= 10.0.0`
- **Git** `>= 2.40`（支持 `git worktree`）
- **宿主机操作系统**：macOS（原生支持 Mac mini `launchd` 7×24h 托管）、Linux（`systemd`）或 Docker（`node:24-slim`）
- `PATH` 中已安装至少两种不同模型家族的无头 Coding Agent CLI 以构成异构正交配对（如 `codex`、`grok`、`kimi`、`claude`、`agy`、`cursor-agent`）

---

## 快速开始

### 1. 启动三步网页研发工作台（推荐）

```bash
git clone https://github.com/logibricks-io/open-agentic-foundry.git
cd open-agentic-foundry

pnpm install
pnpm build

# 自检宿主机工具链、异构 Agent CLI 配对、统一工作树目录与 SQLite WAL 状态库
pnpm foundry doctor

# 以安全影子收货模式启动控制面（绝不直接覆盖你当前正在编辑的分支）
export FOUNDRY_WORKTREE_ROOT="$HOME/Documents/GitHub/worktrees.repo"
export FOUNDRY_DECISION_HMAC_SECRET="$(openssl rand -hex 32)"
export FOUNDRY_DRIVER_IMPLEMENTER="codex"
export FOUNDRY_DRIVER_REVIEWER="grok"
pnpm foundry daemon start --shadow-merge
```

浏览器打开 **`http://127.0.0.1:4310/dashboard`**（默认中文，支持右上角 **`语言: 中文 / LANG: EN`** 一键切换），直接按界面 3 步完成研发闭环：

1. **第 1 步 · 接入本地 Git 项目仓库**：粘贴本机任意 Git 项目目录路径（如 `~/workspace/my-service`），点击 **接入 / 同步仓库**。系统自动探测语言与测试命令、初始化 `.foundry/manifest.yaml` 并建立隔离裸镜像池，**零侵入且不污染当前工作区**。
2. **第 2 步 · 派发 AI 研发任务**：选择目标项目与优先级（`P0–P3`），输入一句话需求描述，点击 **立即派单开工**。后台自动拉起隔离 `git worktree` 沙箱执行：主力 Agent 编码 → `G1–G4` 机械门禁与物理回退验红（若触碰 `package.json` 或 CI 工作流等红线，自动释放槽位并在网页**人工红线审批台**弹出在线审批按钮）→ 异构模型对抗审查。
3. **第 3 步 · 检阅高亮 Diff 与一键收货**：任务进入 **`READY_TO_MERGE`（验收通过·待你收货）** 后，点击 **看 Diff · 收货** 在网页检阅红绿语法高亮的 Unified Git Diff、Gate `G4` 提交审计台账以及 SHA-256 哈希审计链；确认无误后点击 **一键采纳并导出分支回原仓库**，系统即将验证通过的提交无损导出为原仓库下的 `foundry/<taskId>` 本地分支，自动回收临时工作树并提供一键复制的 `git merge` 命令。

### 2. 纯命令行与 CI 无头编排模式

```bash
# 为目标仓库生成 `.foundry/manifest.yaml` 与 `.foundry/guards.mjs` 守卫模具
pnpm foundry init --target /path/to/target-repo --with-guard-die

# 通过命令行直接注册卡带并派发任务入队
pnpm foundry enqueue \
  --register-manifest /path/to/target-repo/.foundry/manifest.yaml \
  --source-repo /path/to/target-repo \
  --title "修复 src/pricing.ts 中优惠券大于总价返回负数的边界缺陷" \
  --priority 1

# 查看全局队列统计、挂起审批单或单个任务的 SHA-256 审计哈希链
pnpm foundry status
pnpm foundry status --task <task-id> --json

# 在终端通过 HMAC 签名请求批准挂起的红线票据
pnpm foundry decide <ticket-id> --option unlock-redline --sha <candidate-sha>
```

---

## 配置

| 变量 | 必填 | 说明 |
|---|---|---|
| `FOUNDRY_PORT` | 否 | 本地控制面守护进程与入站 Webhook HTTP 监听端口（默认 `4310`）。 |
| `FOUNDRY_DATA_DIR` | 否 | SQLite WAL 状态数据库与审计产物目录（默认 `./.foundry-state`）。 |
| `FOUNDRY_WORKTREE_ROOT` | 是 | 统一隔离工作树根目录，所有并发任务的 `git worktree` 均在此创建与回收。 |
| `FOUNDRY_LIGHT_SLOTS` | 否 | 轻量槽位并发上限（需求分诊、编码、单文件测试；默认 `4`）。 |
| `FOUNDRY_HEAVY_VERIFY_SLOTS` | 否 | 重型槽位并发上限（全仓类型检查、全量测试/基准、Playwright 2x 录屏；默认 `1`）。 |
| `GITHUB_TOKEN` | 否 | 用于读取远端 GitHub Issue/PR 及发布版本（仅使用本地 Git 工作台收货时无需配置）。 |
| `FOUNDRY_DRIVER_IMPLEMENTER` | 是 | 主力编码实现 Agent CLI 驱动（`claude-code`、`codex`、`grok`、`kimi`、`antigravity`、`cursor`、`zcode`）。 |
| `FOUNDRY_DRIVER_REVIEWER` | 是 | 正交对抗审查 Agent CLI 驱动（必须与主力实现者分属不同模型家族，例如 `codex` 配对 `grok` 或 `kimi`）。 |
| `FOUNDRY_DRIVER_ARCHITECT_VQA` | 否 | 负责 UI 视觉场景规划验收与夜间大上下文复盘审计的多模态驱动。 |
| `FOUNDRY_DECISION_CHANNELS` | 否 | 启用的人工确认通知与回调通道（`local-api,github-comment,wecom-card,slack-webhook,feishu-card`）。 |
| `FOUNDRY_DECISION_HMAC_SECRET` | 是 | 用于签发 `DecisionTicket` 与校验入站回调的 32 字节随机十六进制密钥。 |

密钥一律从环境变量读取，禁止提交到仓库。完整配置项说明见 [.env.example](.env.example)。

---

## 目录结构

```text
open-agentic-foundry/
├── CLAUDE.md                           # Turn-0 强制注入入口 (@AGENTS.md + @LESSONS.md)
├── AGENTS.md                           # 渐进式架构路由表与公开开源零泄露红线
├── LESSONS.md                          # Spark 星火复盘账本（满 3 次自动触发规则硬化）
├── SECURITY.md                         # Harm-First 安全隔离边界与漏洞披露策略
├── brand/                              # "The Orthogonal Anvil" 矢量 SVG 徽标、横幅与品牌规范
├── docs/
│   ├── architecture/
│   │   └── 00-master-blueprint.md      # 完整系统架构与 M1-M5 工程落地蓝图
│   ├── code-standards.md               # Alloy 合金代码与机械验证标准
│   └── subsystems/                     # 各子系统权威契约文档目录
├── examples/
│   └── cartridge-manifest.example.yaml # 目标仓库 `.foundry/manifest.yaml` 接入模板
├── packages/                           # 模块化 TypeScript 工作区子包 (M1-M3)
└── tests/                              # 架构守卫、SIGKILL 崩溃混沌测试与 8 陷阱试炼场
```

---

## 开发与本地 Docker 一键试跑调试

```bash
pnpm guard:oss           # 开源零泄露、密钥、二进制文件与架构边界极速守卫 (< 5s)
pnpm guard:commit        # 推送前对最新提交执行 Gate G4 提交审计台账合规校验
pnpm typecheck           # 全工作区 TypeScript 类型与工程引用检查
pnpm test                # 全套守卫、单测、Tier-1/4 混沌与 Tier-2/3 对抗试炼场测试
pnpm test:chaos          # Tier-1 进程强杀崩溃恢复、租约护栏与 72 小时无人值守烤机套件
pnpm test:proving-ground # Tier-2 八大对抗陷阱与 Tier-3 跨仓 PairedCapsule 演练套件
pnpm build               # 构建全部 9 个工作区子包
```

使用本地 Docker 一键启动控制面并体验零外部密钥的完整闭环（含 `http://127.0.0.1:4310/dashboard` 实时控制台与 `AWAITING_HUMAN` 红线审批调试）：

```bash
docker compose up -d --build
docker compose exec foundry foundry doctor
docker compose exec foundry node /app/deploy/docker/seed-demo-cartridge.mjs
docker compose exec foundry foundry status
```

完整交互式审批放行与跨容器重启调试指南见 [deploy/docker/README.md](deploy/docker/README.md)。

---

## 贡献

1. 提交改动前请先阅读 [AGENTS.md](AGENTS.md)、[docs/code-standards.md](docs/code-standards.md) 与 [docs/architecture/00-master-blueprint.md](docs/architecture/00-master-blueprint.md)。
2. 所有缺陷修复或行为护栏必须通过 **修改前验红、修改后验绿（`Mechanical Revert-to-Red`）**，并在同一次提交中同步更新所属 `docs/subsystems/*.md` 契约文档。
3. 提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/)，并且**一律使用英文**书写。

---

## 许可证

[MIT License](LICENSE) — Copyright (c) 2026 LogiBricks.AI Labs.
