// Zernio connector — Instagram + Facebook DMs (Fase 2 of
// BLUEPRINT-ampliacion-multicanal). Pure `fetch`, like every other provider in
// this app: no `@zernio/node` dependency, the REST surface is small.
//
// Docs: https://docs.zernio.com (every page also as .md). Every shape below is
// copied from them: the first version guessed the responses, so its tests
// passed against the guesses (auditoría 2026-12-04, hallazgos C2, C3, H6, M6).
//
// - Base URL https://zernio.com/api/v1, auth `Authorization: Bearer <apiKey>`.
// - Profiles (/multi-tenant): one per customer, `externalId` = our workspace
//   id. GET /v1/profiles?externalId=… → `{ profiles: [{ _id, externalId }] }`;
//   POST /v1/profiles → 201 `{ profile: { _id, … } }`. A repeated externalId
//   answers 409 `profile_external_id_conflict` with `details.existingProfileId`.
// - Accounts: GET /v1/accounts?profileId=… → `{ accounts: [{ _id, platform,
//   username, isActive }] }`.
// - Sending = POST /v1/inbox/conversations/{conversationId}/messages with
//   `accountId` + `message`. The create-conversation endpoint does NOT take
//   Instagram or Facebook (PLATFORM_NOT_SUPPORTED), so the contact writes
//   first and we answer inside the conversation every inbound message carries
//   (`message.conversationId`).
// - The send answers 200 `{ success, data: { messageId, conversationId } }`;
//   `messageId` is the platform id that message.sent/delivered/read/failed
//   bring back as `message.platformMessageId`.
// - Connect = GET /v1/connect/{platform}?profileId&redirect_url → `authUrl`;
//   the params we add to `redirect_url` are kept.
// - Webhooks = POST /v1/webhooks/settings `{ name, url, events, secret }`. The
//   secret is ours to generate ("Zernio signs with that secret and never
//   generates one for you"). Endpoints live per Zernio team, 50 at most.

export const ZERNIO_BASE = "https://zernio.com/api/v1";

/** Platforms this connector answers DMs on (Zernio's own platform names). */
export const ZERNIO_DM_PLATFORMS = ["instagram", "facebook"] as const;
export type ZernioDmPlatform = (typeof ZERNIO_DM_PLATFORMS)[number];

/** The inbox events this connector handles (docs.zernio.com/webhooks/inbox). */
export const ZERNIO_INBOX_EVENTS = [
  "message.received",
  "message.sent",
  "message.delivered",
  "message.read",
  "message.failed",
] as const;

/** Name of the workspace's Zernio profile, as Zernio's dashboard shows it. */
export function zernioProfileName(workspaceId: string): string {
  return `Chat Korevux ${workspaceId.slice(0, 8)}`;
}

export class ZernioError extends Error {
  status: number;
  body: unknown;
  /** Zernio's stable machine-readable reason (`code`), when it sent one. */
  code: string | null;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "ZernioError";
    this.status = status;
    this.body = body;
    const code = asRecord(body)?.code;
    this.code = typeof code === "string" ? code : null;
  }
}

/** Pulls a human message out of Zernio's error envelope. */
function extractErrorMessage(body: unknown): string | null {
  if (typeof body === "object" && body !== null) {
    const rec = body as Record<string, unknown>;
    if (typeof rec.error === "string") return rec.error;
    if (typeof rec.message === "string") return rec.message;
    if (typeof rec.code === "string") return rec.code;
  }
  return null;
}

async function zernioFetch(
  url: string,
  apiKey: string,
  init: RequestInit,
  context: string,
): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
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
    throw new ZernioError(
      `[zernio] ${context} failed (${response.status}): ${reason}`,
      response.status,
      body,
    );
  }
  return body;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export interface ConnectUrl {
  authUrl: string;
}

/**
 * Starts the OAuth flow: GET /v1/connect/{platform}. `scopes=messaging` keeps
 * the consent screen to what the inbox needs — asking for posting or
 * analytics the bot never uses only spooks the merchant.
 *
 * `profileId` is the Zernio profile (one per workspace — multi-tenant model,
 * docs.zernio.com/multi-tenant). Create it with `ensureProfile` below.
 */
export async function getConnectUrl(params: {
  apiKey: string;
  platform: ZernioDmPlatform;
  profileId: string;
  redirectUrl: string;
}): Promise<ConnectUrl> {
  const query = new URLSearchParams({
    profileId: params.profileId,
    scopes: "messaging",
    redirect_url: params.redirectUrl,
  });
  const data = (await zernioFetch(
    `${ZERNIO_BASE}/connect/${params.platform}?${query}`,
    params.apiKey,
    { method: "GET" },
    "connect url",
  )) as Record<string, unknown>;
  const authUrl = typeof data?.authUrl === "string" ? data.authUrl : null;
  if (!authUrl) {
    // A 2xx without authUrl is an API contract break, not a user error.
    throw new ZernioError(
      "[zernio] connect url response has no authUrl",
      500,
      data,
    );
  }
  return { authUrl };
}

export interface ZernioProfile {
  id: string;
  externalId: string | null;
}

function profileIdOf(row: Record<string, unknown>): string | null {
  return asString(row._id) ?? asString(row.id);
}

/**
 * The workspace's profile in a list answer. The documented key is
 * `profiles`; `data` is read too in case an older answer used it. Several
 * team members can each own a profile with the same externalId: the first
 * one that carries ours wins.
 */
function findProfile(body: unknown, workspaceId: string): ZernioProfile | null {
  const envelope = asRecord(body);
  const rows = [envelope?.profiles, envelope?.data].find(Array.isArray) as
    | unknown[]
    | undefined;
  const found = (rows ?? [])
    .map(asRecord)
    .find((r) => r && r.externalId === workspaceId && profileIdOf(r));
  return found ? { id: profileIdOf(found) as string, externalId: workspaceId } : null;
}

/**
 * Finds the workspace's profile by its externalId (= workspace id), creating
 * it on first use. This is what makes one Zernio account serve many tenants:
 * every connected account and webhook event carries the profile back.
 *
 * A profile that comes back under another externalId is never used: it would
 * be another customer's.
 */
export async function ensureProfile(params: {
  apiKey: string;
  workspaceId: string;
  name: string;
}): Promise<ZernioProfile> {
  const list = () =>
    zernioFetch(
      `${ZERNIO_BASE}/profiles?externalId=${encodeURIComponent(params.workspaceId)}`,
      params.apiKey,
      { method: "GET" },
      "list profiles",
    );
  const existing = findProfile(await list(), params.workspaceId);
  if (existing) return existing;

  const create = (name: string) =>
    zernioFetch(
      `${ZERNIO_BASE}/profiles`,
      params.apiKey,
      {
        method: "POST",
        body: JSON.stringify({ name, externalId: params.workspaceId }),
      },
      "create profile",
    );

  let created: unknown;
  try {
    created = await create(params.name);
  } catch (err) {
    if (!(err instanceof ZernioError) || err.status !== 409) throw err;
    if (err.code === "profile_name_conflict") {
      // The name is only a dashboard label and another workspace's profile
      // already has it: the whole id makes it unique.
      created = await create(`${params.name} ${params.workspaceId}`);
    } else {
      // `profile_external_id_conflict`: another request created our profile
      // a moment ago (a retried signup). Read it back instead of trusting
      // the id the error names.
      const raced = findProfile(await list(), params.workspaceId);
      if (!raced) throw err;
      return raced;
    }
  }

  const profile = asRecord(asRecord(created)?.profile) ?? asRecord(created);
  const id = profile ? profileIdOf(profile) : null;
  if (!profile || !id) {
    throw new ZernioError(
      "[zernio] create profile response has no profile._id",
      500,
      created,
    );
  }
  if (profile.externalId !== params.workspaceId) {
    throw new ZernioError(
      "[zernio] created profile does not carry this workspace's externalId",
      500,
      created,
    );
  }
  return { id, externalId: params.workspaceId };
}

export interface ZernioAccount {
  accountId: string;
  platform: string;
  username: string | null;
  isActive: boolean;
  profileId: string | null;
}

/**
 * Connected accounts — doubles as the connection test (like Kapso's list).
 * With `profileId` only that profile's accounts come back: with one API key
 * shared by several customers, a customer must only ever see their own.
 */
export async function listAccounts(
  apiKey: string,
  opts?: { profileId?: string },
): Promise<ZernioAccount[]> {
  const query = opts?.profileId
    ? `?profileId=${encodeURIComponent(opts.profileId)}`
    : "";
  const body = await zernioFetch(
    `${ZERNIO_BASE}/accounts${query}`,
    apiKey,
    { method: "GET" },
    "list accounts",
  );
  const envelope = asRecord(body);
  const rows = [envelope?.accounts, envelope?.data].find(Array.isArray) as
    | unknown[]
    | undefined;
  return (rows ?? [])
    .map(asRecord)
    .filter((r): r is Record<string, unknown> => r !== null)
    .map((r) => ({
      accountId: asString(r._id) ?? asString(r.id) ?? "",
      platform: asString(r.platform) ?? "",
      username: asString(r.username),
      isActive: r.isActive !== false,
      profileId: asString(r.profileId),
    }))
    .filter((a) => a.accountId !== "");
}

/** True when `accountId` is one of the profile's connected accounts. */
export async function accountBelongsToProfile(params: {
  apiKey: string;
  profileId: string;
  accountId: string;
}): Promise<boolean> {
  const accounts = await listAccounts(params.apiKey, { profileId: params.profileId });
  return accounts.some((a) => a.accountId === params.accountId);
}

export interface SendTextResult {
  /** Platform message id — what message.sent/delivered/read/failed come back with */
  messageId: string;
  conversationId: string | null;
}

/**
 * Sends a text inside an existing conversation: POST
 * /v1/inbox/conversations/{conversationId}/messages. On Instagram and
 * Facebook the CONTACT writes first, and the conversation every inbound
 * message carries is the one we answer.
 */
export async function sendText(params: {
  apiKey: string;
  accountId: string;
  conversationId: string;
  body: string;
}): Promise<SendTextResult> {
  const data = await zernioFetch(
    `${ZERNIO_BASE}/inbox/conversations/${encodeURIComponent(params.conversationId)}/messages`,
    params.apiKey,
    {
      method: "POST",
      // One key per send: a retry replays the original 200 instead of
      // sending the message twice.
      headers: { "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({
        accountId: params.accountId,
        message: params.body,
      }),
    },
    "send message",
  );
  const payload = asRecord(asRecord(data)?.data) ?? asRecord(data) ?? {};
  const messageId = asString(payload.messageId);
  if (!messageId) {
    throw new ZernioError("[zernio] send response has no data.messageId", 500, data);
  }
  return {
    messageId,
    conversationId: asString(payload.conversationId),
  };
}

// ─── Webhook endpoint ────────────────────────────────────────────────────────

export interface ZernioWebhookRegistration {
  webhookId: string;
  /** The secret deliveries are signed with: the caller stores it. */
  secret: string;
  /** False when an existing endpoint for this profile was reused. */
  created: boolean;
}

type WebhookRow = Record<string, unknown>;

/** An endpoint delivers a profile's events when it is unscoped or lists the profile. */
function coversProfile(webhook: WebhookRow, profileId: string): boolean {
  const scoped = Array.isArray(webhook.profileIds) ? webhook.profileIds : [];
  return scoped.length === 0 || scoped.includes(profileId);
}

/**
 * Makes sure Zernio delivers the inbox events of `profileId` to `url`, and
 * returns the secret they are signed with (the caller stores it: the webhook
 * route verifies every event against it).
 *
 * Webhook endpoints live per Zernio team. With one API key shared by several
 * customers every endpoint would receive every profile's events, so a new
 * endpoint is scoped to this one profile (`profileIds`) — and each customer
 * keeps a secret of their own.
 *
 * An endpoint that already delivers to this profile (unscoped, or scoped to
 * it) is reused rather than duplicated: two endpoints on one URL would bring
 * every event twice, and the copy signed with the other secret could never
 * verify. It is re-enabled and subscribed to the missing events if needed.
 */
export async function registerInboxWebhook(params: {
  apiKey: string;
  /** Our public endpoint. No ?wsid: events route by the profile's externalId. */
  url: string;
  profileId: string;
  /** Dashboard label, 50 characters at most. */
  name: string;
  /** Generated by the app: Zernio never generates one. */
  secret: string;
  events?: readonly string[];
}): Promise<ZernioWebhookRegistration> {
  const events = [...(params.events ?? ZERNIO_INBOX_EVENTS)];
  const url = params.url.trim();
  const name = params.name.trim().slice(0, 50);

  const listed = await zernioFetch(
    `${ZERNIO_BASE}/webhooks/settings`,
    params.apiKey,
    { method: "GET" },
    "list webhooks",
  );
  const envelope = asRecord(listed);
  const rows = [envelope?.webhooks, envelope?.data].find(Array.isArray) as
    | unknown[]
    | undefined;
  const existing = (rows ?? [])
    .map(asRecord)
    .filter((w): w is WebhookRow => w !== null)
    .filter((w) => asString(w.url)?.trim() === url && coversProfile(w, params.profileId));

  if (existing.length > 0) {
    const webhook = existing[0];
    const webhookId = asString(webhook._id) ?? asString(webhook.id);
    const secret = asString(webhook.secret);
    if (!webhookId || !secret) {
      // The list shows the secret only to the team owner's and admins' keys.
      throw new ZernioError(
        "[zernio] an endpoint for this URL exists but its secret is not visible to this API key",
        403,
        { code: "webhook_secret_hidden" },
      );
    }
    const subscribed = Array.isArray(webhook.events)
      ? webhook.events.map(String)
      : [];
    const missing = events.filter((event) => !subscribed.includes(event));
    if (webhook.isActive === false || missing.length > 0) {
      await zernioFetch(
        `${ZERNIO_BASE}/webhooks/settings`,
        params.apiKey,
        {
          method: "PUT",
          // Only the fields that need to change: url and secret stay as they are.
          body: JSON.stringify({
            webhookId,
            ...(missing.length > 0
              ? { events: [...new Set([...subscribed, ...events])] }
              : {}),
            ...(webhook.isActive === false ? { isActive: true } : {}),
          }),
        },
        "update webhook",
      );
    }
    return { webhookId, secret, created: false };
  }

  const created = await zernioFetch(
    `${ZERNIO_BASE}/webhooks/settings`,
    params.apiKey,
    {
      method: "POST",
      body: JSON.stringify({
        name,
        url,
        events,
        secret: params.secret,
        profileIds: [params.profileId],
      }),
    },
    "create webhook",
  );
  const webhookId = asString(asRecord(asRecord(created)?.webhook)?._id);
  if (!webhookId) {
    throw new ZernioError(
      "[zernio] create webhook response has no webhook._id",
      500,
      created,
    );
  }
  return { webhookId, secret: params.secret, created: true };
}
