> [English](BRAND_GUIDELINES.md) · **简体中文**

# Open Agentic Foundry — 国际化品牌视觉与设计系统规范 (v1.0)

> **设计定调（Design Read）**：*面向全球高阶研发团队与 AI 平台工程师的开源自治软件工程基础设施，采用「瑞士工业精密制图 × 冶金铸造工坊（Swiss-Industrial & Precision Metallurgical Foundry）」视觉语言。*

---

## 1. 品牌哲学：为什么命名为 Foundry（铸造工坊）？

原始的大语言模型智能就像**高温熔融的钢水**——能量充沛但具有随机与概率波动；若缺乏精密模具与淬火检验，冷却后只会变成脆弱易碎的劣质铸件（*AI Slop / 代码腐化*）。

**Foundry（铸造工坊）** 从不寄希望于“祈祷模型自觉”，而是将多智能体算力导入**正交铁砧模具、破坏式物理回退验红、架构守卫冲压模具与多通道浸泡淬火池**，最终输出**经得起生产千锤百炼的确定性软件**。

### 核心品牌主张

| 维度 | 国际标准英文（Canonical EN） | 简体中文对照 |
| :--- | :--- | :--- |
| **项目全称** | **Open Agentic Foundry** | **Open Agentic Foundry**（开源智铸工坊） |
| **CLI 核心命令** | `foundry` | `foundry` |
| **主 Slogan** | **Autonomous Agents. Mechanical Laws. Tempered Software.** | **自治智能体 · 机械硬铁律 · 淬火铸软件** |
| **一句话定位** | *Turn probabilistic coding agents into a deterministic, self-evolving software factory.* | *将概率性的编码智能体，锻造成确定性、自进化的软件研发工厂。* |

---

## 2. 核心领域术语体系（冶金工程词族）

为形成极具辨识度的国际化开源技术品牌，`open-agentic-foundry` 拒绝空洞的“AI 工作流”套话，全系采用统一、严密的铸造工程词汇：

| 英文术语 | 中文释义 | 在 Foundry 架构中的精确工程映射 |
| :--- | :--- | :--- |
| **Foundry** | 铸造控制面 | 独立 `7×24h` 常驻守护进程、SQLite WAL 状态机、租约调度器与确定性校验内核 |
| **Cartridge** | 业务仓卡带 | 通过根目录 `.foundry/manifest.yaml` 零侵入接入引擎的任意目标业务仓库 |
| **Crucible** | 坩埚隔离沙箱 | 单任务独占的 Detached `git worktree` + 临时 `$HOME` + 独立操作系统进程组（PGID） |
| **Anvil Gates (`G1–G4`)** | 铁砧机械关卡 | 不依赖大模型的纯代码物理门禁（范围脏树锁、安全/密钥扫描、**物理回退验红**、审计账本校验） |
| **Spark** | 火花（错题记录） | 规则硬化第 1 阶：夜间复盘捕获的返工或漏测模式，记入 `LESSONS.md` |
| **Alloy** | 合金（代码宪法） | 规则硬化第 2 阶：跨 3 个独立自然日重复出现的 Spark，自动晋升入 `docs/code-standards.md` |
| **Die** | 冲压模具（守卫测试） | 规则硬化第 3 阶：编译为秒级执行的 AST / 契约架构守卫测试（`tests/guards/*`） |
| **Twin-Die** | 双生模具（包内双生守卫） | 规则硬化第 4 阶：植入各子包公共测试钩子的镜像守卫，跑单包测试也能秒级拦截全局违规 |
| **Soak** | 淬火浸泡期 | 版本从 `rc` 候选通道自动晋升至 `stable` 稳定通道前的线上无故障静置观察窗口 |

---

## 3. 标志符号：「正交铁砧印（The Orthogonal Anvil）」

全部纯矢量主源文件位于 `brand/svg/`：
- [foundry-mark.svg](svg/foundry-mark.svg) — `256 × 256` 几何网格主标志（基于 `16px` 模数严格绘制）
- [foundry-banner-dark.svg](svg/foundry-banner-dark.svg) — `1200 × 320` 暗色模式官方横幅
- [foundry-banner-light.svg](svg/foundry-banner-light.svg) — `1200 × 320` 亮色模式官方横幅

### 图形几何语义解构
1. **顶部 · 熔火晶核（`#FF5A1F` + `#FFF7ED` 白炽内芯）**：旋转 `45°` 的精密菱形火种，象征多模型 Coding Agent 注入的原始智能算力；
2. **中上 · 正交铁砧台（`#F4F3EF`）**：宽幅梯形锻造工作台，代表工程边界对代码的收敛与塑形；
3. **中轴 · 淬火校验线（`#14B8A6`）**：水平贯穿的青钢色激光基准线，象征 `Mechanical Revert-to-Red → Green` 确定性检验分界；
4. **底座 · 榫槽铸锭座（`#F4F3EF` 带中心锁槽）**：象征附带密码学签名证明、可精准嵌入任意项目生态的交付产物。

---

## 4. 色彩系统（严禁“AI 紫渐变”反套路铁律）

本项目严禁使用廉价的“AI 紫粉渐变”、霓虹赛博发光、毛玻璃堆砌与默认 `Inter + Slate-900` 模板风。色彩取自**黑曜坩埚、钛白工程制图纸、熔炉赤焰与淬火青钢**：

| 设计 Token | 色值 (Hex) | 视觉角色与使用场景 |
| :--- | :---: | :--- |
| `--foundry-obsidian` | `#0B0C0E` | 暗色主背景、终端底色、标志外框底色 |
| `--foundry-crucible` | `#14171C` | 暗色悬浮卡片、状态胶囊背景 |
| `--foundry-graphite` | `#262930` | 暗色 `1px` 工业制图网格线与结构分割线 |
| `--foundry-titanium` | `#F4F3EF` | 亮色主背景（温润铸钛工程纸感，避免刺眼纯白满铺） |
| `--foundry-stone-border` | `#D5D2C8` | 亮色 `1px` 结构边框线 |
| `--foundry-ember` | `#FF5A1F` / `#EA580C` | 品牌主强调色：锻造运行态、`Revert-to-Red` 验红信号、人工决策焦点 |
| `--foundry-tempered-teal` | `#14B8A6` / `#0D9488` | 机械门禁全绿放行态、Soak 浸泡健康态 |
| `--foundry-amber-hold` | `#D97706` | 任务非阻塞挂起（等待 `DecisionGateway` 人类确认） |
| `--foundry-crimson-halt` | `#DC2626` | `Harm-First` 安全红线熔断、屏幕泄密自动销毁告警 |

---

## 5. 字体排版、CLI 与控制台界面准则

- **标题与界面无衬线字体**：`Geist` 或 `IBM Plex Sans`；所有耗时、提交 SHA、测试通过率数字强制开启等宽表格数字（`tabular-nums`）。
- **代码与遥测等宽字体**：`Geist Mono` 或 `JetBrains Mono`，用于门禁编号（`G1`–`G4`）、租约版本号与终端表格。
- **反套路 UI 纪律（Anti-Slop Rules）**：
  1. **工程制图感优先于装饰**：采用 `1px` 结构细线、四角十字准星刻度（Registration Ticks）与 `6px` 纯色状态圆点；严禁卡片左侧彩色粗竖条、严禁在正式 CLI 与控制台文案中滥用 Emoji。
  2. **图标唯一性**：Web 控制台统一使用 `@phosphor-icons/react` 单一图标族与统一描边粗细，禁止混用多套图标库。
  3. **克制的机械阻尼动效**：仅保留 `120ms–180ms` 干脆利落的状态切换反馈，并严格适配 `prefers-reduced-motion`。
