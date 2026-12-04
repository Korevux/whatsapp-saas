import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  verifyConectaSignature,
  resolveEventName,
  parseInbound,
  parseOutboundEcho,
  parseStatusUpdate,
  parseAccountHealth,
  isStatusEvent,
} from "./conecta-webhook-handler.ts";

const SECRET = "whsec_test";
const NOW = 1_800_000_000;

function sign(rawBody: string, t = NOW): string {
  const v1 = createHmac("sha256", SECRET)
    .update(`${t}.${rawBody}`)
    .digest("hex");
  return `t=${t},v1=${v1}`;
}

test("verifyConectaSignature accepts a fresh signed body", () => {
  const rawBody = JSON.stringify({ type: "message.received" });
  assert.equal(verifyConectaSignature(rawBody, sign(rawBody), SECRET, NOW), true);
});

test("verifyConectaSignature rejects an old timestamp (±5 min)", () => {
  const rawBody = "{}";
  const old = NOW - 6 * 60; // six minutes ago
  assert.equal(verifyConectaSignature(rawBody, sign(rawBody, old), SECRET, NOW), false);
});

test("verifyConectaSignature accepts any of several v1 values (rotation)", () => {
  const rawBody = "{}";
  const header = sign(rawBody);
  const padded = header + ",v1=" + "0".repeat(64);
  assert.equal(verifyConectaSignature(rawBody, padded, SECRET, NOW), true);
});

test("verifyConectaSignature rejects tampered bodies and foreign secrets", () => {
  const rawBody = '{"a":1}';
  assert.equal(
    verifyConectaSignature(rawBody, sign('{"a":2}'), SECRET, NOW),
    false,
  );
  assert.equal(
    verifyConectaSignature(rawBody, sign(rawBody), "whsec_other", NOW),
    false,
  );
  assert.equal(verifyConectaSignature(rawBody, "garbage", SECRET, NOW), false);
  assert.equal(verifyConectaSignature(rawBody, null, SECRET, NOW), false);
});

const INBOUND = {
  type: "message.received",
  message: {
    id: "wamid.Cn1",
    from: "+5219981234567",
    type: "text",
    text: { body: "¿precio?" },
    timestamp: "1800000000",
  },
  conversation: { phone_number: "+5219981234567", contact_name: "Ana" },
  account: { id: "acc_1" },
};

test("resolveEventName prefers the header", () => {
  assert.equal(resolveEventName("message.received", INBOUND), "message.received");
  assert.equal(resolveEventName(null, INBOUND), "message.received");
});

test("parseInbound normalises a text message", () => {
  const parsed = parseInbound(INBOUND, "message.received");
  assert.ok(parsed);
  assert.equal(parsed.from, "+5219981234567");
  assert.equal(parsed.wamid, "wamid.Cn1");
  assert.equal(parsed.text, "¿precio?");
  assert.equal(parsed.type, "text");
  assert.equal(parsed.accountId, "acc_1");
  assert.equal(parsed.customerName, "Ana");
  assert.equal(parsed.createTime, new Date(1800000000 * 1000).toISOString());
});

test("parseInbound maps an image with caption", () => {
  const parsed = parseInbound(
    {
      ...INBOUND,
      message: {
        ...INBOUND.message,
        type: "image",
        text: undefined,
        image: { id: "media_1", mime_type: "image/jpeg", caption: "mira" },
      },
    },
    "message.received",
  );
  assert.ok(parsed);
  assert.equal(parsed.type, "image");
  assert.equal(parsed.text, "mira");
  assert.equal(parsed.mediaId, "media_1");
});

test("parseInbound ignores other events", () => {
  assert.equal(parseInbound(INBOUND, "message.status"), null);
  assert.equal(parseInbound(INBOUND, "account.updated"), null);
  assert.equal(
    parseInbound({ ...INBOUND, message: { ...INBOUND.message, id: undefined } }, "message.received"),
    null,
  );
});

test("parseOutboundEcho reads a business-app reply (coexistence)", () => {
  const parsed = parseOutboundEcho(
    {
      type: "message.echo",
      message: {
        id: "wamid.Echo1",
        to: "+5219981234567",
        type: "text",
        text: { body: "ya te contesto" },
        timestamp: "1800000001",
      },
      account: { id: "acc_1" },
    },
    "message.echo",
  );
  assert.ok(parsed);
  assert.equal(parsed.to, "+5219981234567");
  assert.equal(parsed.text, "ya te contesto");
  assert.equal(parsed.accountId, "acc_1");
  assert.equal(parseOutboundEcho(INBOUND, "message.received"), null);
});

test("message.status maps its status value", () => {
  for (const status of ["sent", "delivered", "read", "failed"] as const) {
    const parsed = parseStatusUpdate(
      {
        type: "message.status",
        status,
        message: { id: "wamid.Cn1" },
      },
      "message.status",
    );
    assert.ok(parsed);
    assert.equal(parsed.status, status);
    assert.equal(parsed.wamid, "wamid.Cn1");
  }
  assert.equal(isStatusEvent("message.status"), true);
  assert.equal(isStatusEvent("message.received"), false);
});

test("a failed status always carries an error for the team", () => {
  const parsed = parseStatusUpdate(
    { type: "message.status", status: "failed", message: { id: "wamid.Cn1" } },
    "message.status",
  );
  assert.ok(parsed);
  assert.ok(parsed.error, "no silent red icon");
  assert.ok(parsed.error!.message.length > 0);
});

test("parseAccountHealth catches disconnected and token_expiring only", () => {
  assert.deepEqual(parseAccountHealth({ account: { id: "acc_1" } }, "account.disconnected"), {
    accountId: "acc_1",
    event: "account.disconnected",
  });
  assert.ok(parseAccountHealth({}, "account.token_expiring"));
  assert.equal(parseAccountHealth({}, "message.received"), null);
});
