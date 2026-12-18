import crypto from "node:crypto";
import { type DecisionTicket, FailClosedError } from "@foundry/contracts";
import { timingSafeHexEqual } from "../crypto.js";
import type {
  DecisionChannelAdapter,
  InboundWebhookRequest,
  OutboundNotificationResult,
  ParsedWebhookOutcome,
} from "../ports.js";

const WECOM_BLOCK_SIZE = 32;

export interface WeComCardAdapterOptions {
  corpId: string;
  callbackToken: string;
  /**
   * Standard 43-character Base64 EncodingAESKey issued by WeCom (Enterprise WeChat).
   */
  encodingAesKey: string;
  sendTemplateCardFn?: (cardPayload: Record<string, unknown>) => Promise<{
    errcode: number;
    errmsg: string;
    response_code?: string;
  }>;
}

function pkcs7Pad32(buffer: Buffer): Buffer {
  const remainder = buffer.length % WECOM_BLOCK_SIZE;
  const padLen = remainder === 0 ? WECOM_BLOCK_SIZE : WECOM_BLOCK_SIZE - remainder;
  return Buffer.concat([buffer, Buffer.alloc(padLen, padLen)]);
}

function pkcs7Unpad32FailClosed(buffer: Buffer): Buffer {
  if (buffer.length === 0 || buffer.length % WECOM_BLOCK_SIZE !== 0) {
    throw new FailClosedError(
      "SIGNATURE_INVALID",
      "WeCom decrypted buffer is not aligned to 32-byte PKCS#7 block boundary",
    );
  }
  const padLen = buffer[buffer.length - 1] ?? 0;
  if (padLen < 1 || padLen > WECOM_BLOCK_SIZE || padLen > buffer.length) {
    throw new FailClosedError("SIGNATURE_INVALID", "Invalid WeCom PKCS#7 padding byte");
  }
  for (let i = buffer.length - padLen; i < buffer.length; i += 1) {
    if (buffer[i] !== padLen) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "Corrupted WeCom PKCS#7 padding bytes detected",
      );
    }
  }
  return buffer.subarray(0, buffer.length - padLen);
}

function extractXmlTag(xml: string, tagName: string): string | undefined {
  const cdataRegex = new RegExp(
    `<${tagName}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${tagName}>`,
    "i",
  );
  const cdataMatch = cdataRegex.exec(xml);
  if (cdataMatch?.[1] !== undefined) {
    return cdataMatch[1];
  }
  const plainRegex = new RegExp(`<${tagName}>([^<]*)<\\/${tagName}>`, "i");
  const plainMatch = plainRegex.exec(xml);
  return plainMatch?.[1];
}

/**
 * Enterprise WeChat (`WeCom`) Interactive Template Card Callback Adapter.
 * Implements the standard WeCom SHA-1 sorted signature verification and AES-256-CBC
 * (32-byte PKCS#7 + CorpID framing) encryption/decryption protocol as a pluggable extension point.
 */
export class WeComCardAdapter implements DecisionChannelAdapter {
  public readonly channel = "wecom-card" as const;
  private readonly corpId: string;
  private readonly callbackToken: string;
  private readonly aesKey: Buffer;
  private readonly aesIv: Buffer;
  private readonly sendTemplateCardFn?: WeComCardAdapterOptions["sendTemplateCardFn"];

  public constructor(options: WeComCardAdapterOptions) {
    const corpId = options.corpId.trim();
    const token = options.callbackToken.trim();
    const aesKeyRaw = options.encodingAesKey.trim();

    if (!corpId || !token) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        "WeComCardAdapter requires non-empty corpId and callbackToken",
      );
    }

    if (!/^[A-Za-z0-9+/]{43}$/.test(aesKeyRaw)) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "WeCom encodingAesKey must be an exact 43-character Base64 string",
      );
    }

    const decodedKey = Buffer.from(`${aesKeyRaw}=`, "base64");
    if (decodedKey.length !== 32) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        `Decoded WeCom AES key must be 32 bytes, got ${String(decodedKey.length)}`,
      );
    }

    this.corpId = corpId;
    this.callbackToken = token;
    this.aesKey = decodedKey;
    this.aesIv = decodedKey.subarray(0, 16);
    this.sendTemplateCardFn = options.sendTemplateCardFn;
  }

  public computeMsgSignature(timestamp: string, nonce: string, encryptedPayload: string): string {
    const sorted = [this.callbackToken, timestamp, nonce, encryptedPayload].sort().join("");
    return crypto.createHash("sha1").update(sorted, "utf8").digest("hex");
  }

  public verifyMsgSignature(
    timestamp: string,
    nonce: string,
    encryptedPayload: string,
    expectedSignature: string,
  ): void {
    const computed = this.computeMsgSignature(timestamp, nonce, encryptedPayload);
    if (!timingSafeHexEqual(computed, expectedSignature.trim())) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "WeCom msg_signature verification failed",
      );
    }
  }

  public encryptMessage(plaintext: string, random16Bytes?: Buffer): string {
    const prefix = random16Bytes ?? crypto.randomBytes(16);
    if (prefix.length !== 16) {
      throw new FailClosedError("SCHEMA_INVALID", "WeCom random prefix must be 16 bytes");
    }
    const msgBuf = Buffer.from(plaintext, "utf8");
    const corpBuf = Buffer.from(this.corpId, "utf8");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(msgBuf.length, 0);

    const framed = pkcs7Pad32(Buffer.concat([prefix, lenBuf, msgBuf, corpBuf]));
    const cipher = crypto.createCipheriv("aes-256-cbc", this.aesKey, this.aesIv);
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(framed), cipher.final()]).toString("base64");
  }

  public decryptMessage(encryptedBase64: string): string {
    if (!encryptedBase64 || encryptedBase64.length % 4 !== 0) {
      throw new FailClosedError("SIGNATURE_INVALID", "Malformed Base64 WeCom Encrypt payload");
    }

    let cipherBuf: Buffer;
    try {
      cipherBuf = Buffer.from(encryptedBase64, "base64");
    } catch (err) {
      throw new FailClosedError("SIGNATURE_INVALID", "Invalid Base64 in WeCom payload", {
        cause: err,
      });
    }

    if (cipherBuf.length === 0 || cipherBuf.length % 16 !== 0) {
      throw new FailClosedError("SIGNATURE_INVALID", "Invalid WeCom AES ciphertext length");
    }

    let decryptedRaw: Buffer;
    try {
      const decipher = crypto.createDecipheriv("aes-256-cbc", this.aesKey, this.aesIv);
      decipher.setAutoPadding(false);
      decryptedRaw = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
    } catch (err) {
      throw new FailClosedError("SIGNATURE_INVALID", "WeCom AES-256-CBC decryption failed", {
        cause: err,
      });
    }

    const unpadded = pkcs7Unpad32FailClosed(decryptedRaw);
    if (unpadded.length < 20) {
      throw new FailClosedError("SIGNATURE_INVALID", "WeCom decrypted frame truncated");
    }

    const msgLen = unpadded.readUInt32BE(16);
    const msgEnd = 20 + msgLen;
    if (msgEnd > unpadded.length) {
      throw new FailClosedError("SIGNATURE_INVALID", "WeCom frame length exceeds buffer");
    }

    const msgText = unpadded.subarray(20, msgEnd).toString("utf8");
    const receiveCorpId = unpadded.subarray(msgEnd).toString("utf8");

    if (receiveCorpId !== this.corpId) {
      throw new FailClosedError(
        "UNAUTHORIZED_ACTOR",
        `WeCom CorpID mismatch (expected "${this.corpId}", got "${receiveCorpId}")`,
      );
    }

    return msgText;
  }

  public buildTemplateCardPayload(ticket: DecisionTicket): Record<string, unknown> {
    return {
      msgtype: "template_card",
      template_card: {
        card_type: "button_interaction",
        main_title: {
          title: `Foundry Decision: ${ticket.reason}`,
          desc: `Task ${ticket.task_id} · SHA ${ticket.base_head_sha.slice(0, 12)}`,
        },
        sub_title_text: ticket.tldr,
        task_id: ticket.id,
        button_list: ticket.options.map((opt) => ({
          text: opt.label,
          style: opt.effect === "ABORT_TASK" ? 3 : 1,
          key: `foundry:v1:${ticket.id}:${opt.id}:${ticket.base_head_sha}`,
        })),
      },
    };
  }

  public async notifyTicket(ticket: DecisionTicket): Promise<OutboundNotificationResult> {
    if (!this.sendTemplateCardFn) {
      return {
        channel: this.channel,
        delivered: false,
        errorMessage: "WeCom outbound sendTemplateCardFn not configured",
      };
    }
    const resp = await this.sendTemplateCardFn(this.buildTemplateCardPayload(ticket));
    if (resp.errcode !== 0) {
      return {
        channel: this.channel,
        delivered: false,
        errorMessage: `WeCom API error ${String(resp.errcode)}: ${resp.errmsg}`,
      };
    }
    return {
      channel: this.channel,
      delivered: true,
      externalRef: resp.response_code ?? `wecom:${ticket.id}`,
    };
  }

  public async verifyAndParseWebhook(req: InboundWebhookRequest): Promise<ParsedWebhookOutcome> {
    const msgSignature = req.query.get("msg_signature") ?? "";
    const timestamp = req.query.get("timestamp") ?? "";
    const nonce = req.query.get("nonce") ?? "";

    if (!msgSignature || !timestamp || !nonce) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "Missing WeCom query signature parameters (msg_signature, timestamp, nonce)",
      );
    }

    // WeCom URL verification challenge (`GET` with encrypted `echostr`).
    if (req.method === "GET") {
      const echoStr = req.query.get("echostr") ?? "";
      if (!echoStr) {
        throw new FailClosedError("SCHEMA_INVALID", "Missing echostr on WeCom GET challenge");
      }
      this.verifyMsgSignature(timestamp, nonce, echoStr, msgSignature);
      const plainEcho = this.decryptMessage(echoStr);
      return {
        kind: "challenge",
        statusCode: 200,
        contentType: "text/plain; charset=utf-8",
        body: plainEcho,
      };
    }

    const rawText = req.rawBody.toString("utf8").trim();
    let encryptedEnvelope: string | undefined;

    if (rawText.startsWith("{")) {
      try {
        const parsed = JSON.parse(rawText) as Record<string, unknown>;
        if (typeof parsed.Encrypt === "string") {
          encryptedEnvelope = parsed.Encrypt;
        }
      } catch (err) {
        throw new FailClosedError("PARSE_FAILURE", "Invalid JSON in WeCom webhook envelope", {
          cause: err,
        });
      }
    } else {
      encryptedEnvelope = extractXmlTag(rawText, "Encrypt");
    }

    if (!encryptedEnvelope) {
      throw new FailClosedError("PARSE_FAILURE", "Missing <Encrypt> field in WeCom callback body");
    }

    this.verifyMsgSignature(timestamp, nonce, encryptedEnvelope, msgSignature);
    const decryptedText = this.decryptMessage(encryptedEnvelope).trim();

    let eventKey = "";
    let fromUser = "";
    let msgId = "";

    if (decryptedText.startsWith("{")) {
      let inner: Record<string, unknown>;
      try {
        inner = JSON.parse(decryptedText) as Record<string, unknown>;
      } catch (err) {
        throw new FailClosedError("PARSE_FAILURE", "Invalid decrypted WeCom JSON payload", {
          cause: err,
        });
      }
      eventKey = typeof inner.EventKey === "string" ? inner.EventKey : "";
      fromUser = typeof inner.FromUserName === "string" ? inner.FromUserName : "";
      msgId = typeof inner.MsgId === "string" ? inner.MsgId : "";
    } else {
      eventKey = extractXmlTag(decryptedText, "EventKey") ?? "";
      fromUser = extractXmlTag(decryptedText, "FromUserName") ?? "";
      msgId =
        extractXmlTag(decryptedText, "MsgId") ??
        extractXmlTag(decryptedText, "ResponseCode") ??
        "";
    }

    if (!eventKey.startsWith("foundry:v1:")) {
      return { kind: "ignored", reason: "non-foundry WeCom event" };
    }

    const parts = eventKey.split(":");
    const ticketId = parts[2] ?? "";
    const selectedOptionId = parts[3] ?? "";
    const reviewedHeadSha = parts[4] ?? "";

    if (!ticketId || !selectedOptionId || !reviewedHeadSha || !fromUser) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        `Incomplete WeCom template_card EventKey "${eventKey}" or missing FromUserName`,
      );
    }

    const deliveryKey = msgId || `${timestamp}:${nonce}:${ticketId}`;

    return {
      kind: "decision",
      ticketId,
      selectedOptionId,
      actorId: `wecom:${fromUser}`,
      deliveryId: `wecom:${deliveryKey}`,
      reviewedHeadSha,
    };
  }
}
