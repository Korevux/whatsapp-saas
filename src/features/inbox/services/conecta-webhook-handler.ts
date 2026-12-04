// Conecta webhook handler — signature verification + event parsing (Fase 3).
// Mirrors kapso-webhook-handler.ts so the route stays a near-copy.
//
// Contract (blueprint reference):
// - Events: message.received, message.status, message.echo,
//   account.updated/disconnected/token_expiring.
// - Signature: `Conecta-Signature: t=<unix>,v1=<hex>` = HMAC-SHA256 of
//   "<t>.<rawBody>" with the endpoint secret, tolerance ±5 minutes. Multiple
//   v1 values can arrive (secret rotation) — any match is valid.
// - Payload shapes follow Meta's Cloud API conventions (message.from, id,
//   type, text.body…), parsed defensively like Kapso's.

import { createHmac, timingSafeEqual } from "node:crypto";
import { extractWebhookError, type WhatsAppError } from "./whatsapp-errors";
import { inboundContentText } from "./inbound-content";

/** Conecta's anti-replay window: signatures older than 5 minutes are dead. */
const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

/**
 * Verifies `Conecta-Signature: t=<unix>,v1=<hex>[,v1=<hex>…]`.
 *
 * IMPORTANT: `rawBody` must be the exact bytes as received (request.text()).
 * The signed material is "<t>.<rawBody>", not the body alone.
 */
export function verifyConectaSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  try {
    if (!header) return false;

    const parts = header.split(",").map((piece) => piece.trim());
    let timestamp: number | null = null;
    const versions: string[] = [];
    for (const piece of parts) {
      const eq = piece.indexOf("=");
      if (eq <= 0) continue;
      const key = piece.slice(0, eq);
      const value = piece.slice(eq + 1);
      if (key === "t") {
        const parsed = Number(value);
        if (Number.isInteger(parsed) && parsed > 0) timestamp = parsed;
      } else if (key === "v1" && /^[0-9a-f]+$/i.test(value)) {
        versions.push(value.toLowerCase());
      }
    }
    if (timestamp === null || versions.length === 0) return false;

    // Anti-replay: the timestamp must be within the tolerance window.
    if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) {
      return false;
    }

    const expected = createHmac("sha256", secret)
      .update(`${timestamp}.${rawBody}`)
      .digest("hex");

    const a = Buffer.from(expected, "utf8");
    return versions.some((version) => {
      const b = Buffer.from(version, "utf8");
      if (a.length !== b.length) return false;
      return timingSafeEqual(a, b);
    });
  } catch {
    return false;
  }
}

export interface NormalizedInbound {
  /** The connected account that received the message (routing check) */
  accountId: string | null;
  /** Sender phone number (E.164) */
  from: string;
  type: string;
  /** The provider's own message type, before clamping (e.g. "reaction"). */
  rawType: string;
  text: string | null;
  /** WhatsApp message id — our dedupe key (messages.wamid) */
  wamid: string;
  customerName: string | null;
  createTime: string;
  /** Download URL, when the payload carries one (may be signed and expiring) */
  mediaLink: string | null;
  mediaId: string | null;
  mediaMime: string | null;
  mediaFilename: string | null;
  transcript: string | null;
}

/** Inbound message types that carry a downloadable media payload. */
const MEDIA_TYPES = ["image", "audio", "voice", "video", "document", "sticker"];

/** Valid public.message_type enum values — the DB rejects anything else. */
const MESSAGE_TYPE_ENUM = new Set([
  "text",
  "audio",
  "image",
  "document",
  "video",
  "sticker",
  "location",
  "template",
  "system",
]);

function toMessageType(raw: string): string {
  if (raw === "voice") return "audio";
  return MESSAGE_TYPE_ENUM.has(raw) ? raw : "text";
}

function toIsoTimestamp(raw: unknown): string {
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    const ms = Number(raw) * 1000;
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return new Date(raw * 1000).toISOString();
  }
  if (typeof raw === "string" && raw) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** Resolves the event name: the header, then the body's own fields. */
export function resolveEventName(header: string | null, body: unknown): string | null {
  if (header && header.trim()) return header.trim();
  const event = asRecord(body);
  return asString(event?.type) ?? asString(event?.event);
}

/**
 * Parses a `message.received` event. Returns null when it is not an inbound
 * message or is missing its essentials (from + message id).
 */
export function parseInbound(
  body: unknown,
  eventName: string | null,
): NormalizedInbound | null {
  try {
    if (eventName !== "message.received") return null;
    const event = asRecord(body);
    if (!event) return null;

    const message = asRecord(event.message);
    if (!message) return null;

    const wamid =
      asString(message.id) ?? asString(message.message_id) ?? asString(event.wamid);
    if (!wamid) return null;

    const from = asString(message.from) ?? asString(event.from);
    if (!from) return null;

    const account = asRecord(event.account);
    const accountId = asString(account?.id) ?? asString(event.account_id);

    const conversation = asRecord(event.conversation);

    const msgType = asString(message.type) ?? "unknown";
    const createTime = toIsoTimestamp(
      message.timestamp ?? event.timestamp,
    );

    const customerName =
      asString(asRecord(conversation)?.contact_name) ??
      asString(asRecord(message.conecta)?.contact_name) ??
      asString(asRecord(asRecord(event.conecta))?.contact_name);

    let text: string | null = null;
    let mediaLink: string | null = null;
    let mediaId: string | null = null;
    let mediaMime: string | null = null;
    let mediaFilename: string | null = null;

    if (msgType === "text") {
      text = asString(asRecord(message.text)?.body) ?? asString(message.text);
    } else if (MEDIA_TYPES.includes(msgType)) {
      // Meta-shaped: message.image = { id, mime_type, caption, link … }.
      const mediaObj =
        asRecord(message[msgType]) ?? asRecord(message.media);
      if (mediaObj) {
        mediaId = asString(mediaObj.id);
        mediaMime = asString(mediaObj.mime_type) ?? asString(mediaObj.mimeType);
        mediaFilename = asString(mediaObj.filename);
        mediaLink = asString(mediaObj.link) ?? asString(mediaObj.url);
        const caption = asString(mediaObj.caption);
        if (caption?.trim()) text = caption;
      }
      if (text === null) text = "[Multimedia]";
    } else {
      // Button taps, list replies, locations…
      text = inboundContentText(message, msgType);
    }

    // Conecta may pre-transcribe voice notes (like Kapso) — same envelope.
    const conectaMeta = asRecord(message.conecta);
    const transcriptObj = asRecord(conectaMeta?.transcript);
    const transcript =
      asString(transcriptObj?.text) ?? asString(conectaMeta?.transcript);

    return {
      accountId,
      from,
      type: toMessageType(msgType),
      rawType: msgType,
      text,
      wamid,
      customerName,
      createTime,
      mediaLink,
      mediaId,
      mediaMime,
      mediaFilename,
      transcript,
    };
  } catch {
    return null;
  }
}

export interface OutboundEcho {
  /** Contact phone the business replied to */
  to: string;
  /** WhatsApp message ID of the human's message */
  wamid: string;
  type: string;
  text: string | null;
  createTime: string;
  accountId: string | null;
  /** Always null: Conecta routes by account, not Meta phone_number_id */
  phoneNumberId: string | null;
}

/**
 * Parses a `message.echo` — a human answering from the WhatsApp Business App
 * on their phone (coexistence). Without this, the bot would happily reply on
 * top of a person already handling the chat. Returns null for anything else.
 */
export function parseOutboundEcho(
  body: unknown,
  eventName: string | null,
): OutboundEcho | null {
  try {
    if (eventName !== "message.echo") return null;
    const event = asRecord(body);
    if (!event) return null;

    const message = asRecord(event.message);
    if (!message) return null;

    const wamid = asString(message.id) ?? asString(message.message_id);
    if (!wamid) return null;

    const conversation = asRecord(event.conversation);
    const to = asString(message.to) ?? asString(conversation?.phone_number);
    if (!to) return null;

    const msgType = asString(message.type) ?? "unknown";

    let text: string | null = null;
    if (msgType === "text") {
      text = asString(asRecord(message.text)?.body) ?? asString(message.text);
    } else {
      const mediaObj = asRecord(message[msgType]);
      const caption = asString(mediaObj?.caption);
      text = caption?.trim() ? caption : "[Multimedia]";
    }

    return {
      to,
      wamid,
      type: toMessageType(msgType),
      text,
      createTime: toIsoTimestamp(message.timestamp ?? event.timestamp),
      accountId:
        asString(asRecord(event.account)?.id) ?? asString(event.account_id),
      phoneNumberId: null,
    };
  } catch {
    return null;
  }
}

/** Status events Conecta emits for outbound messages, mapped to our statuses. */
const STATUS_EVENTS: Record<string, string> = {
  "message.status": "status",
  "message.sent": "sent",
  "message.delivered": "delivered",
  "message.read": "read",
  "message.failed": "failed",
};

const STATUS_VALUES = new Set(["sent", "delivered", "read", "failed"]);

export interface ParsedStatus {
  wamid: string;
  status: string;
  /** Only on 'failed': why, already translated for the team. */
  error: WhatsAppError | null;
}

/**
 * Parses a `message.status` event (or a split sent/delivered/read one, if
 * Conecta ever sends them separately). The status may ride as event.status or
 * message.status. Returns null when no status or no message id is found.
 */
export function parseStatusUpdate(
  body: unknown,
  eventName: string | null,
): ParsedStatus | null {
  try {
    if (!eventName || !(eventName in STATUS_EVENTS)) return null;
    const event = asRecord(body);
    if (!event) return null;

    const message = asRecord(event.message);
    const wamid =
      asString(message?.id) ??
      asString(message?.message_id) ??
      asString(event.message_id);
    if (!wamid) return null;

    const rawStatus =
      asString(event.status) ??
      asString(message?.status) ??
      (eventName !== "message.status" ? STATUS_EVENTS[eventName] : null);
    const status = rawStatus && STATUS_VALUES.has(rawStatus) ? rawStatus : null;
    if (!status) return null;

    // A 'failed' without a reason is the silent red icon — same rule as
    // Kapso: always produce a WhatsAppError, walking the envelope candidates.
    let error: WhatsAppError | null = null;
    if (status === "failed") {
      error =
        extractWebhookError(event) ??
        ({
          code: null,
          message: "Conecta/Meta rechazó el envío",
          retryable: false,
          detail: null,
          source: "webhook",
          httpStatus: null,
          fbtraceId: null,
        } satisfies WhatsAppError);
    }
    return { wamid, status, error };
  } catch {
    return null;
  }
}

/** True when the event is one of Conecta's outbound status events. */
export function isStatusEvent(eventName: string | null): boolean {
  return eventName !== null && eventName in STATUS_EVENTS;
}

/**
 * Parses account health events (`account.disconnected`,
 * `account.token_expiring`) so the workspace can be alerted to reconnect.
 * Returns null for everything else.
 */
export function parseAccountHealth(
  body: unknown,
  eventName: string | null,
): { accountId: string | null; event: string } | null {
  if (
    eventName !== "account.disconnected" &&
    eventName !== "account.token_expiring"
  ) {
    return null;
  }
  const event = asRecord(body);
  const account = asRecord(event?.account);
  return {
    accountId:
      asString(account?.id) ?? asString(event?.account_id) ?? null,
    event: eventName,
  };
}
