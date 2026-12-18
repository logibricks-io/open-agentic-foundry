import crypto from "node:crypto";
import { type DecisionTicket, FailClosedError } from "@foundry/contracts";
import { stripSha256Prefix, timingSafeHexEqual } from "../crypto.js";
import type {
  DecisionChannelAdapter,
  InboundWebhookRequest,
  OutboundNotificationResult,
  ParsedWebhookOutcome,
} from "../ports.js";

const DEFAULT_ALLOWED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"] as const;

/**
 * Matches `/foundry decide <ticketId> <optionId> --sha <hexSha> [optional note]`
 * anywhere at the start of a line in an issue comment or PR review body.
 */
const SLASH_DECIDE_LINE_REGEX =
  /^\s*\/foundry\s+decide\s+([A-Za-z0-9._-]+)\s+([a-z0-9][a-z0-9_-]{0,47})\s+--sha\s+([0-9a-f]{7,64})(?:\s+(.+))?$/im;

const ANY_FOUNDRY_DECIDE_PREFIX_REGEX = /^\s*\/foundry\s+decide\b/im;

export interface GitHubWebhookCommentAdapterOptions {
  webhookSecret: string;
  authorizedMaintainers?: readonly string[];
  allowedAssociations?: readonly string[];
  postCommentFn?: (input: {
    ticket: DecisionTicket;
    markdown: string;
  }) => Promise<{ commentUrl: string }>;
}

export class GitHubWebhookCommentAdapter implements DecisionChannelAdapter {
  public readonly channel = "github-comment" as const;
  private readonly webhookSecretBytes: Buffer;
  private readonly authorizedMaintainers: ReadonlySet<string>;
  private readonly allowedAssociations: ReadonlySet<string>;
  private readonly postCommentFn?: GitHubWebhookCommentAdapterOptions["postCommentFn"];

  public constructor(options: GitHubWebhookCommentAdapterOptions) {
    if (Buffer.byteLength(options.webhookSecret.trim(), "utf8") < 12) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "GITHUB_WEBHOOK_SECRET must be at least 12 bytes",
      );
    }
    this.webhookSecretBytes = Buffer.from(options.webhookSecret.trim(), "utf8");
    this.authorizedMaintainers = new Set(
      (options.authorizedMaintainers ?? []).map((u) => u.toLowerCase()),
    );
    this.allowedAssociations = new Set(
      (options.allowedAssociations ?? DEFAULT_ALLOWED_ASSOCIATIONS).map((a) => a.toUpperCase()),
    );
    this.postCommentFn = options.postCommentFn;
  }

  public computeGitHubSignature(rawBody: Buffer): string {
    const digest = crypto
      .createHmac("sha256", this.webhookSecretBytes)
      .update(rawBody)
      .digest("hex");
    return `sha256=${digest}`;
  }

  public formatTicketMarkdown(ticket: DecisionTicket): string {
    const optionLines = ticket.options.map(
      (opt) =>
        `- **\`${opt.id}\`** (${opt.label}) — ${opt.description}\n  \`/foundry decide ${ticket.id} ${opt.id} --sha ${ticket.base_head_sha}\``,
    );

    return [
      `### Foundry Decision Required — \`${ticket.id}\` (\`${ticket.reason}\`)`,
      "",
      ticket.tldr,
      "",
      `- **Task**: \`${ticket.task_id}\` (parked from \`${ticket.parked_from_state}\`)`,
      `- **Bound Commit SHA**: \`${ticket.base_head_sha}\``,
      `- **Expires**: \`${ticket.expires_at}\``,
      "",
      "#### Actions (Authorized Maintainers Only)",
      ...optionLines,
    ].join("\n");
  }

  public async notifyTicket(ticket: DecisionTicket): Promise<OutboundNotificationResult> {
    const markdown = this.formatTicketMarkdown(ticket);
    if (!this.postCommentFn) {
      return {
        channel: this.channel,
        delivered: false,
        errorMessage: "No GitHub outbound comment publisher configured",
      };
    }
    const published = await this.postCommentFn({ ticket, markdown });
    return {
      channel: this.channel,
      delivered: true,
      externalRef: published.commentUrl,
    };
  }

  public async verifyAndParseWebhook(req: InboundWebhookRequest): Promise<ParsedWebhookOutcome> {
    if (req.method !== "POST") {
      throw new FailClosedError("SCHEMA_INVALID", "GitHub webhook adapter requires HTTP POST");
    }

    const sigHeader = req.headers["x-hub-signature-256"];
    if (!sigHeader) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "Missing X-Hub-Signature-256 header on GitHub webhook",
      );
    }

    const expectedHex = crypto
      .createHmac("sha256", this.webhookSecretBytes)
      .update(req.rawBody)
      .digest("hex");
    const actualHex = stripSha256Prefix(sigHeader);

    if (!timingSafeHexEqual(expectedHex, actualHex)) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "GitHub X-Hub-Signature-256 HMAC verification failed",
      );
    }

    const deliveryId = req.headers["x-github-delivery"]?.trim();
    if (!deliveryId) {
      throw new FailClosedError("SCHEMA_INVALID", "Missing X-GitHub-Delivery header");
    }

    const eventName = req.headers["x-github-event"]?.trim() ?? "";
    if (eventName === "ping") {
      return { kind: "ignored", reason: "github ping event" };
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(req.rawBody.toString("utf8")) as Record<string, unknown>;
    } catch (err) {
      throw new FailClosedError("PARSE_FAILURE", "Malformed JSON in GitHub webhook payload", {
        cause: err,
      });
    }

    const action = typeof payload.action === "string" ? payload.action : "";
    let bodyText = "";
    let association = "";

    if (eventName === "issue_comment" && action === "created") {
      const comment = (payload.comment ?? {}) as Record<string, unknown>;
      bodyText = typeof comment.body === "string" ? comment.body : "";
      association =
        typeof comment.author_association === "string" ? comment.author_association : "";
    } else if (eventName === "pull_request_review" && action === "submitted") {
      const review = (payload.review ?? {}) as Record<string, unknown>;
      bodyText = typeof review.body === "string" ? review.body : "";
      association =
        typeof review.author_association === "string" ? review.author_association : "";
    } else {
      return { kind: "ignored", reason: `unsupported github event ${eventName}:${action}` };
    }

    if (!ANY_FOUNDRY_DECIDE_PREFIX_REGEX.test(bodyText)) {
      return { kind: "ignored", reason: "comment does not contain /foundry decide command" };
    }

    const senderObj = (payload.sender ?? {}) as Record<string, unknown>;
    const senderLogin = typeof senderObj.login === "string" ? senderObj.login.trim() : "";
    if (!senderLogin) {
      throw new FailClosedError("UNAUTHORIZED_ACTOR", "Missing GitHub sender.login");
    }

    const isExplicitMaintainer = this.authorizedMaintainers.has(senderLogin.toLowerCase());
    const hasAllowedAssociation = this.allowedAssociations.has(association.toUpperCase());

    if (!isExplicitMaintainer && !hasAllowedAssociation) {
      throw new FailClosedError(
        "UNAUTHORIZED_ACTOR",
        `GitHub user "${senderLogin}" (association=${association || "NONE"}) is not authorized to resolve Foundry tickets`,
        { details: { senderLogin, association } },
      );
    }

    const cmdMatch = SLASH_DECIDE_LINE_REGEX.exec(bodyText);
    if (!cmdMatch) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        "Malformed `/foundry decide` syntax; expected `/foundry decide <ticketId> <optionId> --sha <commitSha>`",
      );
    }

    const ticketId = cmdMatch[1]!;
    const selectedOptionId = cmdMatch[2]!;
    const reviewedHeadSha = cmdMatch[3]!;
    const guidanceNote = cmdMatch[4]?.trim();

    return {
      kind: "decision",
      ticketId,
      selectedOptionId,
      actorId: `github:${senderLogin}`,
      deliveryId: `gh:${deliveryId}`,
      reviewedHeadSha,
      ...(guidanceNote ? { guidanceNote } : {}),
    };
  }
}
