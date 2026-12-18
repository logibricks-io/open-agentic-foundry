import { TASK_STATES, type TaskState } from "@foundry/contracts";
import type { FoundryStateStore } from "@foundry/state-store";
import type { DecisionHmacSigner } from "./crypto.js";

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
  candidateSha: string | null;
  mergedSha: string | null;
  updatedAt: string;
}

export interface ControlPlaneStatusSnapshot {
  version: string;
  generatedAt: string;
  uptimeSeconds: number;
  rssBytes: number;
  heapUsedBytes: number;
  tasksByState: Record<TaskState, number>;
  recentTasks: readonly DashboardRecentTaskView[];
  openTickets: readonly DashboardOpenTicketView[];
  slots: SlotUsageTelemetry;
  auditChain: {
    valid: boolean;
    eventCount: number;
  };
}

export function buildControlPlaneStatusSnapshot(input: {
  stateStore: FoundryStateStore;
  slots?: SlotUsageTelemetry;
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
        candidateSha: t.candidate_sha,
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
    tasksByState,
    recentTasks: allTasks.slice(0, 25),
    openTickets,
    slots,
    auditChain: {
      valid: audit.valid,
      eventCount: audit.eventCount,
    },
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
  if (state === "COMPLETED" || state === "MERGED") return "dot-teal";
  if (state === "SOAKING") return "dot-sky";
  if (state === "AWAITING_HUMAN") return "dot-amber";
  if (state === "FAILED") return "dot-crimson";
  return "dot-ember";
}

function formatUtcTimestamp(iso: string): string {
  if (!iso || iso.length < 19) return iso;
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}Z`;
}

function renderTicketRowsHtml(openTickets: readonly DashboardOpenTicketView[]): string {
  if (openTickets.length === 0) {
    return `<tr><td colspan="6" class="muted">0 open human DecisionTickets — pipeline running unblocked.</td></tr>`;
  }
  return openTickets
    .map((tk) => {
      const buttonsHtml = tk.options
        .map((opt) => {
          const btnClass =
            opt.effect === "ABORT_TASK"
              ? "btn btn-danger"
              : "btn btn-approve";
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
            <input type="text" class="note-input" data-note-for="${escapeHtml(tk.id)}" placeholder="Optional audit guidance note..." aria-label="Guidance note for ${escapeHtml(tk.id)}" />
            <div class="btn-group">
              ${buttonsHtml}
              <button type="button" class="btn" data-copy-cli="${escapeHtml(cliCmd)}">Copy CLI</button>
            </div>
          </div>
        </td>
      </tr>`;
    })
    .join("");
}

function renderTaskRowsHtml(recentTasks: readonly DashboardRecentTaskView[]): string {
  if (recentTasks.length === 0) {
    return `<tr><td colspan="8" class="muted">No tasks recorded in SQLite WAL ledger.</td></tr>`;
  }
  return recentTasks
    .map((t) => {
      const sha = (t.mergedSha ?? t.candidateSha ?? "").slice(0, 8) || "—";
      return `<tr>
        <td class="mono">${escapeHtml(t.id)}</td>
        <td class="mono">P${String(t.priority)}</td>
        <td><span class="dot ${dotColorClassForState(t.state)}"></span><span class="mono">${t.state}</span></td>
        <td>${escapeHtml(t.projectId)}</td>
        <td class="mono">${escapeHtml(sha)}</td>
        <td class="mono muted">${escapeHtml(formatUtcTimestamp(t.updatedAt))}</td>
        <td>${escapeHtml(t.title)}</td>
        <td><button type="button" class="btn" data-inspect-task="${escapeHtml(t.id)}">AUDIT</button></td>
      </tr>`;
    })
    .join("");
}

/**
 * Renders the self-contained Swiss-Industrial Foundry Control-Plane Dashboard (`brand/BRAND_GUIDELINES.md`).
 * Zero AI-purple gradients, zero emojis, 1px drafting borders, corner registration ticks, live 3s auto-refresh,
 * responsive mobile breakpoints, and server-pre-signed human-in-the-loop DecisionTicket controls.
 */
export function renderDashboardHtml(snapshot: ControlPlaneStatusSnapshot): string {
  const rssMb = (snapshot.rssBytes / (1024 * 1024)).toFixed(1);
  const stateRows = TASK_STATES.map(
    (st) =>
      `<div class="stat-cell" data-state-cell="${st}"><span><span class="dot ${dotColorClassForState(st)}"></span><span class="mono-label">${st}</span></span><span class="num" data-state-count="${st}">${String(snapshot.tasksByState[st] ?? 0)}</span></div>`,
  ).join("");

  const taskTableRows = renderTaskRowsHtml(snapshot.recentTasks);
  const ticketRows = renderTicketRowsHtml(snapshot.openTickets);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Open Agentic Foundry — Control-Plane Console</title>
  <style>
    :root {
      --foundry-obsidian: #0B0C0E;
      --foundry-crucible: #14171C;
      --foundry-graphite: #262930;
      --foundry-titanium: #F4F3EF;
      --foundry-stone-border: #D5D2C8;
      --foundry-ember: #FF5A1F;
      --foundry-tempered-teal: #14B8A6;
      --foundry-tempered-sky: #38BDF8;
      --foundry-amber-hold: #D97706;
      --foundry-crimson-halt: #DC2626;
      --foundry-muted: #9CA3AF;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { max-width: 100%; overflow-x: hidden; }
    body {
      background: var(--foundry-obsidian);
      color: var(--foundry-titanium);
      font-family: "Geist", "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-variant-numeric: tabular-nums;
      line-height: 1.45;
      padding: 24px 28px;
    }
    .shell { max-width: 1280px; margin: 0 auto; }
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
    .nav-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .mono, .mono-label, .num {
      font-family: "Geist Mono", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }
    .btn, .nav-link {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      border: 1px solid var(--foundry-graphite);
      background: var(--foundry-obsidian);
      color: var(--foundry-titanium);
      font-family: "Geist Mono", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      padding: 5px 10px;
      text-decoration: none;
      cursor: pointer;
      transition: border-color 120ms ease, background 120ms ease;
    }
    .btn:hover, .nav-link:hover {
      border-color: var(--foundry-stone-border);
      background: #1B1F27;
    }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-approve { border-color: var(--foundry-tempered-teal); color: var(--foundry-tempered-teal); }
    .btn-approve:hover { background: rgba(20, 184, 166, 0.12); border-color: var(--foundry-tempered-teal); }
    .btn-danger { border-color: var(--foundry-crimson-halt); color: #F87171; }
    .btn-danger:hover { background: rgba(220, 38, 38, 0.14); border-color: var(--foundry-crimson-halt); }
    .btn-live-active { border-color: var(--foundry-tempered-teal); }
    .banner {
      display: none;
      border: 1px solid var(--foundry-tempered-teal);
      background: var(--foundry-crucible);
      padding: 10px 14px;
      margin-bottom: 16px;
      font-size: 12px;
    }
    .banner.visible { display: block; }
    .banner.error { border-color: var(--foundry-crimson-halt); color: #FCA5A5; }
    .grid-top {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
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
    .grid-top .panel { margin-bottom: 0; }
    .panel-title {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--foundry-muted);
      margin-bottom: 10px;
    }
    .kpi { font-size: 22px; font-weight: 600; letter-spacing: -0.02em; }
    .state-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(168px, 1fr));
      gap: 8px;
    }
    .stat-cell {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border: 1px solid var(--foundry-graphite);
      padding: 7px 10px;
      font-size: 12px;
    }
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
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; min-width: 640px; }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid var(--foundry-graphite);
      vertical-align: top;
    }
    th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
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
    .note-input:focus { outline: none; border-color: var(--foundry-stone-border); }
    .btn-group { display: flex; flex-wrap: wrap; gap: 6px; }
    .pill {
      border: 1px solid var(--foundry-graphite);
      padding: 2px 7px;
      font-size: 11px;
    }
    @media (max-width: 900px) {
      body { padding: 16px; }
      .header-right { align-items: flex-start; width: 100%; }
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
<body>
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
          <div class="subtitle">Autonomous Agents. Mechanical Laws. Tempered Software.</div>
        </div>
      </div>
      <div class="header-right">
        <div class="meta-bar mono">
          <span id="meta-audit"><span class="dot ${snapshot.auditChain.valid ? "dot-teal" : "dot-crimson"}"></span>AUDIT_CHAIN: ${snapshot.auditChain.valid ? "VALID" : "HALT"} (${String(snapshot.auditChain.eventCount)})</span>
          <span id="meta-rss">RSS: ${rssMb} MiB</span>
          <span id="meta-uptime">UPTIME: ${String(snapshot.uptimeSeconds)}s</span>
        </div>
        <nav class="nav-bar" aria-label="Console actions and telemetry endpoints">
          <button type="button" id="btn-autorefresh" class="btn btn-live-active"><span class="dot dot-teal" id="live-dot"></span><span id="live-label">LIVE 3s</span></button>
          <button type="button" id="btn-refresh" class="btn">REFRESH</button>
          <a class="nav-link" href="/api/v1/status">STATUS JSON</a>
          <a class="nav-link" href="/metrics">METRICS</a>
          <a class="nav-link" href="/healthz">HEALTHZ</a>
        </nav>
      </div>
    </header>

    <div id="action-banner" class="banner mono" role="status" aria-live="polite"></div>

    <div class="grid-top">
      <div class="panel">
        <div class="panel-title">Light Compute Slots</div>
        <div class="kpi mono" id="kpi-light">${String(snapshot.slots.light.inUse)} / ${String(snapshot.slots.light.capacity)} <span class="subtitle">(queued: ${String(snapshot.slots.light.queued)})</span></div>
      </div>
      <div class="panel">
        <div class="panel-title">Heavy Verify Slot</div>
        <div class="kpi mono" id="kpi-heavy">${String(snapshot.slots.heavy.inUse)} / ${String(snapshot.slots.heavy.capacity)} <span class="subtitle">(queued: ${String(snapshot.slots.heavy.queued)})</span></div>
      </div>
      <div class="panel">
        <div class="panel-title">Parked Human Tickets</div>
        <div class="kpi mono" id="kpi-tickets"><span class="dot ${snapshot.openTickets.length > 0 ? "dot-amber" : "dot-teal"}"></span>${String(snapshot.openTickets.length)}</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">13-State Task Ledger Distribution</div>
      <div class="state-grid">${stateRows}</div>
    </div>

    <div class="panel">
      <div class="panel-title">Open Human Decision Tickets (DecisionGateway)</div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Ticket ID</th><th>Task ID</th><th>Reason</th><th>Bound SHA</th><th>Expires (UTC)</th><th>Resolution Controls</th></tr></thead>
          <tbody id="tickets-tbody">${ticketRows}</tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">Recent Control-Plane Tasks</div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Task ID</th><th>Priority</th><th>State</th><th>Project</th><th>Commit</th><th>Updated (UTC)</th><th>Title</th><th>Ledger</th></tr></thead>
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
  </div>

  <script>
    (() => {
      let autoRefresh = true;
      const bannerEl = document.getElementById("action-banner");
      const btnAuto = document.getElementById("btn-autorefresh");
      const btnRefresh = document.getElementById("btn-refresh");
      const liveDot = document.getElementById("live-dot");
      const liveLabel = document.getElementById("live-label");

      function esc(s) {
        return String(s ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function dotForState(st) {
        if (st === "COMPLETED" || st === "MERGED") return "dot-teal";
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

      function isTypingNote() {
        const active = document.activeElement;
        return Boolean(active && active.classList && active.classList.contains("note-input"));
      }

      function renderTickets(openTickets) {
        if (!openTickets || openTickets.length === 0) {
          return '<tr><td colspan="6" class="muted">0 open human DecisionTickets — pipeline running unblocked.</td></tr>';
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
                '<input type="text" class="note-input" data-note-for="' + esc(tk.id) + '" placeholder="Optional audit guidance note..." aria-label="Guidance note for ' + esc(tk.id) + '" />' +
                '<div class="btn-group">' + btns +
                  '<button type="button" class="btn" data-copy-cli="' + esc(cli) + '">Copy CLI</button>' +
                "</div>" +
              "</div>" +
            "</td></tr>";
        }).join("");
      }

      function renderTasks(recentTasks) {
        if (!recentTasks || recentTasks.length === 0) {
          return '<tr><td colspan="8" class="muted">No tasks recorded in SQLite WAL ledger.</td></tr>';
        }
        return recentTasks.map((t) => {
          const sha = String(t.mergedSha || t.candidateSha || "").slice(0, 8) || "—";
          return "<tr>" +
            '<td class="mono">' + esc(t.id) + "</td>" +
            '<td class="mono">P' + String(t.priority) + "</td>" +
            '<td><span class="dot ' + dotForState(t.state) + '"></span><span class="mono">' + esc(t.state) + "</span></td>" +
            "<td>" + esc(t.projectId) + "</td>" +
            '<td class="mono">' + esc(sha) + "</td>" +
            '<td class="mono muted">' + esc(fmtUtc(t.updatedAt)) + "</td>" +
            "<td>" + esc(t.title) + "</td>" +
            '<td><button type="button" class="btn" data-inspect-task="' + esc(t.id) + '">AUDIT</button></td></tr>';
        }).join("");
      }

      async function refreshState(force) {
        if (!force && isTypingNote()) return;
        try {
          const res = await fetch("/api/v1/dashboard/state", { cache: "no-store" });
          if (!res.ok) return;
          const snap = await res.json();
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
        const target = ev.target;
        if (!(target instanceof HTMLElement)) return;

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
