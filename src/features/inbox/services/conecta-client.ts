// Conecta (Tecnolink) connector — WhatsApp channel (Fase 3 of
// BLUEPRINT-ampliacion-multicanal). Pure `fetch`, like every other provider.
//
// API reference (blueprint + provider docs):
// - Base https://api.conecta.tecnolink.net
// - Auth on EVERY call: `Authorization: Bearer ck_org_…` AND the header
//   `Conecta-Client: cli_…` (the organization key alone is not enough).
// - Connect a number: POST /v1/connect-links {channel, redirect_url} → the
//   merchant authorizes → `account.updated` webhook carries the account.
// - Send: POST /v1/accounts/{accountId}/messages — Idempotency-Key header is
//   MANDATORY (uuid per operation). Message types: text, image, template…
//   Meta-shaped bodies, like Kapso.
// - Webhook registration: PUT /v1/webhook {webhook_url} → answers with the
//   signing secret `whsec_…` (rotation via rotate_secret).
// - Templates: GET/POST /v1/whatsapp/{accountId}/templates (Meta format).

export const CONECTA_BASE = "https://api.conecta.tecnolink.net";

export class ConectaError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "ConectaError";
    this.status = status;
    this.body = body;
  }
}

/** Pulls a human message out of Conecta's error envelope. */
function extractErrorMessage(body: unknown): string | null {
  if (typeof body === "object" && body !== null) {
    const rec = body as Record<string, unknown>;
    if (typeof rec.error === "string") return rec.error;
    if (typeof rec.message === "string") return rec.message;
    if (typeof rec.code === "string") return rec.code;
  }
  return null;
}

/** True when the API rejected the send because the 24 h window is closed. */
export function isOutsideWindowError(err: unknown): boolean {
  return err instanceof ConectaError && err.status === 422;
}

async function conectaFetch(
  url: string,
  auth: { orgKey: string; clientId: string },
  init: RequestInit,
  context: string,
  idempotencyKey?: string,
): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${auth.orgKey}`,
      "Conecta-Client": auth.clientId,
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Non-JSON error pages happen on 5xx; keep body null.
  }
  if (!response.ok) {
    const reason = extractErrorMessage(body) ?? response.statusText;
    throw new ConectaError(
      `[conecta] ${context} failed (${response.status}): ${reason}`,
      response.status,
      body,
    );
  }
  return body;
}

export interface ConectaCredentials {
  orgKey: string;
  clientId: string;
}

export interface ConectaAccount {
  accountId: string;
  displayName: string | null;
  phoneNumber: string | null;
  status: string | null;
}

/** Connected accounts — doubles as the connection test (like Kapso's list). */
export async function listAccounts(
  auth: ConectaCredentials,
): Promise<ConectaAccount[]> {
  const data = (await conectaFetch(
    `${CONECTA_BASE}/v1/accounts`,
    auth,
    { method: "GET" },
    "list accounts",
  )) as { data?: unknown };
  const rows = Array.isArray((data as { data?: unknown[] })?.data)
    ? ((data as { data: unknown[] }).data as Record<string, unknown>[])
    : Array.isArray(data)
      ? (data as Record<string, unknown>[])
      : [];
  return rows
    .map((r) => ({
      accountId: typeof r.id === "string" ? r.id : String(r.account_id ?? ""),
      displayName:
        typeof r.display_name === "string" ? r.display_name : null,
      phoneNumber:
        typeof r.phone_number === "string" ? r.phone_number : null,
      status: typeof r.status === "string" ? r.status : null,
    }))
    .filter((a) => a.accountId !== "");
}

export interface ConnectLink {
  url: string;
  linkId: string | null;
}

/**
 * The number-connection link (T-3.1.1): the merchant opens it, authorizes the
 * WhatsApp Business number, and Conecta fires `account.updated`. `redirectUrl`
 * is where the browser lands after authorizing (our callback with ?wsid=).
 */
export async function createConnectLink(params: {
  auth: ConectaCredentials;
  redirectUrl: string;
}): Promise<ConnectLink> {
  const data = (await conectaFetch(
    `${CONECTA_BASE}/v1/connect-links`,
    params.auth,
    {
      method: "POST",
      body: JSON.stringify({
        channel: "whatsapp",
        redirect_url: params.redirectUrl,
      }),
    },
    "create connect link",
  )) as Record<string, unknown>;
  const inner =
    typeof data.data === "object" && data.data !== null
      ? (data.data as Record<string, unknown>)
      : data;
  const url =
    typeof inner.url === "string"
      ? inner.url
      : (typeof inner.connect_url === "string" ? inner.connect_url : null);
  if (!url) {
    throw new ConectaError(
      "[conecta] connect link response has no url",
      500,
      data,
    );
  }
  return {
    url,
    linkId: typeof inner.id === "string" ? inner.id : null,
  };
}

export interface SendTextResult {
  /** Conecta's message id — what message.status comes back keyed by */
  messageId: string;
}

function extractMessageId(data: unknown): string {
  const rec =
    typeof data === "object" && data !== null
      ? (data as Record<string, unknown>)
      : {};
  const inner =
    typeof rec.data === "object" && rec.data !== null
      ? (rec.data as Record<string, unknown>)
      : rec;
  for (const key of ["id", "message_id", "messageId", "wamid"]) {
    if (typeof inner[key] === "string") return inner[key] as string;
  }
  const messages = Array.isArray(inner.messages)
    ? (inner.messages as Record<string, unknown>[])
    : [];
  const first = messages[0];
  if (first && typeof first.id === "string") return first.id;
  throw new ConectaError("[conecta] send response has no message id", 500, data);
}

/**
 * Sends a free-text message inside the 24 h window. `to` is the contact's
 * phone in E.164 — exactly what our webhook stores. Idempotency-Key is
 * mandatory: a uuid per send, so a retried request replays the original
 * answer instead of double-messaging the client.
 */
export async function sendText(params: {
  auth: ConectaCredentials;
  accountId: string;
  to: string;
  body: string;
}): Promise<SendTextResult> {
  const data = await conectaFetch(
    `${CONECTA_BASE}/v1/accounts/${params.accountId}/messages`,
    params.auth,
    {
      method: "POST",
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: params.to,
        type: "text",
        text: { body: params.body },
      }),
    },
    "send text",
    crypto.randomUUID(),
  );
  return { messageId: extractMessageId(data) };
}

/** FLAT parameters per component (Conecta takes Meta's template shape). */
export type TemplateComponents = Array<{
  type: "header" | "body" | "footer" | "button";
  parameters: Array<{ type: "text"; text: string }>;
}>;

/**
 * Sends an approved template — the ONLY thing that goes out past the 24 h
 * window. Conecta formats it like Meta (name, language, flat components).
 */
export async function sendTemplate(params: {
  auth: ConectaCredentials;
  accountId: string;
  to: string;
  templateName: string;
  language?: string;
  components?: TemplateComponents;
}): Promise<SendTextResult> {
  const data = await conectaFetch(
    `${CONECTA_BASE}/v1/accounts/${params.accountId}/messages`,
    params.auth,
    {
      method: "POST",
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: params.to,
        type: "template",
        template: {
          name: params.templateName,
          language: { code: params.language ?? "es" },
          components: params.components ?? [],
        },
      }),
    },
    "send template",
    crypto.randomUUID(),
  );
  return { messageId: extractMessageId(data) };
}

/**
 * Registers this app as Conecta's webhook for the organization (T-3.2.3, one
 * time). Conecta answers with the signing secret — the caller stores it
 * encrypted as the integration's webhook_signing_secret.
 */
export async function registerWebhook(params: {
  auth: ConectaCredentials;
  webhookUrl: string;
}): Promise<{ secret: string | null }> {
  const data = (await conectaFetch(
    `${CONECTA_BASE}/v1/webhook`,
    params.auth,
    {
      method: "PUT",
      body: JSON.stringify({ webhook_url: params.webhookUrl }),
    },
    "register webhook",
  )) as Record<string, unknown>;
  const inner =
    typeof data.data === "object" && data.data !== null
      ? (data.data as Record<string, unknown>)
      : data;
  const secret =
    typeof inner.secret === "string"
      ? inner.secret
      : (typeof inner.webhook_secret === "string"
          ? inner.webhook_secret
          : null);
  return { secret };
}
