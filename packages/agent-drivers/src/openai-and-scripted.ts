import { FailClosedError, type ModelFamily } from "@foundry/contracts";
import {
  type AgentDriver,
  type AgentTurnRequest,
  type AgentTurnResult,
  classifyDriverFailure,
} from "./ports.js";

export interface OpenAICompatDriverOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  modelFamily?: ModelFamily;
  fetchImpl?: typeof fetch;
}

/**
 * Lightweight OpenAI-compatible HTTP driver for Role 1 fast triage, issue deduplication,
 * and bilingual changelog generation (`FOUNDRY_LLM_BASE_URL`).
 */
export class OpenAICompatDriver implements AgentDriver {
  public readonly driverId = "openai-compat" as const;
  public readonly modelFamily: ModelFamily;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;

  public constructor(options: OpenAICompatDriverOptions) {
    const baseUrl = options.baseUrl.trim().replace(/\/+$/, "");
    const apiKey = options.apiKey.trim();
    const model = options.model.trim();

    if (!baseUrl || !apiKey || !model) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        "OpenAICompatDriver requires non-empty baseUrl, apiKey, and model",
      );
    }

    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.model = model;
    this.modelFamily = options.modelFamily ?? "custom-compat";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  public async executeTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    const startMs = Date.now();
    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        messages: [{ role: "user", content: request.prompt }],
      }),
      signal: request.signal,
    });

    const rawBody = await response.text();
    if (!response.ok) {
      const failureCategory = classifyDriverFailure({
        exitCode: response.status,
        combinedOutput: `HTTP ${String(response.status)} ${rawBody}`,
      });
      return {
        driverId: this.driverId,
        modelFamily: this.modelFamily,
        ok: false,
        exitCode: response.status,
        outputText: "",
        rawStdout: "",
        rawStderr: rawBody,
        failureCategory,
        errorOutput: `HTTP ${String(response.status)}: ${rawBody}`,
        durationMs: Date.now() - startMs,
      };
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch (err) {
      throw new FailClosedError(
        "PARSE_FAILURE",
        "OpenAICompatDriver received malformed JSON from /chat/completions",
        { cause: err },
      );
    }

    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const firstChoice = (choices[0] ?? {}) as Record<string, unknown>;
    const message = (firstChoice.message ?? {}) as Record<string, unknown>;
    const content = typeof message.content === "string" ? message.content.trim() : null;

    if (content === null) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        "OpenAICompatDriver response is missing choices[0].message.content",
      );
    }

    request.onStreamEvent?.({
      timestampMs: Date.now(),
      kind: "text",
      content,
    });

    return {
      driverId: this.driverId,
      modelFamily: this.modelFamily,
      ok: true,
      exitCode: 0,
      outputText: content,
      rawStdout: rawBody,
      rawStderr: "",
      failureCategory: "NONE",
      durationMs: Date.now() - startMs,
    };
  }
}

export type ScriptedTurnHandler = (
  request: AgentTurnRequest,
  callIndex: number,
) => Promise<Partial<AgentTurnResult>> | Partial<AgentTurnResult>;

/**
 * Deterministic in-process driver used in Tier-1/Tier-2 Proving Ground tests.
 */
export class ScriptedFakeAgentDriver implements AgentDriver {
  public readonly driverId;
  public readonly modelFamily: ModelFamily;
  private readonly handler: ScriptedTurnHandler;
  private callCount = 0;

  public constructor(options: {
    driverId: AgentDriver["driverId"];
    modelFamily: ModelFamily;
    handler: ScriptedTurnHandler;
  }) {
    this.driverId = options.driverId;
    this.modelFamily = options.modelFamily;
    this.handler = options.handler;
  }

  public async executeTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    const idx = this.callCount++;
    const partial = await this.handler(request, idx);
    const ok = partial.ok ?? true;
    return {
      driverId: this.driverId,
      modelFamily: this.modelFamily,
      ok,
      exitCode: partial.exitCode ?? (ok ? 0 : 1),
      outputText: partial.outputText ?? "",
      rawStdout: partial.rawStdout ?? partial.outputText ?? "",
      rawStderr: partial.rawStderr ?? partial.errorOutput ?? "",
      failureCategory: partial.failureCategory ?? (ok ? "NONE" : "EXECUTION_ERROR"),
      ...(partial.errorOutput !== undefined ? { errorOutput: partial.errorOutput } : {}),
      durationMs: partial.durationMs ?? 1,
    };
  }
}
