import assert from "node:assert/strict";
import { test } from "node:test";
import {
  accountBelongsToProfile,
  ensureProfile,
  getConnectUrl,
  listAccounts,
  registerInboxWebhook,
  sendText,
  zernioProfileName,
  ZERNIO_INBOX_EVENTS,
  ZernioError,
} from "./zernio-client.ts";

// El cliente de Zernio contra las respuestas de su documentación oficial
// (docs.zernio.com). La versión anterior probaba contra respuestas
// "supuestas": por eso pasaba todo y fallaba en vivo (C2, C3, H6, M6).

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
let calls: Call[] = [];
/** What the next call answers: a status and a JSON body. */
let answers: Array<{ status: number; body: unknown }> = [];

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const headers: Record<string, string> = {};
  // Header names come lowercased from Headers, as they will be looked up.
  new Headers(init?.headers).forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  calls.push({
    url: String(input),
    method: init?.method ?? "GET",
    headers,
    body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
  });
  const next = answers.shift() ?? { status: 200, body: {} };
  return new Response(JSON.stringify(next.body), { status: next.status });
}) as typeof fetch;
test.after(() => {
  globalThis.fetch = realFetch;
});

const KEY = "sk_test";
const WS = "11111111-1111-4111-8111-111111111111";

function reset(...next: Array<{ status: number; body: unknown }>) {
  calls = [];
  answers = [...next];
}
const ok = (body: unknown) => ({ status: 200, body });

test("el perfil se llama con el nombre del producto y el id del workspace", () => {
  assert.equal(zernioProfileName(WS), "Chat Korevux 11111111");
});

// ── ensureProfile ────────────────────────────────────────────────────────────

test("ensureProfile: el perfil ya existe → viene bajo `profiles` con `_id`, y no se crea otro", async () => {
  reset(
    ok({
      // docs.zernio.com/profiles/list-profiles
      profiles: [
        { _id: "66a1f0c2a4b9d3e8f1a2b3c4", name: "Default", externalId: null },
        { _id: "prof_1", name: "Otro cliente", externalId: "otro-workspace" },
        { _id: "prof_ws", name: "Chat Korevux 11111111", externalId: WS },
      ],
    }),
  );
  const profile = await ensureProfile({ apiKey: KEY, workspaceId: WS, name: zernioProfileName(WS) });
  assert.deepEqual(profile, { id: "prof_ws", externalId: WS });
  assert.equal(calls.length, 1, "no hace falta crear");
  assert.equal(
    calls[0].url,
    `https://zernio.com/api/v1/profiles?externalId=${WS}`,
  );
  assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`);
});

test("ensureProfile: no existe → se crea y se lee `profile._id` (la forma real del 201)", async () => {
  reset(
    ok({ profiles: [] }),
    ok({
      // docs.zernio.com/multi-tenant, paso 1
      message: "Profile created successfully",
      profile: {
        _id: "66a1f0c2a4b9d3e8f1a2b3c4",
        name: "Chat Korevux 11111111",
        externalId: WS,
        isDefault: false,
        createdAt: "2026-09-08T10:00:00Z",
      },
    }),
  );
  const profile = await ensureProfile({ apiKey: KEY, workspaceId: WS, name: zernioProfileName(WS) });
  assert.deepEqual(profile, { id: "66a1f0c2a4b9d3e8f1a2b3c4", externalId: WS });
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].url, "https://zernio.com/api/v1/profiles");
  assert.deepEqual(calls[1].body, { name: "Chat Korevux 11111111", externalId: WS });
});

test("ensureProfile: un 409 profile_external_id_conflict relee el perfil en vez de fallar (registro repetido)", async () => {
  const conflict = {
    // docs.zernio.com/multi-tenant, "If it fails"
    status: 409,
    body: {
      error: "A profile with this externalId already exists",
      code: "profile_external_id_conflict",
      param: "externalId",
      details: { existingProfileId: "66a1f0c2a4b9d3e8f1a2b3c4" },
    },
  };
  reset(ok({ profiles: [] }), conflict, ok({ profiles: [{ _id: "prof_ganador", externalId: WS }] }));
  const profile = await ensureProfile({ apiKey: KEY, workspaceId: WS, name: zernioProfileName(WS) });
  assert.deepEqual(profile, { id: "prof_ganador", externalId: WS }, "el que de verdad tiene nuestro externalId");
  assert.equal(calls.length, 3, "lista, intento de crear, lista de nuevo");
});

test("ensureProfile: un 409 del que no sale nuestro perfil se propaga (no se inventa un id)", async () => {
  reset(
    ok({ profiles: [] }),
    { status: 409, body: { error: "taken", code: "profile_external_id_conflict" } },
    ok({ profiles: [{ _id: "otro", externalId: "alguien-mas" }] }),
  );
  await assert.rejects(
    ensureProfile({ apiKey: KEY, workspaceId: WS, name: "n" }),
    (err: unknown) => err instanceof ZernioError && err.status === 409 && err.code === "profile_external_id_conflict",
  );
});

test("ensureProfile: un 409 profile_name_conflict reintenta con el id completo en el nombre", async () => {
  reset(
    ok({ profiles: [] }),
    { status: 409, body: { error: "name taken", code: "profile_name_conflict", param: "name" } },
    ok({ profile: { _id: "prof_2", name: "n " + WS, externalId: WS } }),
  );
  const profile = await ensureProfile({ apiKey: KEY, workspaceId: WS, name: "n" });
  assert.equal(profile.id, "prof_2");
  assert.equal((calls[2].body as { name: string }).name, `n ${WS}`);
});

test("ensureProfile: un perfil creado bajo OTRO externalId nunca se usa (sería el de otro cliente)", async () => {
  reset(ok({ profiles: [] }), ok({ profile: { _id: "prof_ajeno", externalId: "otro" } }));
  await assert.rejects(
    ensureProfile({ apiKey: KEY, workspaceId: WS, name: "n" }),
    (err: unknown) => err instanceof ZernioError && /externalId/.test(err.message),
  );
});

test("ensureProfile: una llave inválida se deja ver como 401 de Zernio", async () => {
  reset({ status: 401, body: { error: "Invalid API key", type: "authentication_error", code: "invalid_credentials" } });
  await assert.rejects(
    ensureProfile({ apiKey: "sk_mala", workspaceId: WS, name: "n" }),
    (err: unknown) => err instanceof ZernioError && err.status === 401 && err.code === "invalid_credentials",
  );
});

// ── listAccounts ─────────────────────────────────────────────────────────────

test("listAccounts: lee `accounts` y filtra por el perfil del workspace", async () => {
  reset(
    ok({
      // docs.zernio.com/multi-tenant, paso 3
      accounts: [
        {
          _id: "66b2e19d8c3f5a7e9d0b1c2d",
          platform: "instagram",
          username: "acmecorp",
          isActive: true,
          profileId: "prof_1",
        },
      ],
    }),
  );
  const accounts = await listAccounts(KEY, { profileId: "prof_1" });
  assert.deepEqual(accounts, [
    {
      accountId: "66b2e19d8c3f5a7e9d0b1c2d",
      platform: "instagram",
      username: "acmecorp",
      isActive: true,
      profileId: "prof_1",
    },
  ]);
  assert.equal(calls[0].url, "https://zernio.com/api/v1/accounts?profileId=prof_1");
});

test("accountBelongsToProfile solo acepta cuentas del perfil", async () => {
  reset(
    ok({ accounts: [{ _id: "acc_mia", platform: "instagram" }] }),
    ok({ accounts: [{ _id: "acc_mia", platform: "instagram" }] }),
  );
  assert.equal(
    await accountBelongsToProfile({ apiKey: KEY, profileId: "prof_1", accountId: "acc_mia" }),
    true,
  );
  assert.equal(
    await accountBelongsToProfile({ apiKey: KEY, profileId: "prof_1", accountId: "acc_de_otro" }),
    false,
  );
});

// ── sendText ─────────────────────────────────────────────────────────────────

test("sendText responde DENTRO de la conversación, con accountId + message e Idempotency-Key", async () => {
  reset(
    ok({
      // docs.zernio.com/multi-tenant/inbox, paso 2
      success: true,
      data: {
        messageId: "aWdfZAG1faXRlbToxOklHTWVzc2FnZSUlRDoxNzg0MQ",
        conversationId: "66c3d2ae7b4f6c8d0e1f2a3b",
      },
    }),
  );
  const sent = await sendText({
    apiKey: KEY,
    accountId: "66b2e19d8c3f5a7e9d0b1c2d",
    conversationId: "66c3d2ae7b4f6c8d0e1f2a3b",
    body: "Sí, sigue disponible",
  });

  assert.equal(sent.messageId, "aWdfZAG1faXRlbToxOklHTWVzc2FnZSUlRDoxNzg0MQ");
  assert.equal(sent.conversationId, "66c3d2ae7b4f6c8d0e1f2a3b");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(
    calls[0].url,
    "https://zernio.com/api/v1/inbox/conversations/66c3d2ae7b4f6c8d0e1f2a3b/messages",
    "la dirección que sí admite Instagram y Facebook",
  );
  assert.deepEqual(calls[0].body, {
    accountId: "66b2e19d8c3f5a7e9d0b1c2d",
    message: "Sí, sigue disponible",
  });
  assert.match(calls[0].headers["idempotency-key"], /^[0-9a-f-]{36}$/);
  assert.equal("participantId" in (calls[0].body as object), false, "ya no se abre una conversación por participante");
});

test("sendText nunca manda el id de conversación sin limpiar por la dirección", async () => {
  reset(ok({ success: true, data: { messageId: "m1" } }));
  await sendText({ apiKey: KEY, accountId: "a1", conversationId: "a/b?c", body: "hola" });
  assert.ok(calls[0].url.endsWith("/inbox/conversations/a%2Fb%3Fc/messages"));
});

test("sendText: un 200 sin messageId es un rompimiento del contrato, no un envío", async () => {
  reset(ok({ success: true }));
  await assert.rejects(
    sendText({ apiKey: KEY, accountId: "a1", conversationId: "c1", body: "hola" }),
    (err: unknown) => err instanceof ZernioError && /messageId/.test(err.message),
  );
});

// ─── Webhook ─────────────────────────────────────────────────────────────────

const URL_OURS = "https://app.example.com/api/webhooks/zernio";

test("registerInboxWebhook: sin endpoint previo crea uno propio del perfil, con nuestros eventos y nuestro secreto", async () => {
  reset(
    ok({ webhooks: [] }),
    ok({
      // docs.zernio.com/webhooks, "First event"
      success: true,
      webhook: { _id: "507f1f77bcf86cd799439011", name: "app", url: URL_OURS, events: [], isActive: true, failureCount: 0 },
    }),
  );
  const result = await registerInboxWebhook({
    apiKey: KEY,
    url: URL_OURS,
    profileId: "prof_1",
    name: "etiqueta de más de cincuenta caracteres para ver que se recorta sin romper nada",
    secret: "secreto_generado_por_la_app",
  });

  assert.deepEqual(result, { webhookId: "507f1f77bcf86cd799439011", secret: "secreto_generado_por_la_app", created: true });
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].url, "https://zernio.com/api/v1/webhooks/settings");
  assert.equal((calls[1].body as { name: string }).name.length, 50, "Zernio acepta 50 caracteres como máximo");
  assert.deepEqual((calls[1].body as { events: string[] }).events, [...ZERNIO_INBOX_EVENTS]);
  assert.deepEqual((calls[1].body as { profileIds: string[] }).profileIds, ["prof_1"], "solo los eventos de ESTE perfil");
  assert.equal((calls[1].body as { secret: string }).secret, "secreto_generado_por_la_app");
});

test("registerInboxWebhook: reutiliza el endpoint que ya entrega a este perfil (misma dirección), sin duplicar", async () => {
  reset(
    ok({
      webhooks: [
        {
          _id: "whk_viejo",
          name: "Hecho a mano",
          url: ` ${URL_OURS} `,
          secret: "secreto_del_viejo",
          events: [...ZERNIO_INBOX_EVENTS],
          isActive: true,
        },
      ],
    }),
  );
  const result = await registerInboxWebhook({ apiKey: KEY, url: URL_OURS, profileId: "prof_1", name: "n", secret: "nuevo" });
  assert.deepEqual(result, { webhookId: "whk_viejo", secret: "secreto_del_viejo", created: false });
  assert.equal(calls.length, 1, "solo la lista: nada que crear ni que tocar");
});

test("registerInboxWebhook: al endpoint reutilizado le faltan eventos o está apagado → se actualiza sin tocar url ni secreto", async () => {
  reset(
    ok({
      webhooks: [
        {
          _id: "whk_viejo",
          url: URL_OURS,
          secret: "s",
          events: ["message.received"],
          isActive: false,
          profileIds: ["prof_1"],
        },
      ],
    }),
    ok({ success: true, webhook: {} }),
  );
  await registerInboxWebhook({ apiKey: KEY, url: URL_OURS, profileId: "prof_1", name: "n", secret: "nuevo" });
  assert.equal(calls[1].method, "PUT");
  assert.deepEqual(calls[1].body, {
    webhookId: "whk_viejo",
    events: ["message.received", "message.sent", "message.delivered", "message.read", "message.failed"],
    isActive: true,
  });
});

test("registerInboxWebhook: un endpoint de la misma dirección acotado a OTRO perfil no estorba (no entrega los nuestros)", async () => {
  reset(
    ok({ webhooks: [{ _id: "whk_otro", url: URL_OURS, secret: "s", events: ["message.received"], isActive: true, profileIds: ["prof_otro"] }] }),
    ok({ success: true, webhook: { _id: "whk_nuevo" } }),
  );
  const result = await registerInboxWebhook({ apiKey: KEY, url: URL_OURS, profileId: "prof_1", name: "n", secret: "nuestro" });
  assert.deepEqual(result, { webhookId: "whk_nuevo", secret: "nuestro", created: true });
});

test("registerInboxWebhook: si el endpoint existe pero la llave no puede ver su secreto, no se inventa uno (bloquea)", async () => {
  reset(ok({ webhooks: [{ _id: "whk_viejo", url: URL_OURS, events: ["message.received"], isActive: true }] }));
  await assert.rejects(
    registerInboxWebhook({ apiKey: KEY, url: URL_OURS, profileId: "prof_1", name: "n", secret: "nuestro" }),
    (err: unknown) => err instanceof ZernioError && err.code === "webhook_secret_hidden",
  );
  assert.equal(calls.length, 1, "no crea un segundo endpoint que duplicaría los avisos");
});

test("getConnectUrl: llama connect/{plataforma} con el perfil y la dirección de vuelta", async () => {
  reset(ok({ authUrl: "https://www.instagram.com/oauth/authorize?client_id=...", state: "..." }));
  const { authUrl } = await getConnectUrl({ apiKey: KEY, platform: "instagram", profileId: "prof_1", redirectUrl: "https://app.example.com/cb?state=abc" });
  assert.equal(authUrl, "https://www.instagram.com/oauth/authorize?client_id=...");
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/api/v1/connect/instagram");
  assert.equal(url.searchParams.get("profileId"), "prof_1");
  assert.equal(url.searchParams.get("scopes"), "messaging");
  assert.equal(url.searchParams.get("redirect_url"), "https://app.example.com/cb?state=abc");
});
