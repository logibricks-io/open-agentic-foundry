import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { FailClosedError } from "@foundry/contracts";
import type { DecisionGatewayService } from "./gateway-service.js";
import {
  buildControlPlaneStatusSnapshot,
  type ControlPlaneStatusSnapshot,
  renderDashboardHtml,
  renderPrometheusMetrics,
  type SlotUsageTelemetry,
} from "./observability.js";
import type { InboundWebhookRequest, WorkbenchControllerPort } from "./ports.js";

export interface DecisionWebhookServerOptions {
  gateway: DecisionGatewayService;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  slotTelemetryProvider?: () => SlotUsageTelemetry;
  workbench?: WorkbenchControllerPort;
  tls?: {
    key: string | Buffer;
    cert: string | Buffer;
  };
}

function mapFailClosedCodeToHttpStatus(code: FailClosedError["code"]): number {
  switch (code) {
    case "SIGNATURE_INVALID":
      return 401;
    case "UNAUTHORIZED_ACTOR":
      return 403;
    case "UNKNOWN_READ_FAILURE":
      return 404;
    case "TICKET_EXPIRED":
      return 410;
    case "REPLAY_DETECTED":
    case "STALE_HEAD_SHA":
    case "TICKET_NOT_OPEN":
    case "INVALID_STATE_TRANSITION":
      return 409;
    case "PARSE_FAILURE":
    case "SCHEMA_INVALID":
    case "INVALID_DECISION_OPTION":
      return 400;
    default:
      return 500;
  }
}

function normalizeHeaders(
  rawHeaders: http.IncomingHttpHeaders,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

class PayloadTooLargeError extends Error {
  public constructor(maxBytes: number) {
    super(`Request body exceeded maximum allowed size of ${String(maxBytes)} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

function readRawBodyBounded(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });

    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

export class DecisionWebhookServer {
  private readonly gateway: DecisionGatewayService;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly maxBodyBytes: number;
  private readonly server: http.Server | https.Server;
  private readonly isTls: boolean;
  private readonly sockets = new Set<net.Socket>();
  private readonly slotTelemetryProvider?: () => SlotUsageTelemetry;
  private readonly workbench?: WorkbenchControllerPort;
  private readonly startedAtMs: number;
  private boundPort: number | null = null;

  public constructor(options: DecisionWebhookServerOptions) {
    this.gateway = options.gateway;
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.maxBodyBytes = options.maxBodyBytes ?? 256 * 1024;
    this.isTls = options.tls !== undefined;
    this.slotTelemetryProvider = options.slotTelemetryProvider;
    this.workbench = options.workbench;
    this.startedAtMs = this.gateway.clock.nowMs();

    const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
      void this.handleHttpRequest(req, res);
    };

    this.server = options.tls
      ? https.createServer({ key: options.tls.key, cert: options.tls.cert }, handler)
      : http.createServer(handler);

    this.server.on("connection", (socket: net.Socket) => {
      this.sockets.add(socket);
      socket.once("close", () => {
        this.sockets.delete(socket);
      });
    });
  }

  public get baseUrl(): string {
    if (this.boundPort === null) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        "DecisionWebhookServer has not been started yet",
      );
    }
    const scheme = this.isTls ? "https" : "http";
    return `${scheme}://${this.host}:${String(this.boundPort)}`;
  }

  public async start(): Promise<string> {
    if (this.boundPort !== null) {
      return this.baseUrl;
    }

    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.requestedPort, this.host, () => {
        this.server.removeListener("error", reject);
        const addr = this.server.address();
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
          resolve();
        } else {
          reject(new Error("Failed to determine DecisionWebhookServer bound port"));
        }
      });
    });

    return this.baseUrl;
  }

  public async stop(): Promise<void> {
    if (this.boundPort === null) {
      return;
    }
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();

    await new Promise<void>((resolve, reject) => {
      this.server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
    this.boundPort = null;
  }

  private writeJson(
    res: http.ServerResponse,
    statusCode: number,
    payload: Record<string, unknown>,
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body, "utf8"),
      "cache-control": "no-store",
    });
    res.end(body);
  }

  private computeStatusSnapshot(includeSignedActions = false): ControlPlaneStatusSnapshot {
    return buildControlPlaneStatusSnapshot({
      stateStore: this.gateway.stateStore,
      slots: this.slotTelemetryProvider?.(),
      projects: this.workbench?.listProjects(),
      startedAtMs: this.startedAtMs,
      nowMs: this.gateway.clock.nowMs(),
      ...(includeSignedActions ? { actionSigner: this.gateway.signer } : {}),
    });
  }

  private writeText(
    res: http.ServerResponse,
    statusCode: number,
    contentType: string,
    text: string,
  ): void {
    const buf = Buffer.from(text, "utf8");
    res.writeHead(statusCode, {
      "content-type": contentType,
      "content-length": buf.length,
      "cache-control": "no-store",
    });
    res.end(buf);
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const parsedUrl = new URL(req.url ?? "/", "http://foundry.local");
      const pathname = parsedUrl.pathname;

      if (method === "GET" && pathname === "/healthz") {
        this.writeJson(res, 200, { status: "ok" });
        return;
      }

      if (method === "GET" && pathname === "/metrics") {
        const prom = renderPrometheusMetrics(this.computeStatusSnapshot());
        this.writeText(res, 200, "text/plain; version=0.0.4; charset=utf-8", prom);
        return;
      }

      if (method === "GET" && pathname === "/api/v1/status") {
        this.writeJson(
          res,
          200,
          this.computeStatusSnapshot(false) as unknown as Record<string, unknown>,
        );
        return;
      }

      const taskAuditMatch = /^\/api\/v1\/tasks\/([^/]+)\/audit$/.exec(pathname);
      if (method === "GET" && taskAuditMatch?.[1]) {
        const taskId = decodeURIComponent(taskAuditMatch[1]);
        const store = this.gateway.stateStore;
        const task = store.getTask(taskId);
        if (!task) {
          this.writeJson(res, 404, { error: "Task not found" });
          return;
        }

        const activeTicket = task.active_ticket_id
          ? store.getDecisionTicket(task.active_ticket_id)
          : null;
        const auditEvents = store.listAuditEvents(task.id);
        this.writeJson(res, 200, { task, activeTicket, auditEvents });
        return;
      }

      const taskDiffMatch = /^\/api\/v1\/tasks\/([^/]+)\/diff$/.exec(pathname);
      if (method === "GET" && taskDiffMatch?.[1]) {
        if (!this.workbench) {
          this.writeJson(res, 501, { error: "Workbench controller not attached" });
          return;
        }
        const taskId = decodeURIComponent(taskDiffMatch[1]);
        const diffReport = await this.workbench.inspectTaskDiff(taskId);
        this.writeJson(res, 200, diffReport as unknown as Record<string, unknown>);
        return;
      }

      if (method === "GET" && pathname === "/api/v1/dashboard/state") {
        this.writeJson(
          res,
          200,
          this.computeStatusSnapshot(true) as unknown as Record<string, unknown>,
        );
        return;
      }

      if (method === "GET" && (pathname === "/" || pathname === "/dashboard")) {
        const html = renderDashboardHtml(this.computeStatusSnapshot(true));
        this.writeText(res, 200, "text/html; charset=utf-8", html);
        return;
      }

      const headers = normalizeHeaders(req.headers);
      const rawBody =
        method === "POST" ? await readRawBodyBounded(req, this.maxBodyBytes) : Buffer.alloc(0);

      // Workbench Operator Mutations (protected by 15m server-signed X-Foundry-Workbench-Token)
      if (method === "POST" && pathname.startsWith("/api/v1/workbench/")) {
        if (!this.workbench) {
          this.writeJson(res, 501, { error: "Workbench controller not attached" });
          return;
        }
        let parsedBody: Record<string, unknown>;
        try {
          parsedBody =
            rawBody.length > 0 ? (JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>) : {};
        } catch (err) {
          throw new FailClosedError("PARSE_FAILURE", "Malformed JSON request body", { cause: err });
        }

        const tsSec = Number(
          headers["x-foundry-timestamp"] ??
            headers["x-foundry-workbench-timestamp"] ??
            parsedBody.timestamp_sec ??
            "",
        );
        const wbToken =
          headers["x-foundry-workbench-token"] ??
          (typeof parsedBody.workbench_token === "string" ? parsedBody.workbench_token : undefined);

        this.gateway.signer.verifyWorkbenchSessionToken({
          timestampSec: tsSec,
          token: wbToken,
          clock: this.gateway.clock,
        });

        if (pathname === "/api/v1/workbench/projects") {
          const repoPath = typeof parsedBody.repo_path === "string" ? parsedBody.repo_path.trim() : "";
          const projectId =
            typeof parsedBody.project_id === "string" && parsedBody.project_id.trim().length > 0
              ? parsedBody.project_id.trim()
              : undefined;
          const repoSlug =
            typeof parsedBody.repo_slug === "string" && parsedBody.repo_slug.trim().length > 0
              ? parsedBody.repo_slug.trim()
              : undefined;
          if (!repoPath) {
            throw new FailClosedError("SCHEMA_INVALID", "repo_path is required");
          }
          const onboarded = await this.workbench.onboardLocalRepository({
            repoPath,
            projectId,
            repoSlug,
          });
          this.writeJson(res, 200, { status: "onboarded", project: onboarded });
          return;
        }

        if (pathname === "/api/v1/workbench/tasks") {
          const projectId =
            typeof parsedBody.project_id === "string" ? parsedBody.project_id.trim() : "";
          const title = typeof parsedBody.title === "string" ? parsedBody.title.trim() : "";
          const priority =
            typeof parsedBody.priority === "number" ? Math.trunc(parsedBody.priority) : 1;
          if (!projectId || !title) {
            throw new FailClosedError("SCHEMA_INVALID", "project_id and title are required");
          }
          const enqueued = await this.workbench.enqueueTask({
            projectId,
            title,
            priority,
          });
          this.writeJson(res, 200, { status: "enqueued", ...enqueued });
          return;
        }

        const deliverMatch = /^\/api\/v1\/workbench\/tasks\/([^/]+)\/deliver$/.exec(pathname);
        if (deliverMatch?.[1]) {
          const taskId = decodeURIComponent(deliverMatch[1]);
          const branchName =
            typeof parsedBody.branch_name === "string" && parsedBody.branch_name.trim().length > 0
              ? parsedBody.branch_name.trim()
              : undefined;
          const delivered = await this.workbench.deliverTaskBranch({
            taskId,
            branchName,
          });
          this.writeJson(res, 200, { status: "delivered", ...delivered });
          return;
        }
      }

      // Route 0: POST /api/v1/dashboard/decide (Pre-signed Dashboard UI action button resolution)
      if (method === "POST" && pathname === "/api/v1/dashboard/decide") {
        let parsedBody: Record<string, unknown>;
        try {
          parsedBody = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
        } catch (err) {
          throw new FailClosedError("PARSE_FAILURE", "Malformed JSON request body", { cause: err });
        }

        const ticketId = typeof parsedBody.ticket_id === "string" ? parsedBody.ticket_id : "";
        const selectedOptionId =
          typeof parsedBody.selected_option_id === "string" ? parsedBody.selected_option_id : "";
        const reviewedHeadSha =
          typeof parsedBody.reviewed_head_sha === "string" ? parsedBody.reviewed_head_sha : "";
        const timestampSec =
          typeof parsedBody.timestamp_sec === "number" ? parsedBody.timestamp_sec : 0;
        const actionToken =
          typeof parsedBody.action_token === "string" ? parsedBody.action_token : undefined;
        const guidanceNote =
          typeof parsedBody.guidance_note === "string" ? parsedBody.guidance_note : undefined;

        if (!ticketId || !selectedOptionId || !reviewedHeadSha || !timestampSec) {
          throw new FailClosedError(
            "SCHEMA_INVALID",
            "Dashboard decide requires ticket_id, selected_option_id, reviewed_head_sha, and timestamp_sec",
          );
        }

        const resolved = this.gateway.resolveFromDashboardUi({
          ticketId,
          selectedOptionId,
          reviewedHeadSha,
          timestampSec,
          actionToken,
          guidanceNote,
          rawBody,
        });

        this.writeJson(res, 200, { status: "resolved", ...resolved });
        return;
      }

      // Route 1: GET /api/v1/decisions/:ticketId (HMAC-authenticated lookup)
      const statusMatch = /^\/api\/v1\/decisions\/([^/]+)$/.exec(pathname);
      if (method === "GET" && statusMatch?.[1]) {
        const ticketId = decodeURIComponent(statusMatch[1]);
        this.gateway.signer.verifyReadStatusRequest({
          ticketId,
          timestampSec: Number(headers["x-foundry-timestamp"] ?? ""),
          signatureHeader: headers["x-foundry-signature"],
          clock: this.gateway.clock,
        });

        const ticket = this.gateway.stateStore.getDecisionTicket(ticketId);
        if (!ticket) {
          this.writeJson(res, 404, { code: "TICKET_NOT_OPEN", error: "Ticket not found" });
          return;
        }
        const resolution = this.gateway.stateStore.getDecisionResolutionForTicket(ticketId);
        this.writeJson(res, 200, { ticket, resolution });
        return;
      }

      // Route 2: POST /api/v1/decisions/:ticketId/resolve (Direct signed resolution)
      const resolveMatch = /^\/api\/v1\/decisions\/([^/]+)\/resolve$/.exec(pathname);
      if (method === "POST" && resolveMatch?.[1]) {
        const ticketId = decodeURIComponent(resolveMatch[1]);
        let parsedBody: Record<string, unknown>;
        try {
          parsedBody = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
        } catch (err) {
          throw new FailClosedError("PARSE_FAILURE", "Malformed JSON request body", { cause: err });
        }

        const selectedOptionId =
          typeof parsedBody.selected_option_id === "string" ? parsedBody.selected_option_id : "";
        const actorId = typeof parsedBody.actor_id === "string" ? parsedBody.actor_id : "";
        const reviewedHeadSha =
          typeof parsedBody.reviewed_head_sha === "string" ? parsedBody.reviewed_head_sha : "";
        const guidanceNote =
          typeof parsedBody.guidance_note === "string" ? parsedBody.guidance_note : undefined;
        const deliveryId = headers["x-foundry-delivery-id"]?.trim() ?? "";
        const timestampSec = Number(headers["x-foundry-timestamp"] ?? "");

        if (!selectedOptionId || !actorId || !reviewedHeadSha || !deliveryId) {
          throw new FailClosedError(
            "SCHEMA_INVALID",
            "Direct resolve requires selected_option_id, actor_id, reviewed_head_sha, and X-Foundry-Delivery-Id",
          );
        }

        const resolved = this.gateway.resolveDirectSigned({
          ticketId,
          selectedOptionId,
          actorId,
          reviewedHeadSha,
          deliveryId,
          timestampSec,
          signatureHeader: headers["x-foundry-signature"],
          guidanceNote,
          rawBody,
        });

        this.writeJson(res, 200, resolved);
        return;
      }

      // Route 3: GET|POST /api/v1/webhooks/:channel
      const webhookMatch = /^\/api\/v1\/webhooks\/([^/]+)$/.exec(pathname);
      if ((method === "GET" || method === "POST") && webhookMatch?.[1]) {
        const channel = decodeURIComponent(webhookMatch[1]);
        const inboundReq: InboundWebhookRequest = {
          method,
          path: pathname,
          query: parsedUrl.searchParams,
          headers,
          rawBody,
        };

        const outcome = await this.gateway.handleChannelWebhook(channel, inboundReq);
        if (outcome.kind === "challenge") {
          const buf = Buffer.from(outcome.body, "utf8");
          res.writeHead(outcome.statusCode, {
            "content-type": outcome.contentType,
            "content-length": buf.length,
          });
          res.end(buf);
          return;
        }

        if (outcome.kind === "ignored") {
          this.writeJson(res, 202, { status: "ignored", reason: outcome.reason });
          return;
        }

        this.writeJson(res, 200, {
          status: "resolved",
          resolution: outcome.resolution,
          ticket: outcome.ticket,
          task: outcome.task,
        });
        return;
      }

      this.writeJson(res, 404, { error: "Route not found" });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        this.writeJson(res, 413, { code: "PARSE_FAILURE", error: err.message });
        return;
      }
      if (err instanceof FailClosedError) {
        this.writeJson(res, mapFailClosedCodeToHttpStatus(err.code), {
          code: err.code,
          error: err.message,
        });
        return;
      }
      this.writeJson(res, 500, {
        code: "SUBSYSTEM_INVARIANT_VIOLATION",
        error: err instanceof Error ? err.message : "Internal webhook server error",
      });
    }
  }
}
