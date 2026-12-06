import assert from "node:assert/strict";
import { test } from "node:test";
import { whatsappSender } from "./whatsapp-sender.ts";

// A sender without the id it sends from must say so — before calling the
// provider, whose answer to an empty id is opaque.

let fetchCalls = 0;
let lastFetchBody: string | null = null;
let lastFetchUrl = "";
let lastFetchHeaders: Record<string, string> = {};
globalThis.fetch = (async (url, init?: RequestInit) => {
  fetchCalls++;
  lastFetchBody = typeof init?.body === "string" ? init.body : null;
  lastFetchUrl = String(url);
  lastFetchHeaders = {};
  new Headers(init?.headers).forEach((value, key) => {
    lastFetchHeaders[key.toLowerCase()] = value;
  });
  // One body that satisfies every client: Kapso reads messages[0].id,
  // Zernio reads data.messageId.
  return new Response(
    JSON.stringify({
      messages: [{ id: "wamid.1" }],
      success: true,
      data: { messageId: "msg_zrn_1", conversationId: "conv_zrn_1" },
    }),
    { status: 200 },
  );
}) as typeof fetch;

test("Kapso without phone_number_id names the missing setting", async () => {
  fetchCalls = 0;
  const sender = whatsappSender("kapso", { kapso_api_key: "kp" }, { phone_number_id: "" });
  await assert.rejects(sender.sendText("+15550001111", "hola"), /Falta el Phone Number ID de Kapso/);
  await assert.rejects(
    sender.sendTemplate({ to: "+15550001111", templateName: "t" }),
    /Falta el Phone Number ID de Kapso/,
  );
  assert.equal(fetchCalls, 0, "the provider is never called");
});

test("YCloud without its number names the missing setting", async () => {
  fetchCalls = 0;
  const sender = whatsappSender("ycloud", { ycloud_api_key: "yk" }, {});
  await assert.rejects(sender.sendText("+5215550001111", "hola"), /Falta el número de WhatsApp de YCloud/);
  assert.equal(fetchCalls, 0);
});

test("a configured Kapso sender still sends", async () => {
  fetchCalls = 0;
  const sender = whatsappSender("kapso", { kapso_api_key: "kp" }, { phone_number_id: "pn_1" });
  const sent = await sender.sendText("+15550001111", "hola");
  assert.equal(sent.wamid, "wamid.1");
  assert.equal(fetchCalls, 1);
});

// Fase 3: Conecta sends for real. Without org key/client id or Account ID it
// names the missing setting; configured, it POSTs the Meta-shaped message with
// an Idempotency-Key and maps Conecta's message id to our wamid.

test("conecta without org key or client id names the missing setting", async () => {
  fetchCalls = 0;
  const sender = whatsappSender(
    "conecta",
    { conecta_org_key: "ck_org_1" }, // client id missing
    { conecta_account_id: "acc_1" },
  );
  await assert.rejects(
    sender.sendText("+5219981234567", "hola"),
    /Organization Key o el Client ID de Conecta/,
  );
  assert.equal(fetchCalls, 0);
});

test("conecta without account id names the missing setting", async () => {
  fetchCalls = 0;
  const sender = whatsappSender(
    "conecta",
    { conecta_org_key: "ck_org_1", conecta_client_id: "cli_1" },
    {},
  );
  await assert.rejects(
    sender.sendText("+5219981234567", "hola"),
    /Falta el Account ID de Conecta/,
  );
  assert.equal(fetchCalls, 0);
});

test("a configured conecta sender sends text with an Idempotency-Key", async () => {
  fetchCalls = 0;
  let lastInit: RequestInit | undefined;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url, init?: RequestInit) => {
    fetchCalls++;
    lastInit = init;
    return new Response(
      JSON.stringify({ data: { id: "msg_cn_1" } }),
      { status: 200 },
    );
  }) as typeof fetch;
  try {
    const sender = whatsappSender(
      "conecta",
      { conecta_org_key: "ck_org_1", conecta_client_id: "cli_1" },
      { conecta_account_id: "acc_1" },
    );
    const sent = await sender.sendText("+5219981234567", "hola");
    assert.equal(sent.wamid, "msg_cn_1");
    assert.equal(fetchCalls, 1);
    const headers = new Headers(lastInit?.headers);
    assert.equal(headers.get("Conecta-Client"), "cli_1");
    assert.ok(headers.get("Idempotency-Key"), "the mandatory key is sent");
    const body = JSON.parse(String(lastInit?.body)) as {
      to: string;
      type: string;
    };
    assert.equal(body.to, "+5219981234567");
    assert.equal(body.type, "text");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a configured conecta sender sends templates too", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ data: { id: "msg_cn_tpl" } }), {
      status: 200,
    })) as typeof fetch;
  try {
    const sender = whatsappSender(
      "conecta",
      { conecta_org_key: "ck_org_1", conecta_client_id: "cli_1" },
      { conecta_account_id: "acc_1" },
    );
    const sent = await sender.sendTemplate({
      to: "+5219981234567",
      templateName: "recordatorio",
      language: "es",
    });
    assert.equal(sent.wamid, "msg_cn_tpl");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// Fase 2: Zernio sends for real, INSIDE the conversation the contact opened
// (docs.zernio.com/messages/send-inbox-message): creating a conversation by
// recipient is not offered on Instagram/Facebook. Without the Account ID, or
// without that conversation, it names what is missing; with both, it posts to
// the conversation and maps Zernio's messageId to our wamid (what
// message.delivered/read come back keyed by).

test("zernio without account id names the missing setting", async () => {
  fetchCalls = 0;
  const sender = whatsappSender("zernio", { zernio_api_key: "sk_1" }, {});
  await assert.rejects(
    sender.sendText("17814000000000", "hola", { providerConversationId: "conv_zrn_1" }),
    /Falta el Account ID de Zernio/,
  );
  assert.equal(fetchCalls, 0);
});

test("zernio has no templates: the 24h window rules instead", async () => {
  fetchCalls = 0;
  const sender = whatsappSender(
    "zernio",
    { zernio_api_key: "sk_1" },
    { zernio_account_id: "acc_ig_1" },
  );
  await assert.rejects(
    sender.sendTemplate({ to: "17814000000000", templateName: "t" }),
    /no usa plantillas/,
  );
  assert.equal(fetchCalls, 0);
});

test("zernio needs the conversation the contact opened: without it nothing is sent", async () => {
  fetchCalls = 0;
  const sender = whatsappSender("zernio", { zernio_api_key: "sk_1" }, { zernio_account_id: "acc_ig_1" });
  assert.equal(sender.needsProviderThread, true, "dispatch resolves the thread for it");
  await assert.rejects(sender.sendText("+17814000000000", "hola"), /el cliente escribe primero/);
  await assert.rejects(
    sender.sendText("+17814000000000", "hola", { providerConversationId: "   " }),
    /el cliente escribe primero/,
  );
  assert.equal(fetchCalls, 0);
});

test("a configured zernio sender answers inside the conversation and maps messageId to wamid", async () => {
  fetchCalls = 0;
  const sender = whatsappSender(
    "zernio",
    { zernio_api_key: "sk_1" },
    { zernio_account_id: "acc_ig_1" },
  );
  const sent = await sender.sendText("+17814000000000", "hola", {
    providerConversationId: "conv_zrn_1",
  });
  assert.equal(sent.wamid, "msg_zrn_1");
  assert.equal(sent.providerConversationId, "conv_zrn_1");
  assert.equal(fetchCalls, 1);
  assert.equal(
    lastFetchUrl,
    "https://zernio.com/api/v1/inbox/conversations/conv_zrn_1/messages",
    "no longer POST /v1/inbox/conversations, which refuses Instagram/Facebook",
  );
  assert.deepEqual(JSON.parse(lastFetchBody ?? "{}"), { accountId: "acc_ig_1", message: "hola" });
  assert.match(lastFetchHeaders["idempotency-key"], /^[0-9a-f-]{36}$/, "one key per send");
  assert.equal(lastFetchHeaders.authorization, "Bearer sk_1");
});

test("the other providers send by recipient and need no provider thread", () => {
  assert.equal(whatsappSender("kapso", {}, {}).needsProviderThread, undefined);
  assert.equal(whatsappSender("ycloud", {}, {}).needsProviderThread, undefined);
  assert.equal(whatsappSender("conecta", {}, {}).needsProviderThread, undefined);
});
