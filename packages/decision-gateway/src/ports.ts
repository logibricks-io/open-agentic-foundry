import type { DecisionChannel, DecisionTicket, Task } from "@foundry/contracts";

export interface InboundWebhookRequest {
  method: "GET" | "POST";
  path: string;
  query: URLSearchParams;
  headers: Readonly<Record<string, string | undefined>>;
  rawBody: Buffer;
}

export interface InboundWebhookChallengeResponse {
  kind: "challenge";
  statusCode: number;
  contentType: string;
  body: string;
}

export interface InboundWebhookIgnoredResponse {
  kind: "ignored";
  reason: string;
}

export interface InboundWebhookDecisionPayload {
  kind: "decision";
  ticketId: string;
  selectedOptionId: string;
  actorId: string;
  deliveryId: string;
  reviewedHeadSha: string;
  guidanceNote?: string;
}

export type ParsedWebhookOutcome =
  | InboundWebhookChallengeResponse
  | InboundWebhookIgnoredResponse
  | InboundWebhookDecisionPayload;

export interface OutboundNotificationResult {
  channel: DecisionChannel;
  delivered: boolean;
  externalRef?: string;
  errorMessage?: string;
}

export interface DecisionChannelAdapter {
  readonly channel: DecisionChannel;
  notifyTicket?(ticket: DecisionTicket): Promise<OutboundNotificationResult>;
  verifyAndParseWebhook(req: InboundWebhookRequest): Promise<ParsedWebhookOutcome>;
}

export interface WorkbenchProjectSummary {
  id: string;
  repo: string;
  language: string;
  defaultBranch: string;
  sourceRepoPath: string | null;
  updatedAt: string;
}

export interface WorkbenchOnboardProjectResult {
  projectId: string;
  repo: string;
  language: string;
  defaultBranch: string;
  sourceRepoPath: string;
  manifestPath: string;
}

export interface WorkbenchTaskDiffReport {
  taskId: string;
  projectId: string;
  title: string;
  state: string;
  baseSha: string | null;
  headSha: string | null;
  exportedBranch: string | null;
  commitMessage: string;
  diffStat: string;
  patchText: string;
  sourceRepoPath: string | null;
  canDeliverToSourceRepo: boolean;
}

export interface WorkbenchDeliverResult {
  taskId: string;
  sourceRepoPath: string;
  exportedBranch: string;
  commitSha: string;
  taskState: string;
}

export interface WorkbenchControllerPort {
  listProjects(): readonly WorkbenchProjectSummary[];
  onboardLocalRepository(input: {
    repoPath: string;
    projectId?: string;
    repoSlug?: string;
  }): Promise<WorkbenchOnboardProjectResult>;
  enqueueTask(input: {
    projectId: string;
    title: string;
    priority: number;
  }): Promise<{ task: Task }>;
  inspectTaskDiff(taskId: string): Promise<WorkbenchTaskDiffReport>;
  deliverTaskBranch(input: {
    taskId: string;
    branchName?: string;
  }): Promise<WorkbenchDeliverResult>;
}
