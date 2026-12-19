import { TASK_STATES, type TaskState } from "@foundry/contracts";
import type { FoundryStateStore } from "@foundry/state-store";
import type { DecisionHmacSigner } from "./crypto.js";
import type { WorkbenchProjectSummary } from "./ports.js";

export const FOUNDRY_CONSOLE_VERSION = "0.1.0";

export interface SlotUsageTelemetry {
  light: { capacity: number; inUse: number; queued: number };
  heavy: { capacity: number; inUse: number; queued: number };
}

export interface DashboardTicketOptionView {
  id: string;
  label: string;
  description: string;
  effect: string;
  actionToken?: string;
  timestampSec?: number;
}

export interface DashboardOpenTicketView {
  id: string;
  taskId: string;
  projectId: string;
  reason: string;
  tldr: string;
  baseHeadSha: string;
  expiresAt: string;
  options: readonly DashboardTicketOptionView[];
}

export interface DashboardRecentTaskView {
  id: string;
  projectId: string;
  title: string;
  priority: number;
  state: TaskState;
  activeTicketId: string | null;
  branchName: string | null;
  candidateSha: string | null;
  reviewedSha: string | null;
  mergedSha: string | null;
  updatedAt: string;
}

export interface ControlPlaneStatusSnapshot {
  version: string;
  generatedAt: string;
  uptimeSeconds: number;
  rssBytes: number;
  heapUsedBytes: number;
  projects: readonly WorkbenchProjectSummary[];
  tasksByState: Record<TaskState, number>;
  recentTasks: readonly DashboardRecentTaskView[];
  openTickets: readonly DashboardOpenTicketView[];
  slots: SlotUsageTelemetry;
  auditChain: {
    valid: boolean;
    eventCount: number;
  };
  workbenchSession?: {
    timestampSec: number;
    token: string;
  };
}

export function buildControlPlaneStatusSnapshot(input: {
  stateStore: FoundryStateStore;
  slots?: SlotUsageTelemetry;
  projects?: readonly WorkbenchProjectSummary[];
  startedAtMs: number;
  nowMs: number;
  actionSigner?: DecisionHmacSigner;
}): ControlPlaneStatusSnapshot {
  const mem = process.memoryUsage();
  const tasksByState = {} as Record<TaskState, number>;
  const allTasks: DashboardRecentTaskView[] = [];

  for (const state of TASK_STATES) {
    const list = input.stateStore.listTasksByState(state);
    tasksByState[state] = list.length;
    for (const t of list) {
      allTasks.push({
        id: t.id,
        projectId: t.project_id,
        title: t.title,
        priority: t.priority,
        state: t.state,
        activeTicketId: t.active_ticket_id,
        branchName: t.branch_name,
        candidateSha: t.candidate_sha,
        reviewedSha: t.reviewed_sha,
        mergedSha: t.merged_sha,
        updatedAt: t.updated_at,
      });
    }
  }

  allTasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const issuedAtSec = Math.floor(input.nowMs / 1000);
  const openTickets: DashboardOpenTicketView[] = [];

  for (const t of allTasks) {
    if (t.state === "AWAITING_HUMAN" && t.activeTicketId) {
      const ticket = input.stateStore.getDecisionTicket(t.activeTicketId);
      if (ticket && ticket.status === "OPEN") {
        openTickets.push({
          id: ticket.id,
          taskId: ticket.task_id,
          projectId: ticket.project_id,
          reason: ticket.reason,
          tldr: ticket.tldr,
          baseHeadSha: ticket.base_head_sha,
          expiresAt: ticket.expires_at,
          options: ticket.options.map((opt) => ({
            id: opt.id,
            label: opt.label,
            description: opt.description,
            effect: opt.effect,
            ...(input.actionSigner
              ? {
                  timestampSec: issuedAtSec,
                  actionToken: input.actionSigner.signDashboardOptionToken({
                    ticketId: ticket.id,
                    selectedOptionId: opt.id,
                    reviewedHeadSha: ticket.base_head_sha,
                    timestampSec: issuedAtSec,
                  }),
                }
              : {}),
          })),
        });
      }
    }
  }

  const projects: readonly WorkbenchProjectSummary[] =
    input.projects ??
    input.stateStore.listProjects().map((p) => ({
      id: p.id,
      repo: p.repo,
      language: p.manifest.project.language,
      defaultBranch: p.manifest.project.default_branch,
      sourceRepoPath: null,
      updatedAt: p.updatedAt,
    }));

  const audit = input.stateStore.verifyAuditChainIntegrity();
  const slots = input.slots ?? {
    light: { capacity: 4, inUse: 0, queued: 0 },
    heavy: { capacity: 1, inUse: 0, queued: 0 },
  };

  return {
    version: FOUNDRY_CONSOLE_VERSION,
    generatedAt: new Date(input.nowMs).toISOString(),
    uptimeSeconds: Math.max(0, Math.floor((input.nowMs - input.startedAtMs) / 1000)),
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    projects,
    tasksByState,
    recentTasks: allTasks.slice(0, 25),
    openTickets,
    slots,
    auditChain: {
      valid: audit.valid,
      eventCount: audit.eventCount,
    },
    ...(input.actionSigner
      ? {
          workbenchSession: {
            timestampSec: issuedAtSec,
            token: input.actionSigner.signWorkbenchSessionToken(issuedAtSec),
          },
        }
      : {}),
  };
}

export function renderPrometheusMetrics(snapshot: ControlPlaneStatusSnapshot): string {
  const lines: string[] = [
    "# HELP foundry_tasks_by_state Current number of tasks in each canonical pipeline state.",
    "# TYPE foundry_tasks_by_state gauge",
  ];

  for (const state of TASK_STATES) {
    lines.push(
      `foundry_tasks_by_state{state="${state}"} ${String(snapshot.tasksByState[state] ?? 0)}`,
    );
  }

  lines.push(
    "# HELP foundry_slots_capacity Configured concurrency slot capacity by tier.",
    "# TYPE foundry_slots_capacity gauge",
    `foundry_slots_capacity{tier="light"} ${String(snapshot.slots.light.capacity)}`,
    `foundry_slots_capacity{tier="heavy"} ${String(snapshot.slots.heavy.capacity)}`,
    "# HELP foundry_slots_in_use Active concurrency slots currently leased by tier.",
    "# TYPE foundry_slots_in_use gauge",
    `foundry_slots_in_use{tier="light"} ${String(snapshot.slots.light.inUse)}`,
    `foundry_slots_in_use{tier="heavy"} ${String(snapshot.slots.heavy.inUse)}`,
    "# HELP foundry_slots_queued Waiting tasks queued for concurrency slots by tier.",
    "# TYPE foundry_slots_queued gauge",
    `foundry_slots_queued{tier="light"} ${String(snapshot.slots.light.queued)}`,
    `foundry_slots_queued{tier="heavy"} ${String(snapshot.slots.heavy.queued)}`,
    "# HELP foundry_open_decision_tickets Open human-in-the-loop DecisionTickets awaiting resolution.",
    "# TYPE foundry_open_decision_tickets gauge",
    `foundry_open_decision_tickets ${String(snapshot.openTickets.length)}`,
    "# HELP foundry_audit_events_total Total immutable events recorded in the SQLite WAL audit ledger.",
    "# TYPE foundry_audit_events_total counter",
    `foundry_audit_events_total ${String(snapshot.auditChain.eventCount)}`,
    "# HELP foundry_audit_chain_valid Whether the SHA-256 audit hash chain verified cleanly (1=valid, 0=broken).",
    "# TYPE foundry_audit_chain_valid gauge",
    `foundry_audit_chain_valid ${snapshot.auditChain.valid ? "1" : "0"}`,
    "# HELP foundry_process_rss_bytes Resident set size memory of the Foundry daemon in bytes.",
    "# TYPE foundry_process_rss_bytes gauge",
    `foundry_process_rss_bytes ${String(snapshot.rssBytes)}`,
    "# HELP foundry_process_heap_used_bytes V8 heap used by the Foundry daemon in bytes.",
    "# TYPE foundry_process_heap_used_bytes gauge",
    `foundry_process_heap_used_bytes ${String(snapshot.heapUsedBytes)}`,
    "# HELP foundry_uptime_seconds Control-plane daemon uptime in seconds.",
    "# TYPE foundry_uptime_seconds gauge",
    `foundry_uptime_seconds ${String(snapshot.uptimeSeconds)}`,
    "",
  );

  return lines.join("\n");
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function dotColorClassForState(state: TaskState): string {
  if (state === "COMPLETED" || state === "MERGED" || state === "READY_TO_MERGE") return "dot-teal";
  if (state === "SOAKING") return "dot-sky";
  if (state === "AWAITING_HUMAN") return "dot-amber";
  if (state === "FAILED") return "dot-crimson";
  return "dot-ember";
}

const STATE_LABEL_ZH: Record<TaskState, string> = {
  QUEUED: "排队待领",
  TRIAGING: "准备隔离沙箱",
  IMPLEMENTING: "AI 编码实现中",
  ANVIL_GATING: "铁砧物理验红",
  VISUAL_QA: "视觉预览核验",
  REVIEWING: "异构裁判审查",
  AWAITING_HUMAN: "挂起待你审批",
  READY_TO_MERGE: "验收通过·待你收货",
  MERGED: "已合入镜像",
  RELEASING: "分级发布中",
  SOAKING: "灰度浸泡观察",
  COMPLETED: "已交付完成",
  FAILED: "执行失败",
};

function formatUtcTimestamp(iso: string): string {
  if (!iso || iso.length < 19) return iso;
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}Z`;
}

function renderProjectOptionsHtml(projects: readonly WorkbenchProjectSummary[]): string {
  if (projects.length === 0) {
    return `<option value="">-- 请先在左侧第 1 步接入一个本地 Git 仓库 --</option>`;
  }
  return projects
    .map(
      (p) =>
        `<option value="${escapeHtml(p.id)}">${escapeHtml(p.id)} (${escapeHtml(p.language)} · ${escapeHtml(p.defaultBranch)})</option>`,
    )
    .join("");
}

function renderRegisteredProjectsHtml(projects: readonly WorkbenchProjectSummary[]): string {
  if (projects.length === 0) {
    return `<div class="muted empty-hint">暂未接入项目仓库。在上方填入任意本地 Git 项目目录即可一键接入。</div>`;
  }
  return projects
    .map(
      (p) =>
        `<button type="button" class="project-row" data-select-project="${escapeHtml(p.id)}" title="${escapeHtml(p.sourceRepoPath ?? p.repo)}">
          <span class="mono project-id"><span class="dot dot-teal"></span>${escapeHtml(p.id)}</span>
          <span class="mono muted project-meta">${escapeHtml(p.language)} · ${escapeHtml(p.sourceRepoPath ?? p.repo)}</span>
        </button>`,
    )
    .join("");
}

function renderTicketRowsHtml(openTickets: readonly DashboardOpenTicketView[]): string {
  if (openTickets.length === 0) {
    return `<tr><td colspan="6" class="muted" data-i18n-empty-tickets="1">当前无挂起审批单 — 流水线全自动畅通运行中 (0 open DecisionTickets).</td></tr>`;
  }
  return openTickets
    .map((tk) => {
      const buttonsHtml = tk.options
        .map((opt) => {
          const btnClass = opt.effect === "ABORT_TASK" ? "btn btn-danger" : "btn btn-approve";
          if (!opt.actionToken || !opt.timestampSec) {
            return `<span class="pill mono">${escapeHtml(opt.label)}</span>`;
          }
          return `<button type="button" class="${btnClass}" data-decide-btn="1" data-ticket-id="${escapeHtml(tk.id)}" data-option-id="${escapeHtml(opt.id)}" data-sha="${escapeHtml(tk.baseHeadSha)}" data-ts="${String(opt.timestampSec)}" data-token="${escapeHtml(opt.actionToken)}" title="${escapeHtml(opt.description)}">${escapeHtml(opt.label)}</button>`;
        })
        .join("");

      const firstNonAbort = tk.options.find((o) => o.effect !== "ABORT_TASK") ?? tk.options[0];
      const cliCmd = firstNonAbort
        ? `foundry decide ${tk.id} --option ${firstNonAbort.id} --sha ${tk.baseHeadSha}`
        : `foundry status --task ${tk.taskId}`;

      return `<tr data-ticket-row="${escapeHtml(tk.id)}">
        <td class="mono">${escapeHtml(tk.id)}</td>
        <td class="mono">${escapeHtml(tk.taskId)}</td>
        <td class="mono"><span class="dot dot-amber"></span>${escapeHtml(tk.reason)}</td>
        <td class="mono">${escapeHtml(tk.baseHeadSha.slice(0, 12))}</td>
        <td class="mono">${escapeHtml(formatUtcTimestamp(tk.expiresAt))}</td>
        <td>
          <div class="ticket-tldr">${escapeHtml(tk.tldr)}</div>
          <div class="ticket-controls">
            <input type="text" class="note-input" data-note-for="${escapeHtml(tk.id)}" placeholder="可选：填写审批备注 (Optional audit note)..." aria-label="Guidance note for ${escapeHtml(tk.id)}" />
            <div class="btn-group">
              ${buttonsHtml}
              <button type="button" class="btn" data-copy-cli="${escapeHtml(cliCmd)}">复制 CLI</button>
            </div>
          </div>
        </td>
      </tr>`;
    })
    .join("");
}

function renderTaskRowsHtml(recentTasks: readonly DashboardRecentTaskView[]): string {
  if (recentTasks.length === 0) {
    return `<tr><td colspan="8" class="muted">暂无研发任务记录。在上方【第 2 步】输入一句话需求即可派单开工。</td></tr>`;
  }
  return recentTasks
    .map((t) => {
      const sha = (t.mergedSha ?? t.reviewedSha ?? t.candidateSha ?? "").slice(0, 8) || "—";
      const isReadyOrDone =
        t.state === "READY_TO_MERGE" || t.state === "SOAKING" || t.state === "COMPLETED";
      const diffBtnClass = isReadyOrDone ? "btn btn-approve" : "btn";
      const branchTag = t.branchName
        ? `<div class="mono branch-tag">${escapeHtml(t.branchName)}</div>`
        : "";
      return `<tr>
        <td class="mono">${escapeHtml(t.id)}</td>
        <td class="mono">P${String(t.priority)}</td>
        <td>
          <span class="dot ${dotColorClassForState(t.state)}"></span><span class="mono">${t.state}</span>
          <div class="state-zh" data-state-zh="${t.state}">${escapeHtml(STATE_LABEL_ZH[t.state])}</div>
        </td>
        <td>${escapeHtml(t.projectId)}</td>
        <td class="mono">${escapeHtml(sha)}${branchTag}</td>
        <td class="mono muted">${escapeHtml(formatUtcTimestamp(t.updatedAt))}</td>
        <td>${escapeHtml(t.title)}</td>
        <td>
          <div class="btn-group">
            <button type="button" class="${diffBtnClass}" data-diff-task="${escapeHtml(t.id)}">${t.state === "READY_TO_MERGE" ? "看 Diff · 收货" : "查看 Diff"}</button>
            <button type="button" class="btn" data-inspect-task="${escapeHtml(t.id)}">审计链</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");
}

/**
 * Renders the self-contained Bilingual Swiss-Industrial Foundry Workbench Cockpit (`brand/BRAND_GUIDELINES.md`).
 * Provides the full 3-step operator loop: (1) Onboard Local Git Repo -> (2) Dispatch Task -> (3) Inspect Git Diff & One-Click Branch Delivery.
 */
export function renderDashboardHtml(snapshot: ControlPlaneStatusSnapshot): string {
  const rssMb = (snapshot.rssBytes / (1024 * 1024)).toFixed(1);
  const stateRows = TASK_STATES.map(
    (st) =>
      `<div class="stat-cell" data-state-cell="${st}"><span><span class="dot ${dotColorClassForState(st)}"></span><span class="mono-label">${st}</span><span class="cell-zh" data-state-zh="${st}"> · ${escapeHtml(STATE_LABEL_ZH[st])}</span></span><span class="num" data-state-count="${st}">${String(snapshot.tasksByState[st] ?? 0)}</span></div>`,
  ).join("");

  const taskTableRows = renderTaskRowsHtml(snapshot.recentTasks);
  const ticketRows = renderTicketRowsHtml(snapshot.openTickets);
  const projectOptions = renderProjectOptionsHtml(snapshot.projects);
  const projectListHtml = renderRegisteredProjectsHtml(snapshot.projects);
  const wbTs = snapshot.workbenchSession?.timestampSec ?? 0;
  const wbTok = snapshot.workbenchSession?.token ?? "";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Open Agentic Foundry — 智铸研发工作台 Control-Plane Console</title>
  <style>
    :root {
      --foundry-obsidian: #0B0C0E;
      --foundry-crucible: #14171C;
      --foundry-surface-raised: #1A1E25;
      --foundry-graphite: #262930;
      --foundry-titanium: #F4F3EF;
      --foundry-stone-border: #D5D2C8;
      --foundry-ember: #FF5A1F;
      --foundry-tempered-teal: #14B8A6;
      --foundry-tempered-sky: #38BDF8;
      --foundry-amber-hold: #D97706;
      --foundry-crimson-halt: #DC2626;
      --foundry-muted: #9EA6B5;
      color-scheme: dark;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    ::selection { background: rgba(255, 90, 31, 0.30); color: var(--foundry-titanium); }
    ::-webkit-scrollbar { width: 8px; height: 8px; }
    ::-webkit-scrollbar-track { background: var(--foundry-obsidian); }
    ::-webkit-scrollbar-thumb { background: var(--foundry-graphite); }
    ::-webkit-scrollbar-thumb:hover { background: #3A3F4B; }
    html, body { max-width: 100%; overflow-x: hidden; }
    body {
      background: var(--foundry-obsidian);
      color: var(--foundry-titanium);
      font-family: "Geist", "IBM Plex Sans", "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-variant-numeric: tabular-nums;
      line-height: 1.5;
      padding: 22px 26px;
    }
    .shell { max-width: 1320px; margin: 0 auto; }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 14px;
      border: 1px solid var(--foundry-graphite);
      background: var(--foundry-crucible);
      padding: 16px 20px;
      margin-bottom: 16px;
      position: relative;
    }
    header::before, header::after, .panel::before, .panel::after {
      content: "+";
      position: absolute;
      color: var(--foundry-graphite);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      line-height: 1;
      pointer-events: none;
    }
    header::before, .panel::before { top: 4px; left: 6px; }
    header::after, .panel::after { bottom: 4px; right: 6px; }
    .brand { display: flex; align-items: center; gap: 14px; min-width: 0; }
    .title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    h1 { font-size: 18px; letter-spacing: -0.02em; font-weight: 600; }
    .version-pill {
      border: 1px solid var(--foundry-graphite);
      color: var(--foundry-muted);
      font-size: 11px;
      padding: 1px 7px;
      background: var(--foundry-obsidian);
    }
    .subtitle { font-size: 12px; color: var(--foundry-muted); }
    .header-right {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
    }
    .meta-bar { display: flex; flex-wrap: wrap; gap: 14px; font-size: 12px; align-items: center; }
    .nav-bar { display: flex; flex-wrap: wrap; gap: 7px; align-items: center; }
    .mono, .mono-label, .num {
      font-family: "Geist Mono", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }
    .btn, .nav-link {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      border: 1px solid var(--foundry-graphite);
      background: var(--foundry-obsidian);
      color: var(--foundry-titanium);
      font-family: "Geist Mono", "JetBrains Mono", "PingFang SC", ui-monospace, monospace;
      font-size: 11.5px;
      padding: 6px 11px;
      text-decoration: none;
      cursor: pointer;
      white-space: nowrap;
      transition: border-color 140ms cubic-bezier(0.2, 0, 0, 1), background 140ms cubic-bezier(0.2, 0, 0, 1);
    }
    .btn:hover, .nav-link:hover {
      border-color: var(--foundry-stone-border);
      background: var(--foundry-surface-raised);
    }
    .btn:focus-visible, .nav-link:focus-visible, .field-input:focus-visible, .field-select:focus-visible, .field-textarea:focus-visible, .note-input:focus-visible {
      outline: 1px solid var(--foundry-ember);
      outline-offset: 1px;
    }
    .btn:disabled { opacity: 0.48; cursor: not-allowed; }
    .btn-primary {
      border-color: var(--foundry-ember);
      background: var(--foundry-ember);
      color: #0B0C0E;
      font-weight: 600;
    }
    .btn-primary:hover {
      background: #FF703D;
      border-color: #FF703D;
    }
    .btn-approve { border-color: var(--foundry-tempered-teal); color: var(--foundry-tempered-teal); }
    .btn-approve:hover { background: rgba(20, 184, 166, 0.14); border-color: var(--foundry-tempered-teal); }
    .btn-danger { border-color: var(--foundry-crimson-halt); color: #F87171; }
    .btn-danger:hover { background: rgba(220, 38, 38, 0.15); border-color: var(--foundry-crimson-halt); }
    .btn-live-active { border-color: var(--foundry-tempered-teal); }
    .banner {
      display: none;
      border: 1px solid var(--foundry-tempered-teal);
      background: var(--foundry-crucible);
      padding: 11px 15px;
      margin-bottom: 16px;
      font-size: 12.5px;
    }
    .banner.visible { display: block; }
    .banner.error { border-color: var(--foundry-crimson-halt); color: #FCA5A5; }
    .workbench-grid {
      display: grid;
      grid-template-columns: 1fr 1.25fr;
      gap: 16px;
      margin-bottom: 16px;
    }
    .panel {
      border: 1px solid var(--foundry-graphite);
      background: var(--foundry-crucible);
      padding: 16px 18px;
      margin-bottom: 16px;
      position: relative;
      min-width: 0;
    }
    .workbench-grid .panel, .grid-top .panel { margin-bottom: 0; }
    .panel-heading {
      font-size: 14px;
      font-weight: 600;
      letter-spacing: -0.01em;
      color: var(--foundry-titanium);
      margin-bottom: 4px;
    }
    .panel-desc {
      font-size: 12px;
      color: var(--foundry-muted);
      margin-bottom: 12px;
    }
    .panel-title {
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--foundry-muted);
      margin-bottom: 10px;
    }
    .form-stack { display: flex; flex-direction: column; gap: 10px; }
    .form-row { display: flex; gap: 8px; flex-wrap: wrap; }
    .field-label { font-size: 11.5px; color: var(--foundry-muted); display: block; margin-bottom: 4px; }
    .field-input, .field-select, .field-textarea {
      width: 100%;
      background: var(--foundry-obsidian);
      border: 1px solid var(--foundry-graphite);
      color: var(--foundry-titanium);
      font-family: inherit;
      font-size: 12.5px;
      padding: 7px 10px;
    }
    .field-textarea { min-height: 66px; resize: vertical; line-height: 1.45; }
    .project-list {
      margin-top: 12px;
      border-top: 1px solid var(--foundry-graphite);
      padding-top: 10px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      max-height: 150px;
      overflow-y: auto;
    }
    .project-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      width: 100%;
      text-align: left;
      background: var(--foundry-obsidian);
      border: 1px solid var(--foundry-graphite);
      color: var(--foundry-titanium);
      padding: 6px 10px;
      cursor: pointer;
      font-size: 12px;
    }
    .project-row:hover { border-color: var(--foundry-stone-border); }
    .project-meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 62%; font-size: 11px; }
    .empty-hint { font-size: 12px; padding: 4px 0; }
    .grid-top {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 16px;
      margin-bottom: 16px;
    }
    .kpi { font-size: 21px; font-weight: 600; letter-spacing: -0.02em; }
    .state-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));
      gap: 8px;
    }
    .stat-cell {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border: 1px solid var(--foundry-graphite);
      padding: 7px 10px;
      font-size: 11.5px;
    }
    .cell-zh { color: var(--foundry-muted); font-size: 11px; }
    .state-zh { color: var(--foundry-muted); font-size: 11px; margin-top: 2px; }
    .branch-tag { color: var(--foundry-tempered-teal); font-size: 11px; margin-top: 2px; }
    .dot {
      display: inline-block;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      margin-right: 7px;
      vertical-align: middle;
    }
    .dot-teal { background: var(--foundry-tempered-teal); }
    .dot-sky { background: var(--foundry-tempered-sky); }
    .dot-ember { background: var(--foundry-ember); }
    .dot-amber { background: var(--foundry-amber-hold); }
    .dot-crimson { background: var(--foundry-crimson-halt); }
    .table-scroll { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; min-width: 680px; }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid var(--foundry-graphite);
      vertical-align: top;
    }
    th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--foundry-muted);
      white-space: nowrap;
    }
    .muted { color: var(--foundry-muted); }
    .ticket-tldr { font-size: 12px; margin-bottom: 8px; color: var(--foundry-titanium); }
    .ticket-controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .note-input {
      background: var(--foundry-obsidian);
      border: 1px solid var(--foundry-graphite);
      color: var(--foundry-titanium);
      font-family: inherit;
      font-size: 12px;
      padding: 5px 8px;
      min-width: 210px;
      flex: 1 1 210px;
    }
    .btn-group { display: flex; flex-wrap: wrap; gap: 6px; }
    .pill { border: 1px solid var(--foundry-graphite); padding: 2px 7px; font-size: 11px; }
    .deliver-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      border: 1px solid var(--foundry-tempered-teal);
      background: rgba(20, 184, 166, 0.07);
      padding: 12px 14px;
      margin-bottom: 12px;
    }
    .commit-box {
      border: 1px solid var(--foundry-graphite);
      background: var(--foundry-obsidian);
      padding: 11px 13px;
      font-size: 12px;
      white-space: pre-wrap;
      margin-bottom: 12px;
      max-height: 220px;
      overflow-y: auto;
    }
    .diff-box {
      border: 1px solid var(--foundry-graphite);
      background: var(--foundry-obsidian);
      padding: 10px 0;
      font-size: 12px;
      max-height: 440px;
      overflow: auto;
    }
    .diff-line { padding: 1px 13px; white-space: pre; }
    .diff-add { background: rgba(20, 184, 166, 0.14); color: #5EEAD4; }
    .diff-del { background: rgba(220, 38, 38, 0.16); color: #FCA5A5; }
    .diff-hunk { color: var(--foundry-tempered-sky); background: rgba(56, 189, 248, 0.08); }
    .diff-file { color: var(--foundry-titanium); font-weight: 600; background: #181C23; margin-top: 4px; }
    body.lang-en .cell-zh, body.lang-en .state-zh { display: none; }
    @media (max-width: 960px) {
      body { padding: 16px; }
      .header-right { align-items: flex-start; width: 100%; }
      .workbench-grid { grid-template-columns: 1fr; }
      .grid-top { grid-template-columns: 1fr; gap: 12px; }
    }
    @media (max-width: 600px) {
      body { padding: 12px; }
      header { padding: 14px; }
      .panel { padding: 14px; }
      .state-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .mono-label { font-size: 10.5px; }
    }
  </style>
</head>
<body data-wb-ts="${String(wbTs)}" data-wb-token="${escapeHtml(wbTok)}">
  <div class="shell">
    <header>
      <div class="brand">
        <svg width="28" height="28" viewBox="0 0 64 64" aria-hidden="true" style="flex-shrink:0">
          <rect width="64" height="64" fill="#0B0C0E" stroke="#262930" stroke-width="2" />
          <polygon points="32,8 38,14 32,20 26,14" fill="#FF5A1F" />
          <polygon points="12,24 52,24 46,34 18,34" fill="#F4F3EF" />
          <rect x="16" y="37" width="32" height="3" fill="#14B8A6" />
          <polygon points="18,43 46,43 50,54 14,54" fill="#F4F3EF" />
        </svg>
        <div>
          <div class="title-row">
            <h1>Open Agentic Foundry</h1>
            <span class="version-pill mono">v${escapeHtml(snapshot.version)}</span>
          </div>
          <div class="subtitle" id="hdr-subtitle">自治智能体 · 机械硬铁律 · 淬火铸软件 — Autonomous Software Factory</div>
        </div>
      </div>
      <div class="header-right">
        <div class="meta-bar mono">
          <span id="meta-audit"><span class="dot ${snapshot.auditChain.valid ? "dot-teal" : "dot-crimson"}"></span>AUDIT_CHAIN: ${snapshot.auditChain.valid ? "VALID" : "HALT"} (${String(snapshot.auditChain.eventCount)})</span>
          <span id="meta-rss">RSS: ${rssMb} MiB</span>
          <span id="meta-uptime">UPTIME: ${String(snapshot.uptimeSeconds)}s</span>
        </div>
        <nav class="nav-bar" aria-label="Console actions and telemetry endpoints">
          <button type="button" id="btn-lang" class="btn">中文 / EN</button>
          <button type="button" id="btn-autorefresh" class="btn btn-live-active"><span class="dot dot-teal" id="live-dot"></span><span id="live-label">LIVE 3s</span></button>
          <button type="button" id="btn-refresh" class="btn">REFRESH</button>
          <a class="nav-link" href="/api/v1/status">STATUS JSON</a>
          <a class="nav-link" href="/metrics">METRICS</a>
          <a class="nav-link" href="/healthz">HEALTHZ</a>
        </nav>
      </div>
    </header>

    <div id="action-banner" class="banner mono" role="status" aria-live="polite"></div>

    <div class="workbench-grid">
      <section class="panel" aria-labelledby="step1-heading">
        <h2 class="panel-heading" id="step1-heading" data-zh="1. 接入本地 Git 项目仓库" data-en="1. Connect Local Git Repository">1. 接入本地 Git 项目仓库</h2>
        <p class="panel-desc" data-zh="填入任意本地 Git 仓库路径，自动识别语言栈并创建安全裸镜像（绝不改动你正在编辑的本地目录）。" data-en="Enter a local Git directory path to auto-detect its stack and sync an isolated mirror without touching your working tree.">填入任意本地 Git 仓库路径，自动识别语言栈并创建安全裸镜像（绝不改动你正在编辑的本地目录）。</p>
        <form id="form-onboard" class="form-stack">
          <div>
            <label class="field-label" for="input-repo-path" data-zh="本地 Git 仓库目录路径（支持 ~/...）" data-en="Local Git Repository Directory Path">本地 Git 仓库目录路径（支持 ~/...）</label>
            <input type="text" id="input-repo-path" class="field-input mono" placeholder="~/Documents/GitHub/my-project" required />
          </div>
          <div class="form-row">
            <input type="text" id="input-project-id" class="field-input mono" style="flex:1 1 160px" placeholder="可选项目 ID (如 my-project)" aria-label="Optional project ID" />
            <button type="submit" id="btn-onboard" class="btn btn-approve" data-zh="接入 / 同步仓库" data-en="Connect &amp; Sync Repo">接入 / 同步仓库</button>
          </div>
        </form>
        <div class="project-list" id="projects-list">${projectListHtml}</div>
      </section>

      <section class="panel" aria-labelledby="step2-heading">
        <h2 class="panel-heading" id="step2-heading" data-zh="2. 派发 AI 研发任务（自动写代码 → 物理验红 → 异构审查）" data-en="2. Dispatch Engineering Task (Code → Revert-to-Red → Orthogonal Review)">2. 派发 AI 研发任务（自动写代码 → 物理验红 → 异构审查）</h2>
        <p class="panel-desc" data-zh="用大白话写清要改什么功能或修什么 Bug。跑完后在下方点【看 Diff · 收货】一键把分支导回原仓库。" data-en="Describe the feature or bugfix. Once verified, inspect the Git diff below and export the branch back to your local repo in one click.">用大白话写清要改什么功能或修什么 Bug。跑完后在下方点【看 Diff · 收货】一键把分支导回原仓库。</p>
        <form id="form-enqueue" class="form-stack">
          <div class="form-row">
            <div style="flex:2 1 220px">
              <label class="field-label" for="select-project" data-zh="目标项目仓库" data-en="Target Project">目标项目仓库</label>
              <select id="select-project" class="field-select mono" required>${projectOptions}</select>
            </div>
            <div style="flex:1 1 130px">
              <label class="field-label" for="select-priority" data-zh="优先级" data-en="Priority">优先级</label>
              <select id="select-priority" class="field-select mono">
                <option value="0">P0 · 紧急优先</option>
                <option value="1" selected>P1 · 高优先级</option>
                <option value="2">P2 · 常规需求</option>
                <option value="3">P3 · 后台优化</option>
              </select>
            </div>
          </div>
          <div>
            <label class="field-label" for="input-task-title"><span data-zh="任务需求描述（建议写明模块与预期行为，280 字内）" data-en="Task Requirement (<= 280 chars)">任务需求描述（建议写明模块与预期行为，280 字内）</span> <span id="char-count" class="mono muted">0 / 280</span></label>
            <textarea id="input-task-title" class="field-textarea" maxlength="280" placeholder="例如：在 src/pricing.mjs 中新增 applyCoupon(amount, off) 函数（确保结果不小于 0），并在 test/pricing.test.mjs 补齐单测" required></textarea>
          </div>
          <div style="display:flex;justify-content:flex-end">
            <button type="submit" id="btn-enqueue" class="btn btn-primary" data-zh="立即派单开工" data-en="Dispatch Task Now">立即派单开工</button>
          </div>
        </form>
      </section>
    </div>

    <div class="panel" id="diff-drawer" style="display:none">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:12px;flex-wrap:wrap">
        <div>
          <h2 class="panel-heading" id="diff-drawer-title">3. 代码变更检阅与一键收货台</h2>
          <div class="subtitle mono" id="diff-drawer-meta"></div>
        </div>
        <button type="button" class="btn" id="btn-close-diff">关闭 / CLOSE</button>
      </div>
      <div id="deliver-bar" class="deliver-bar" style="display:none">
        <div id="deliver-info" style="font-size:12.5px"></div>
        <div class="form-row" style="align-items:center">
          <input type="text" id="input-deliver-branch" class="field-input mono" style="width:240px" aria-label="Export branch name" />
          <button type="button" id="btn-deliver-branch" class="btn btn-approve">一键采纳并导出分支回原仓库</button>
          <button type="button" id="btn-copy-merge" class="btn" style="display:none">复制 git merge 命令</button>
        </div>
      </div>
      <div class="field-label">Commit 审计台账与变更统计 (Commit Audit Ledger &amp; Diff Stat)</div>
      <div id="diff-commit-msg" class="commit-box mono"></div>
      <div class="field-label">Git 代码变更对比 (Unified Diff)</div>
      <div id="diff-patch-box" class="diff-box mono"></div>
    </div>

    <div class="panel">
      <div class="panel-title" data-zh="人工红线审批台 · Open Human Decision Tickets (DecisionGateway)" data-en="Open Human Decision Tickets (DecisionGateway)">人工红线审批台 · Open Human Decision Tickets (DecisionGateway)</div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Ticket ID</th><th>Task ID</th><th>Reason</th><th>Bound SHA</th><th>Expires (UTC)</th><th>Resolution Controls</th></tr></thead>
          <tbody id="tickets-tbody">${ticketRows}</tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title" data-zh="3. 任务流水线进度与收货台 · Recent Control-Plane Tasks" data-en="3. Task Queue &amp; Delivery Bench · Recent Control-Plane Tasks">3. 任务流水线进度与收货台 · Recent Control-Plane Tasks</div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Task ID</th><th>Priority</th><th>State</th><th>Project</th><th>Commit / Branch</th><th>Updated (UTC)</th><th>Title</th><th>Actions</th></tr></thead>
          <tbody id="tasks-tbody">${taskTableRows}</tbody>
        </table>
      </div>
    </div>

    <div class="panel" id="audit-drawer" style="display:none">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:10px;flex-wrap:wrap">
        <div class="panel-title" id="audit-drawer-title" style="margin-bottom:0">Task Audit Ledger Inspector</div>
        <button type="button" class="btn" id="btn-close-audit">CLOSE</button>
      </div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Seq</th><th>Event Type</th><th>Timestamp (UTC)</th><th>Fence</th><th>Event SHA-256</th><th>Payload</th></tr></thead>
          <tbody id="audit-drawer-tbody"></tbody>
        </table>
      </div>
    </div>

    <div class="grid-top">
      <div class="panel">
        <div class="panel-title" data-zh="并发编码槽位 · Light Compute Slots" data-en="Light Compute Slots">并发编码槽位 · Light Compute Slots</div>
        <div class="kpi mono" id="kpi-light">${String(snapshot.slots.light.inUse)} / ${String(snapshot.slots.light.capacity)} <span class="subtitle">(queued: ${String(snapshot.slots.light.queued)})</span></div>
      </div>
      <div class="panel">
        <div class="panel-title" data-zh="独占核验/审查槽 · Heavy Verify Slot" data-en="Heavy Verify Slot">独占核验/审查槽 · Heavy Verify Slot</div>
        <div class="kpi mono" id="kpi-heavy">${String(snapshot.slots.heavy.inUse)} / ${String(snapshot.slots.heavy.capacity)} <span class="subtitle">(queued: ${String(snapshot.slots.heavy.queued)})</span></div>
      </div>
      <div class="panel">
        <div class="panel-title" data-zh="待审批红线单 · Parked Human Tickets" data-en="Parked Human Tickets">待审批红线单 · Parked Human Tickets</div>
        <div class="kpi mono" id="kpi-tickets"><span class="dot ${snapshot.openTickets.length > 0 ? "dot-amber" : "dot-teal"}"></span>${String(snapshot.openTickets.length)}</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title" data-zh="13 状态流水线分布 · 13-State Task Ledger Distribution" data-en="13-State Task Ledger Distribution">13 状态流水线分布 · 13-State Task Ledger Distribution</div>
      <div class="state-grid">${stateRows}</div>
    </div>
  </div>

  <script>
    (() => {
      const STATE_ZH = ${JSON.stringify(STATE_LABEL_ZH)};
      let autoRefresh = true;
      let lang = (typeof localStorage !== "undefined" && localStorage.getItem("foundry_lang")) || "zh";
      let wbTs = Number(document.body.getAttribute("data-wb-ts") || "0");
      let wbToken = document.body.getAttribute("data-wb-token") || "";
      let activeDiffTaskId = "";
      let lastMergeCmd = "";

      const bannerEl = document.getElementById("action-banner");
      const btnAuto = document.getElementById("btn-autorefresh");
      const btnRefresh = document.getElementById("btn-refresh");
      const btnLang = document.getElementById("btn-lang");
      const liveDot = document.getElementById("live-dot");
      const liveLabel = document.getElementById("live-label");
      const selectProject = document.getElementById("select-project");
      const projectsListEl = document.getElementById("projects-list");
      const taskTitleInput = document.getElementById("input-task-title");
      const charCountEl = document.getElementById("char-count");

      function applyLang() {
        document.body.classList.toggle("lang-en", lang === "en");
        if (btnLang) btnLang.textContent = lang === "zh" ? "语言: 中文" : "LANG: EN";
        document.querySelectorAll("[data-zh]").forEach((el) => {
          const val = el.getAttribute(lang === "zh" ? "data-zh" : "data-en");
          if (val) el.textContent = val;
        });
      }
      applyLang();

      if (btnLang) {
        btnLang.addEventListener("click", () => {
          lang = lang === "zh" ? "en" : "zh";
          try { localStorage.setItem("foundry_lang", lang); } catch {}
          applyLang();
        });
      }

      if (taskTitleInput && charCountEl) {
        taskTitleInput.addEventListener("input", () => {
          charCountEl.textContent = String(taskTitleInput.value.length) + " / 280";
        });
      }

      function esc(s) {
        return String(s ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function dotForState(st) {
        if (st === "COMPLETED" || st === "MERGED" || st === "READY_TO_MERGE") return "dot-teal";
        if (st === "SOAKING") return "dot-sky";
        if (st === "AWAITING_HUMAN") return "dot-amber";
        if (st === "FAILED") return "dot-crimson";
        return "dot-ember";
      }

      function fmtUtc(iso) {
        if (!iso || iso.length < 19) return String(iso ?? "");
        return iso.slice(0, 10) + " " + iso.slice(11, 19) + "Z";
      }

      function showBanner(text, isError) {
        if (!bannerEl) return;
        bannerEl.textContent = text;
        bannerEl.className = "banner mono visible" + (isError ? " error" : "");
      }

      function isUserEditingForm() {
        const active = document.activeElement;
        if (!active) return false;
        const tag = active.tagName;
        return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      }

      function syncProjectsUi(projects, preferProjectId) {
        if (!Array.isArray(projects)) return;
        if (projectsListEl) {
          projectsListEl.innerHTML = projects.length === 0
            ? '<div class="muted empty-hint">暂未接入项目仓库。在上方填入任意本地 Git 项目目录即可一键接入。</div>'
            : projects.map((p) =>
                '<button type="button" class="project-row" data-select-project="' + esc(p.id) + '" title="' + esc(p.sourceRepoPath || p.repo) + '">' +
                '<span class="mono project-id"><span class="dot dot-teal"></span>' + esc(p.id) + "</span>" +
                '<span class="mono muted project-meta">' + esc(p.language) + " · " + esc(p.sourceRepoPath || p.repo) + "</span></button>"
              ).join("");
        }
        if (selectProject instanceof HTMLSelectElement) {
          const prevVal = preferProjectId || selectProject.value;
          selectProject.innerHTML = projects.length === 0
            ? '<option value="">-- 请先在左侧第 1 步接入一个本地 Git 仓库 --</option>'
            : projects.map((p) =>
                '<option value="' + esc(p.id) + '">' + esc(p.id) + " (" + esc(p.language) + " · " + esc(p.defaultBranch) + ")</option>"
              ).join("");
          if (prevVal && projects.some((p) => p.id === prevVal)) {
            selectProject.value = prevVal;
          }
        }
      }

      function renderTickets(openTickets) {
        if (!openTickets || openTickets.length === 0) {
          return '<tr><td colspan="6" class="muted">' +
            (lang === "zh" ? "当前无挂起审批单 — 流水线全自动畅通运行中 (0 open DecisionTickets)." : "0 open human DecisionTickets — pipeline running unblocked.") +
            "</td></tr>";
        }
        return openTickets.map((tk) => {
          const btns = (tk.options || []).map((opt) => {
            const cls = opt.effect === "ABORT_TASK" ? "btn btn-danger" : "btn btn-approve";
            if (!opt.actionToken || !opt.timestampSec) {
              return '<span class="pill mono">' + esc(opt.label) + "</span>";
            }
            return '<button type="button" class="' + cls + '" data-decide-btn="1"' +
              ' data-ticket-id="' + esc(tk.id) + '"' +
              ' data-option-id="' + esc(opt.id) + '"' +
              ' data-sha="' + esc(tk.baseHeadSha) + '"' +
              ' data-ts="' + String(opt.timestampSec) + '"' +
              ' data-token="' + esc(opt.actionToken) + '"' +
              ' title="' + esc(opt.description) + '">' + esc(opt.label) + "</button>";
          }).join("");
          const firstOpt = (tk.options || []).find((o) => o.effect !== "ABORT_TASK") || (tk.options || [])[0];
          const cli = firstOpt
            ? "foundry decide " + tk.id + " --option " + firstOpt.id + " --sha " + tk.baseHeadSha
            : "foundry status --task " + tk.taskId;
          return '<tr data-ticket-row="' + esc(tk.id) + '">' +
            '<td class="mono">' + esc(tk.id) + "</td>" +
            '<td class="mono">' + esc(tk.taskId) + "</td>" +
            '<td class="mono"><span class="dot dot-amber"></span>' + esc(tk.reason) + "</td>" +
            '<td class="mono">' + esc(String(tk.baseHeadSha || "").slice(0, 12)) + "</td>" +
            '<td class="mono">' + esc(fmtUtc(tk.expiresAt)) + "</td>" +
            "<td>" +
              '<div class="ticket-tldr">' + esc(tk.tldr) + "</div>" +
              '<div class="ticket-controls">' +
                '<input type="text" class="note-input" data-note-for="' + esc(tk.id) + '" placeholder="可选：填写审批备注..." aria-label="Guidance note for ' + esc(tk.id) + '" />' +
                '<div class="btn-group">' + btns +
                  '<button type="button" class="btn" data-copy-cli="' + esc(cli) + '">' + (lang === "zh" ? "复制 CLI" : "Copy CLI") + "</button>" +
                "</div>" +
              "</div>" +
            "</td></tr>";
        }).join("");
      }

      function renderTasks(recentTasks) {
        if (!recentTasks || recentTasks.length === 0) {
          return '<tr><td colspan="8" class="muted">' +
            (lang === "zh" ? "暂无研发任务记录。在上方【第 2 步】输入一句话需求即可派单开工。" : "No tasks recorded yet. Dispatch a task above to start.") +
            "</td></tr>";
        }
        return recentTasks.map((t) => {
          const sha = String(t.mergedSha || t.reviewedSha || t.candidateSha || "").slice(0, 8) || "—";
          const isReady = t.state === "READY_TO_MERGE" || t.state === "SOAKING" || t.state === "COMPLETED";
          const diffCls = isReady ? "btn btn-approve" : "btn";
          const diffLabel = t.state === "READY_TO_MERGE"
            ? (lang === "zh" ? "看 Diff · 收货" : "DIFF & DELIVER")
            : (lang === "zh" ? "查看 Diff" : "DIFF");
          const auditLabel = lang === "zh" ? "审计链" : "AUDIT";
          const branchTag = t.branchName ? '<div class="mono branch-tag">' + esc(t.branchName) + "</div>" : "";
          const zhText = STATE_ZH[t.state] || "";
          return "<tr>" +
            '<td class="mono">' + esc(t.id) + "</td>" +
            '<td class="mono">P' + String(t.priority) + "</td>" +
            '<td><span class="dot ' + dotForState(t.state) + '"></span><span class="mono">' + esc(t.state) + "</span>" +
              '<div class="state-zh">' + esc(zhText) + "</div></td>" +
            "<td>" + esc(t.projectId) + "</td>" +
            '<td class="mono">' + esc(sha) + branchTag + "</td>" +
            '<td class="mono muted">' + esc(fmtUtc(t.updatedAt)) + "</td>" +
            "<td>" + esc(t.title) + "</td>" +
            '<td><div class="btn-group">' +
              '<button type="button" class="' + diffCls + '" data-diff-task="' + esc(t.id) + '">' + diffLabel + "</button>" +
              '<button type="button" class="btn" data-inspect-task="' + esc(t.id) + '">' + auditLabel + "</button>" +
            "</div></td></tr>";
        }).join("");
      }

      function formatUnifiedDiffHtml(patchText) {
        if (!patchText || patchText.trim().length === 0) {
          return '<div class="diff-line muted">' + (lang === "zh" ? "暂无代码变更 (No diff lines yet — agent may still be reading files)." : "No diff lines yet.") + "</div>";
        }
        return patchText.split("\\n").map((line) => {
          let cls = "diff-line";
          if (line.startsWith("diff --git ") || line.startsWith("+++ ") || line.startsWith("--- ")) cls += " diff-file";
          else if (line.startsWith("@@")) cls += " diff-hunk";
          else if (line.startsWith("+")) cls += " diff-add";
          else if (line.startsWith("-")) cls += " diff-del";
          return '<div class="' + cls + '">' + esc(line) + "</div>";
        }).join("");
      }

      async function openDiffDrawer(taskId) {
        activeDiffTaskId = taskId;
        const drawer = document.getElementById("diff-drawer");
        const titleEl = document.getElementById("diff-drawer-title");
        const metaEl = document.getElementById("diff-drawer-meta");
        const commitEl = document.getElementById("diff-commit-msg");
        const patchEl = document.getElementById("diff-patch-box");
        const deliverBar = document.getElementById("deliver-bar");
        const deliverInfo = document.getElementById("deliver-info");
        const branchInput = document.getElementById("input-deliver-branch");
        const btnDeliver = document.getElementById("btn-deliver-branch");
        const btnCopyMerge = document.getElementById("btn-copy-merge");

        try {
          const resp = await fetch("/api/v1/tasks/" + encodeURIComponent(taskId) + "/diff", { cache: "no-store" });
          const data = await resp.json();
          if (!resp.ok) {
            showBanner("[HALT] " + String(data.error || "Unable to inspect task diff"), true);
            return;
          }

          if (titleEl) {
            titleEl.textContent = (lang === "zh" ? "3. 代码变更检阅与收货台 — " : "3. Code Diff & Delivery — ") +
              data.taskId + " [" + data.state + "]";
          }
          if (metaEl) {
            metaEl.textContent = "Project: " + data.projectId +
              (data.headSha ? " · Commit: " + String(data.headSha).slice(0, 12) : "") +
              (data.sourceRepoPath ? " · Repo: " + data.sourceRepoPath : "");
          }
          if (commitEl) {
            commitEl.textContent = [data.commitMessage || "(No commit yet)", data.diffStat ? "\\n---\\n" + data.diffStat : ""].join("").trim();
          }
          if (patchEl) {
            patchEl.innerHTML = formatUnifiedDiffHtml(data.patchText || "");
          }

          if (deliverBar && deliverInfo && branchInput instanceof HTMLInputElement && btnDeliver && btnCopyMerge) {
            if (data.exportedBranch && data.sourceRepoPath) {
              deliverBar.style.display = "flex";
              branchInput.value = data.exportedBranch;
              lastMergeCmd = 'cd "' + data.sourceRepoPath + '" && git merge ' + data.exportedBranch;
              deliverInfo.textContent = (lang === "zh"
                ? "已成功交付至原仓库本地分支: " + data.exportedBranch + "（可直接复制右侧命令合入当前分支）"
                : "Delivered to local repository branch: " + data.exportedBranch);
              btnDeliver.textContent = lang === "zh" ? "重新同步分支" : "Re-export Branch";
              btnCopyMerge.style.display = "inline-flex";
            } else if (data.canDeliverToSourceRepo) {
              deliverBar.style.display = "flex";
              branchInput.value = "foundry/" + data.taskId;
              deliverInfo.textContent = lang === "zh"
                ? "机械验红与异构审查已全部通过！点击右侧按钮即可将该分支无损导出至你的原仓库（不污染你当前正在编辑的文件）。"
                : "All mechanical gates & orthogonal review passed! Export this verified branch directly into your local repository.";
              btnDeliver.textContent = lang === "zh" ? "一键采纳并导出分支回原仓库" : "Deliver Branch to Local Repo";
              btnCopyMerge.style.display = "none";
            } else {
              deliverBar.style.display = "none";
            }
          }

          if (drawer) {
            drawer.style.display = "block";
            drawer.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        } catch (err) {
          showBanner("[HALT] Failed loading diff: " + String(err), true);
        }
      }

      async function refreshState(force) {
        if (!force && isUserEditingForm()) return;
        try {
          const res = await fetch("/api/v1/dashboard/state", { cache: "no-store" });
          if (!res.ok) return;
          const snap = await res.json();
          if (snap.workbenchSession) {
            wbTs = Number(snap.workbenchSession.timestampSec || 0);
            wbToken = String(snap.workbenchSession.token || "");
          }

          const rssMb = (Number(snap.rssBytes || 0) / (1024 * 1024)).toFixed(1);
          const auditEl = document.getElementById("meta-audit");
          if (auditEl && snap.auditChain) {
            auditEl.innerHTML = '<span class="dot ' + (snap.auditChain.valid ? "dot-teal" : "dot-crimson") + '"></span>AUDIT_CHAIN: ' +
              (snap.auditChain.valid ? "VALID" : "HALT") + " (" + String(snap.auditChain.eventCount) + ")";
          }
          const rssEl = document.getElementById("meta-rss");
          if (rssEl) rssEl.textContent = "RSS: " + rssMb + " MiB";
          const upEl = document.getElementById("meta-uptime");
          if (upEl) upEl.textContent = "UPTIME: " + String(snap.uptimeSeconds) + "s";

          if (Array.isArray(snap.projects)) {
            syncProjectsUi(snap.projects);
          }

          const lightEl = document.getElementById("kpi-light");
          if (lightEl && snap.slots) {
            lightEl.innerHTML = String(snap.slots.light.inUse) + " / " + String(snap.slots.light.capacity) +
              ' <span class="subtitle">(queued: ' + String(snap.slots.light.queued) + ")</span>";
          }
          const heavyEl = document.getElementById("kpi-heavy");
          if (heavyEl && snap.slots) {
            heavyEl.innerHTML = String(snap.slots.heavy.inUse) + " / " + String(snap.slots.heavy.capacity) +
              ' <span class="subtitle">(queued: ' + String(snap.slots.heavy.queued) + ")</span>";
          }
          const tktKpi = document.getElementById("kpi-tickets");
          if (tktKpi && Array.isArray(snap.openTickets)) {
            tktKpi.innerHTML = '<span class="dot ' + (snap.openTickets.length > 0 ? "dot-amber" : "dot-teal") + '"></span>' +
              String(snap.openTickets.length);
          }

          if (snap.tasksByState) {
            for (const [st, cnt] of Object.entries(snap.tasksByState)) {
              const cell = document.querySelector('[data-state-count="' + st + '"]');
              if (cell) cell.textContent = String(cnt);
            }
          }

          const tktTbody = document.getElementById("tickets-tbody");
          if (tktTbody && Array.isArray(snap.openTickets)) {
            tktTbody.innerHTML = renderTickets(snap.openTickets);
          }
          const taskTbody = document.getElementById("tasks-tbody");
          if (taskTbody && Array.isArray(snap.recentTasks)) {
            taskTbody.innerHTML = renderTasks(snap.recentTasks);
          }
        } catch {
          // Transient poll errors do not disrupt operator view.
        }
      }

      const formOnboard = document.getElementById("form-onboard");
      if (formOnboard) {
        formOnboard.addEventListener("submit", async (ev) => {
          ev.preventDefault();
          const repoInput = document.getElementById("input-repo-path");
          const projIdInput = document.getElementById("input-project-id");
          const btn = document.getElementById("btn-onboard");
          if (!(repoInput instanceof HTMLInputElement)) return;
          const repoPath = repoInput.value.trim();
          if (!repoPath) return;
          const projectId = projIdInput instanceof HTMLInputElement ? projIdInput.value.trim() : "";

          if (btn) btn.setAttribute("disabled", "disabled");
          try {
            const resp = await fetch("/api/v1/workbench/projects", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-foundry-timestamp": String(wbTs),
                "x-foundry-workbench-token": wbToken,
              },
              body: JSON.stringify({
                repo_path: repoPath,
                project_id: projectId || undefined,
              }),
            });
            const data = await resp.json();
            if (!resp.ok) {
              showBanner("[HALT] " + String(data.code || resp.status) + ": " + String(data.error || "Onboard failed"), true);
              return;
            }
            const p = data.project;
            showBanner(
              "[OK] " + (lang === "zh" ? "已成功接入项目仓库: " : "Connected repository: ") +
                p.projectId + " (" + p.language + " · " + p.sourceRepoPath + ")",
              false,
            );
            repoInput.value = "";
            if (projIdInput instanceof HTMLInputElement) projIdInput.value = "";
            await refreshState(true);
            if (selectProject instanceof HTMLSelectElement) {
              selectProject.value = p.projectId;
            }
          } catch (err) {
            showBanner("[HALT] " + String(err), true);
          } finally {
            if (btn) btn.removeAttribute("disabled");
          }
        });
      }

      const formEnqueue = document.getElementById("form-enqueue");
      if (formEnqueue) {
        formEnqueue.addEventListener("submit", async (ev) => {
          ev.preventDefault();
          if (!(selectProject instanceof HTMLSelectElement) || !(taskTitleInput instanceof HTMLTextAreaElement)) return;
          const prioSelect = document.getElementById("select-priority");
          const btn = document.getElementById("btn-enqueue");
          const projectId = selectProject.value.trim();
          const title = taskTitleInput.value.trim();
          const priority = prioSelect instanceof HTMLSelectElement ? Number(prioSelect.value) : 1;
          if (!projectId || !title) {
            showBanner("[HALT] 请先选择目标项目并填写任务需求描述 (Select project and enter task requirement)", true);
            return;
          }

          if (btn) btn.setAttribute("disabled", "disabled");
          try {
            const resp = await fetch("/api/v1/workbench/tasks", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-foundry-timestamp": String(wbTs),
                "x-foundry-workbench-token": wbToken,
              },
              body: JSON.stringify({ project_id: projectId, title, priority }),
            });
            const data = await resp.json();
            if (!resp.ok) {
              showBanner("[HALT] " + String(data.code || resp.status) + ": " + String(data.error || "Enqueue failed"), true);
              return;
            }
            showBanner(
              "[OK] " + (lang === "zh" ? "已派单开工: " : "Dispatched task: ") +
                data.task.id + " (P" + String(data.task.priority) + " -> " + data.task.project_id + ") — 正在自动拉起隔离沙箱执行...",
              false,
            );
            taskTitleInput.value = "";
            if (charCountEl) charCountEl.textContent = "0 / 280";
            await refreshState(true);
          } catch (err) {
            showBanner("[HALT] " + String(err), true);
          } finally {
            if (btn) btn.removeAttribute("disabled");
          }
        });
      }

      if (btnAuto) {
        btnAuto.addEventListener("click", () => {
          autoRefresh = !autoRefresh;
          btnAuto.classList.toggle("btn-live-active", autoRefresh);
          if (liveDot) liveDot.className = "dot " + (autoRefresh ? "dot-teal" : "dot-amber");
          if (liveLabel) liveLabel.textContent = autoRefresh ? "LIVE 3s" : "PAUSED";
        });
      }

      if (btnRefresh) {
        btnRefresh.addEventListener("click", () => {
          void refreshState(true);
        });
      }

      const diffDrawer = document.getElementById("diff-drawer");
      const btnCloseDiff = document.getElementById("btn-close-diff");
      if (btnCloseDiff && diffDrawer) {
        btnCloseDiff.addEventListener("click", () => {
          diffDrawer.style.display = "none";
          activeDiffTaskId = "";
        });
      }

      const btnDeliverBranch = document.getElementById("btn-deliver-branch");
      if (btnDeliverBranch) {
        btnDeliverBranch.addEventListener("click", async () => {
          if (!activeDiffTaskId) return;
          const branchInput = document.getElementById("input-deliver-branch");
          const branchName = branchInput instanceof HTMLInputElement ? branchInput.value.trim() : "";
          btnDeliverBranch.setAttribute("disabled", "disabled");
          try {
            const resp = await fetch("/api/v1/workbench/tasks/" + encodeURIComponent(activeDiffTaskId) + "/deliver", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-foundry-timestamp": String(wbTs),
                "x-foundry-workbench-token": wbToken,
              },
              body: JSON.stringify({ branch_name: branchName || undefined }),
            });
            const data = await resp.json();
            if (!resp.ok) {
              showBanner("[HALT] " + String(data.code || resp.status) + ": " + String(data.error || "Deliver failed"), true);
              return;
            }
            lastMergeCmd = 'cd "' + data.sourceRepoPath + '" && git merge ' + data.exportedBranch;
            showBanner(
              "[OK] 已成功交付回原仓库分支 " + data.exportedBranch + " (" + String(data.commitSha).slice(0, 8) + ")！合入命令: " + lastMergeCmd,
              false,
            );
            await refreshState(true);
            await openDiffDrawer(activeDiffTaskId);
          } catch (err) {
            showBanner("[HALT] " + String(err), true);
          } finally {
            btnDeliverBranch.removeAttribute("disabled");
          }
        });
      }

      const btnCopyMerge = document.getElementById("btn-copy-merge");
      if (btnCopyMerge) {
        btnCopyMerge.addEventListener("click", async () => {
          if (!lastMergeCmd) return;
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(lastMergeCmd);
          }
          showBanner("[OK] 已复制合入命令: " + lastMergeCmd, false);
        });
      }

      const auditDrawer = document.getElementById("audit-drawer");
      const auditDrawerTitle = document.getElementById("audit-drawer-title");
      const auditDrawerTbody = document.getElementById("audit-drawer-tbody");
      const btnCloseAudit = document.getElementById("btn-close-audit");

      if (btnCloseAudit && auditDrawer) {
        btnCloseAudit.addEventListener("click", () => {
          auditDrawer.style.display = "none";
        });
      }

      document.addEventListener("click", async (ev) => {
        const rawTarget = ev.target;
        if (!(rawTarget instanceof HTMLElement)) return;
        const btnEl = rawTarget.closest("button");
        const target = btnEl || rawTarget;

        const pickProj = target.getAttribute("data-select-project");
        if (pickProj && selectProject instanceof HTMLSelectElement) {
          selectProject.value = pickProj;
          if (taskTitleInput instanceof HTMLElement) taskTitleInput.focus();
          return;
        }

        const diffTaskId = target.getAttribute("data-diff-task");
        if (diffTaskId) {
          await openDiffDrawer(diffTaskId);
          return;
        }

        const inspectTaskId = target.getAttribute("data-inspect-task");
        if (inspectTaskId && auditDrawer && auditDrawerTbody && auditDrawerTitle) {
          try {
            const resp = await fetch("/api/v1/tasks/" + encodeURIComponent(inspectTaskId) + "/audit", { cache: "no-store" });
            if (!resp.ok) {
              showBanner("[HALT] Unable to load audit trail for " + inspectTaskId, true);
              return;
            }
            const data = await resp.json();
            auditDrawerTitle.textContent = "Task Audit Ledger Inspector — " + inspectTaskId + " [" + String(data.task?.state || "") + "]";
            const events = Array.isArray(data.auditEvents) ? data.auditEvents : [];
            auditDrawerTbody.innerHTML = events.length === 0
              ? '<tr><td colspan="6" class="muted">No audit events recorded.</td></tr>'
              : events.map((e) =>
                  "<tr>" +
                  '<td class="mono">' + String(e.seq ?? "") + "</td>" +
                  '<td class="mono">' + esc(e.eventType) + "</td>" +
                  '<td class="mono muted">' + esc(fmtUtc(e.createdAt)) + "</td>" +
                  '<td class="mono">' + esc(e.fencingToken ?? "—") + "</td>" +
                  '<td class="mono">' + esc(String(e.eventHash || "").slice(0, 12)) + "</td>" +
                  '<td class="mono">' + esc(JSON.stringify(e.payload || {})) + "</td></tr>"
                ).join("");
            auditDrawer.style.display = "block";
            auditDrawer.scrollIntoView({ behavior: "smooth", block: "nearest" });
          } catch (err) {
            showBanner("[HALT] Failed loading task audit: " + String(err), true);
          }
          return;
        }

        const copyCmd = target.getAttribute("data-copy-cli");
        if (copyCmd) {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(copyCmd);
          }
          showBanner("[OK] Copied CLI command: " + copyCmd, false);
          return;
        }

        if (target.getAttribute("data-decide-btn") === "1") {
          const ticketId = target.getAttribute("data-ticket-id") || "";
          const optionId = target.getAttribute("data-option-id") || "";
          const sha = target.getAttribute("data-sha") || "";
          const ts = Number(target.getAttribute("data-ts") || "0");
          const token = target.getAttribute("data-token") || "";
          const noteInput = document.querySelector('[data-note-for="' + ticketId + '"]');
          const note = noteInput instanceof HTMLInputElement ? noteInput.value.trim() : "";

          target.setAttribute("disabled", "disabled");
          try {
            const resp = await fetch("/api/v1/dashboard/decide", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                ticket_id: ticketId,
                selected_option_id: optionId,
                reviewed_head_sha: sha,
                timestamp_sec: ts,
                action_token: token,
                guidance_note: note || undefined,
              }),
            });
            const payload = await resp.json();
            if (!resp.ok) {
              showBanner("[HALT] " + String(payload.code || resp.status) + ": " + String(payload.error || "Decision rejected"), true);
              target.removeAttribute("disabled");
              return;
            }
            showBanner(
              "[OK] Resolved " + ticketId + " (" + optionId + ") -> task " +
                String(payload.task?.id || "") + " transitioned to " + String(payload.task?.state || "resumed"),
              false,
            );
            await refreshState(true);
          } catch (err) {
            showBanner("[HALT] Network error submitting decision: " + String(err), true);
            target.removeAttribute("disabled");
          }
        }
      });

      setInterval(() => {
        if (autoRefresh) {
          void refreshState(false);
        }
      }, 3000);
    })();
  </script>
</body>
</html>`;
}
