import { TASK_STATES, type TaskState } from "@foundry/contracts";
import type { FoundryStateStore } from "@foundry/state-store";

export interface SlotUsageTelemetry {
  light: { capacity: number; inUse: number; queued: number };
  heavy: { capacity: number; inUse: number; queued: number };
}

export interface ControlPlaneStatusSnapshot {
  generatedAt: string;
  uptimeSeconds: number;
  rssBytes: number;
  heapUsedBytes: number;
  tasksByState: Record<TaskState, number>;
  recentTasks: ReadonlyArray<{
    id: string;
    projectId: string;
    title: string;
    priority: number;
    state: TaskState;
    activeTicketId: string | null;
    updatedAt: string;
  }>;
  openTickets: ReadonlyArray<{
    id: string;
    taskId: string;
    projectId: string;
    reason: string;
    baseHeadSha: string;
    expiresAt: string;
  }>;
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
}): ControlPlaneStatusSnapshot {
  const mem = process.memoryUsage();
  const tasksByState = {} as Record<TaskState, number>;
  const allTasks: Array<{
    id: string;
    projectId: string;
    title: string;
    priority: number;
    state: TaskState;
    activeTicketId: string | null;
    updatedAt: string;
  }> = [];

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
        updatedAt: t.updated_at,
      });
    }
  }

  allTasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const openTickets: Array<{
    id: string;
    taskId: string;
    projectId: string;
    reason: string;
    baseHeadSha: string;
    expiresAt: string;
  }> = [];

  for (const t of allTasks) {
    if (t.state === "AWAITING_HUMAN" && t.activeTicketId) {
      const ticket = input.stateStore.getDecisionTicket(t.activeTicketId);
      if (ticket && ticket.status === "OPEN") {
        openTickets.push({
          id: ticket.id,
          taskId: ticket.task_id,
          projectId: ticket.project_id,
          reason: ticket.reason,
          baseHeadSha: ticket.base_head_sha,
          expiresAt: ticket.expires_at,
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
    lines.push(`foundry_tasks_by_state{state="${state}"} ${String(snapshot.tasksByState[state] ?? 0)}`);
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
  if (state === "AWAITING_HUMAN") return "dot-amber";
  if (state === "FAILED") return "dot-crimson";
  return "dot-ember";
}

/**
 * Renders the self-contained Swiss-Industrial Foundry Control-Plane Dashboard (`brand/BRAND_GUIDELINES.md`).
 * Zero AI-purple gradients, zero emojis, 1px drafting borders, corner registration ticks, and tabular numerals.
 */
export function renderDashboardHtml(snapshot: ControlPlaneStatusSnapshot): string {
  const rssMb = (snapshot.rssBytes / (1024 * 1024)).toFixed(1);
  const stateRows = TASK_STATES.map(
    (st) =>
      `<div class="stat-cell"><span class="dot ${dotColorClassForState(st)}"></span><span class="mono-label">${st}</span><span class="num">${String(snapshot.tasksByState[st] ?? 0)}</span></div>`,
  ).join("");

  const taskTableRows =
    snapshot.recentTasks.length === 0
      ? `<tr><td colspan="5" class="muted">No tasks recorded in SQLite WAL ledger.</td></tr>`
      : snapshot.recentTasks
          .map(
            (t) =>
              `<tr>
                <td class="mono">${escapeHtml(t.id)}</td>
                <td>P${String(t.priority)}</td>
                <td><span class="dot ${dotColorClassForState(t.state)}"></span><span class="mono">${t.state}</span></td>
                <td>${escapeHtml(t.projectId)}</td>
                <td>${escapeHtml(t.title)}</td>
              </tr>`,
          )
          .join("");

  const ticketRows =
    snapshot.openTickets.length === 0
      ? `<tr><td colspan="5" class="muted">0 open human DecisionTickets — pipeline running unblocked.</td></tr>`
      : snapshot.openTickets
          .map(
            (tk) =>
              `<tr>
                <td class="mono">${escapeHtml(tk.id)}</td>
                <td class="mono">${escapeHtml(tk.taskId)}</td>
                <td class="mono">${escapeHtml(tk.reason)}</td>
                <td class="mono">${escapeHtml(tk.baseHeadSha.slice(0, 12))}</td>
                <td class="mono">${escapeHtml(tk.expiresAt)}</td>
              </tr>`,
          )
          .join("");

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
      --foundry-amber-hold: #D97706;
      --foundry-crimson-halt: #DC2626;
      --foundry-muted: #9CA3AF;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--foundry-obsidian);
      color: var(--foundry-titanium);
      font-family: "Geist", "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-variant-numeric: tabular-nums;
      line-height: 1.45;
      padding: 28px 32px;
    }
    .shell { max-width: 1280px; margin: 0 auto; }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border: 1px solid var(--foundry-graphite);
      background: var(--foundry-crucible);
      padding: 16px 20px;
      margin-bottom: 20px;
      position: relative;
    }
    header::before, header::after, .panel::before, .panel::after {
      content: "+";
      position: absolute;
      color: var(--foundry-graphite);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      line-height: 1;
    }
    header::before, .panel::before { top: 4px; left: 6px; }
    header::after, .panel::after { bottom: 4px; right: 6px; }
    .brand { display: flex; align-items: center; gap: 14px; }
    h1 { font-size: 18px; letter-spacing: -0.02em; font-weight: 600; }
    .subtitle { font-size: 12px; color: var(--foundry-muted); }
    .meta-bar { display: flex; gap: 18px; font-size: 12px; }
    .mono, .mono-label, .num {
      font-family: "Geist Mono", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }
    .grid-top {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 16px;
      margin-bottom: 20px;
    }
    .panel {
      border: 1px solid var(--foundry-graphite);
      background: var(--foundry-crucible);
      padding: 16px 18px;
      margin-bottom: 20px;
      position: relative;
    }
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
      grid-template-columns: repeat(auto-fill, minmax(185px, 1fr));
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
    .dot-ember { background: var(--foundry-ember); }
    .dot-amber { background: var(--foundry-amber-hold); }
    .dot-crimson { background: var(--foundry-crimson-halt); }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid var(--foundry-graphite);
    }
    th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--foundry-muted);
    }
    .muted { color: var(--foundry-muted); }
  </style>
</head>
<body>
  <div class="shell">
    <header>
      <div class="brand">
        <svg width="28" height="28" viewBox="0 0 64 64" aria-hidden="true">
          <rect width="64" height="64" fill="#0B0C0E" stroke="#262930" stroke-width="2" />
          <polygon points="32,8 38,14 32,20 26,14" fill="#FF5A1F" />
          <polygon points="12,24 52,24 46,34 18,34" fill="#F4F3EF" />
          <rect x="16" y="37" width="32" height="3" fill="#14B8A6" />
          <polygon points="18,43 46,43 50,54 14,54" fill="#F4F3EF" />
        </svg>
        <div>
          <h1>Open Agentic Foundry</h1>
          <div class="subtitle">Autonomous Agents. Mechanical Laws. Tempered Software.</div>
        </div>
      </div>
      <div class="meta-bar mono">
        <span><span class="dot ${snapshot.auditChain.valid ? "dot-teal" : "dot-crimson"}"></span>AUDIT_CHAIN: ${snapshot.auditChain.valid ? "VALID" : "HALT"} (${String(snapshot.auditChain.eventCount)})</span>
        <span>RSS: ${rssMb} MiB</span>
        <span>UPTIME: ${String(snapshot.uptimeSeconds)}s</span>
      </div>
    </header>

    <div class="grid-top">
      <div class="panel">
        <div class="panel-title">Light Compute Slots</div>
        <div class="kpi mono">${String(snapshot.slots.light.inUse)} / ${String(snapshot.slots.light.capacity)} <span class="subtitle">(queued: ${String(snapshot.slots.light.queued)})</span></div>
      </div>
      <div class="panel">
        <div class="panel-title">Heavy Verify Slot</div>
        <div class="kpi mono">${String(snapshot.slots.heavy.inUse)} / ${String(snapshot.slots.heavy.capacity)} <span class="subtitle">(queued: ${String(snapshot.slots.heavy.queued)})</span></div>
      </div>
      <div class="panel">
        <div class="panel-title">Parked Human Tickets</div>
        <div class="kpi mono"><span class="dot ${snapshot.openTickets.length > 0 ? "dot-amber" : "dot-teal"}"></span>${String(snapshot.openTickets.length)}</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">13-State Task Ledger Distribution</div>
      <div class="state-grid">${stateRows}</div>
    </div>

    <div class="panel">
      <div class="panel-title">Open Human Decision Tickets (DecisionGateway)</div>
      <table>
        <thead><tr><th>Ticket ID</th><th>Task ID</th><th>Reason</th><th>Bound SHA</th><th>Expires At</th></tr></thead>
        <tbody>${ticketRows}</tbody>
      </table>
    </div>

    <div class="panel">
      <div class="panel-title">Recent Control-Plane Tasks</div>
      <table>
        <thead><tr><th>Task ID</th><th>Priority</th><th>State</th><th>Project</th><th>Title</th></tr></thead>
        <tbody>${taskTableRows}</tbody>
      </table>
    </div>
  </div>
</body>
</html>`;
}
