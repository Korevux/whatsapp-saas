import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  verifyZernioSignature,
  resolveEventName,
  parseInbound,
  parseOutboundEcho,
  parseStatusUpdate,
  isStatusEvent,
  eventAccountId,
} from "./zernio-webhook-handler.ts";

const SECRET = "whsec_test";

function sign(rawBody: string): string {
  return createHmac("sha256", SECRET).update(rawBody).digest("hex");
}

test("verifyZernioSignature accepts the exact raw body", () => {
  const rawBody = JSON.stringify({ event: "message.received" });
  assert.equal(verifyZernioSignature(rawBody, sign(rawBody), SECRET), true);
});

test("verifyZernioSignature rejects a re-serialised body", () => {
  const rawBody = JSON.stringify({ event: "message.received" });
  const tampered = JSON.stringify({ event: "message.received", extra: 1 });
  assert.equal(verifyZernioSignature(rawBody, sign(tampered), SECRET), false);
});

test("verifyZernioSignature rejects a foreign secret and garbage", () => {
  const rawBody = "{}";
  assert.equal(
    verifyZernioSignature(rawBody, sign(rawBody), "whsec_other"),
    false,
  );
  assert.equal(verifyZernioSignature(rawBody, "nothex!", SECRET), false);
  assert.equal(verifyZernioSignature(rawBody, null, SECRET), false);
});

// Copia del ejemplo de docs.zernio.com/multi-tenant/inbox, con los campos
// de docs.zernio.com/webhooks/inbox/message-received.
const INBOUND = {
  id: "evt_5f8e2a1c",
  event: "message.received",
  message: {
    id: "66d4a1b2c3e4f5a6b7c8d9e1",
    conversationId: "66c3d2ae7b4f6c8d0e1f2a3b",
    platform: "instagram",
    platformMessageId: "17840000000000123",
    direction: "incoming",
    text: "Hi, is this still available?",
    sender: { id: "17841400000000000", name: "Jane", username: "jane_doe" },
    sentAt: "2027-01-04T14:00:03Z",
    isRead: false,
    sentVia: null,
  },
  conversation: { id: "66c3d2ae7b4f6c8d0e1f2a3b", status: "active", participantId: "17841400000000000" },
  account: {
    id: "66b2e19d8c3f5a7e9d0b1c2d",
    accountId: "66b2e19d8c3f5a7e9d0b1c2d",
    profileId: "66a1f0c2a4b9d3e8f1a2b3c4",
    platform: "instagram",
  },
  profiles: [{ id: "66a1f0c2a4b9d3e8f1a2b3c4", externalId: "cus_8f3a2" }],
  timestamp: "2027-01-04T14:00:03Z",
};

test("resolveEventName prefers the header over body.event", () => {
  assert.equal(resolveEventName("message.received", INBOUND), "message.received");
  assert.equal(resolveEventName(null, INBOUND), "message.received");
});

test("parseInbound normalises an Instagram DM", () => {
  const parsed = parseInbound(INBOUND, "message.received");
  assert.ok(parsed);
  assert.equal(parsed.from, "17841400000000000");
  assert.equal(parsed.wamid, "66d4a1b2c3e4f5a6b7c8d9e1");
  assert.equal(parsed.text, "Hi, is this still available?");
  assert.equal(parsed.type, "text");
  assert.equal(parsed.accountId, "66b2e19d8c3f5a7e9d0b1c2d");
  assert.equal(parsed.customerName, "Jane");
  assert.equal(parsed.createTime, "2027-01-04T14:00:03.000Z");
});

test("parseInbound keeps the conversation to answer in, and notices standby", () => {
  const parsed = parseInbound(INBOUND, "message.received");
  assert.ok(parsed);
  assert.equal(parsed.providerConversationId, "66c3d2ae7b4f6c8d0e1f2a3b", "aquí va la respuesta");
  assert.equal(parsed.standby, false);

  const standby = parseInbound(
    { ...INBOUND, metadata: { standby: true } },
    "message.received",
  );
  assert.ok(standby);
  assert.equal(standby.standby, true, "otra app tiene la conversación: el bot no responde");
  assert.equal(standby.providerConversationId, "66c3d2ae7b4f6c8d0e1f2a3b");
});

test("parseInbound ignores outgoing copies and other platforms", () => {
  assert.equal(
    parseInbound(
      { ...INBOUND, message: { ...INBOUND.message, direction: "outgoing" } },
      "message.received",
    ),
    null,
  );
  assert.equal(
    parseInbound(
      { ...INBOUND, message: { ...INBOUND.message, platform: "telegram" } },
      "message.received",
    ),
    null,
  );
  assert.equal(parseInbound(INBOUND, "conversation.started"), null);
});

test("parseInbound maps an image attachment to type image", () => {
  const parsed = parseInbound(
    {
      ...INBOUND,
      message: {
        ...INBOUND.message,
        text: null,
        attachments: [
          { type: "image", url: "https://cdninstagram.com/x.jpg", mimeType: "image/jpeg" },
        ],
      },
    },
    "message.received",
  );
  assert.ok(parsed);
  assert.equal(parsed.type, "image");
  assert.equal(parsed.text, "[Multimedia]");
  assert.equal(parsed.mediaLink, "https://cdninstagram.com/x.jpg");
});

test("parseInbound maps a file attachment to document", () => {
  const parsed = parseInbound(
    {
      ...INBOUND,
      message: {
        ...INBOUND.message,
        attachments: [{ type: "file", url: "https://fbcdn.net/x.pdf" }],
      },
    },
    "message.received",
  );
  assert.ok(parsed);
  assert.equal(parsed.type, "document");
});

test("status events map to sent/delivered/read/failed", () => {
  for (const [event, status] of [
    ["message.sent", "sent"],
    ["message.delivered", "delivered"],
    ["message.read", "read"],
    ["message.failed", "failed"],
  ] as const) {
    assert.equal(isStatusEvent(event), true);
    const parsed = parseStatusUpdate(
      { id: "evt_2", event, message: { id: "msg_zrn_1" } },
      event,
    );
    assert.ok(parsed);
    assert.equal(parsed.wamid, "msg_zrn_1");
    assert.equal(parsed.status, status);
  }
});

test("status events are keyed by platformMessageId, the id our outbound row holds", () => {
  // docs.zernio.com/webhooks/inbox/message-delivered: message.platformMessageId
  // is the id the send answered with; message.id is Zernio's internal one.
  const parsed = parseStatusUpdate(
    {
      id: "evt_3",
      event: "message.read",
      message: { id: "66d4a1b2c3e4f5a6b7c8d9e1", platformMessageId: "aWdfZAG1faXRlbToxOklHTWVzc2FnZSUlRDoxNzg0MQ" },
    },
    "message.read",
  );
  assert.ok(parsed);
  assert.equal(parsed.wamid, "aWdfZAG1faXRlbToxOklHTWVzc2FnZSUlRDoxNzg0MQ", "antes leía message.id y nunca coincidía");
  assert.equal(parsed.status, "read");
});

test("a failed status always carries an error for the team", () => {
  const parsed = parseStatusUpdate(
    { event: "message.failed", message: { platformMessageId: "m_1" }, error: { code: 131026, title: "Unreachable" } },
    "message.failed",
  );
  assert.ok(parsed);
  assert.ok(parsed.error, "no silent red icon");
  assert.ok(parsed.error!.message.length > 0);
});

// El dueño contesta desde la app de Instagram: message.sent con sentVia null
// (docs.zernio.com/webhooks/inbox/message-sent). El contacto es
// conversation.participantId; message.sender es el propio negocio.
const OWNER_REPLY = {
  id: "evt_9",
  event: "message.sent",
  message: {
    id: "66d4a1b2c3e4f5a6b7c8d9e1",
    conversationId: "66c3d2ae7b4f6c8d0e1f2a3b",
    platform: "instagram",
    platformMessageId: "17840000000000999",
    direction: "outgoing",
    text: "Sí, te lo aparto",
    sender: { id: "66b2e19d8c3f5a7e9d0b1c2d", username: "mi_negocio" },
    sentAt: "2027-01-04T14:05:00Z",
    isRead: false,
    sentVia: null,
  },
  conversation: {
    id: "66c3d2ae7b4f6c8d0e1f2a3b",
    status: "active",
    participantId: "17841400000000000",
    participantName: "Jane",
  },
  account: { accountId: "66b2e19d8c3f5a7e9d0b1c2d", platform: "instagram" },
  timestamp: "2027-01-04T14:05:01Z",
};

test("un message.sent del negocio (sentVia null) es una respuesta humana: se registra como eco", () => {
  const echo = parseOutboundEcho(OWNER_REPLY, "message.sent");
  assert.ok(echo);
  assert.equal(echo.to, "17841400000000000", "el contacto, no la cuenta del negocio");
  assert.equal(echo.wamid, "17840000000000999");
  assert.equal(echo.text, "Sí, te lo aparto");
  assert.equal(echo.type, "text");
  assert.equal(echo.createTime, "2027-01-04T14:05:00.000Z");
});

test("un eco con adjunto cuenta como multimedia", () => {
  const echo = parseOutboundEcho(
    { ...OWNER_REPLY, message: { ...OWNER_REPLY.message, text: null, sentVia: "human", attachments: [{ type: "image", url: "https://cdn/x.jpg" }] } },
    "message.sent",
  );
  assert.ok(echo);
  assert.equal(echo.type, "image");
  assert.equal(echo.text, "[Multimedia]");
});

test("nuestros propios envíos (sentVia api) NO son ecos: son estados", () => {
  assert.equal(
    parseOutboundEcho({ ...OWNER_REPLY, message: { ...OWNER_REPLY.message, sentVia: "api" } }, "message.sent"),
    null,
  );
  assert.equal(parseOutboundEcho(OWNER_REPLY, "message.delivered"), null);
  assert.equal(parseOutboundEcho(OWNER_REPLY, "message.received"), null);
});

test("un eco sin contacto o sin id de mensaje se ignora en vez de inventar datos", () => {
  assert.equal(parseOutboundEcho({ ...OWNER_REPLY, conversation: {} }, "message.sent"), null);
  assert.equal(parseOutboundEcho({ ...OWNER_REPLY, message: { direction: "outgoing" } }, "message.sent"), null);
  assert.equal(parseOutboundEcho(null, "message.sent"), null);
});

test("eventAccountId reads account.accountId", () => {
  assert.equal(eventAccountId(INBOUND), "66b2e19d8c3f5a7e9d0b1c2d");
  assert.equal(eventAccountId({}), null);
});
