import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test, mock } from "node:test";
import { NextRequest, NextResponse } from "next/server";

// POST /api/webhooks/zernio — el endpoint que registra la app (sin ?wsid):
// cada evento nombra su perfil y el externalId del perfil es el workspace.
// Solo el workspace cuyo secreto verifica la firma se queda el evento.
//
// Formas copiadas de docs.zernio.com/webhooks/inbox/*.

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";

// after() needs a request scope; here it only keeps the callback (the fast
// path sleeps the silence window, so the tasks are never run in this test).
const afterTasks: Array<() => unknown> = [];
mock.module("next/server", {
  exports: {
    NextRequest,
    NextResponse,
    after: (task: () => unknown) => void afterTasks.push(task),
  },
});

const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";

type Status = { workspaceId: string; wamid: string; status: string };
const statusCalls: Status[] = [];
mock.module("@/features/inbox/services/message-status.ts", {
  exports: {
    applyMessageStatus: async (
      _db: unknown,
      workspaceId: string,
      event: { wamid: string; status: string },
    ) => {
      statusCalls.push({ workspaceId, wamid: event.wamid, status: event.status });
    },
  },
});
mock.module("@/shared/lib/integration-secrets.ts", {
  exports: { decryptCredentials: async (c: unknown) => c ?? {} },
});

const inboundCalls: Array<{ workspaceId: string; normalized: Record<string, unknown> }> = [];
const echoCalls: Array<{ workspaceId: string; echo: Record<string, unknown> }> = [];
const handOverCalls: unknown[] = [];
const batchCalls: unknown[] = [];
type InboundResult = {
  contact: { id: string };
  conversation: { id: string; ai_enabled: boolean; state: string };
  message: { id: string } | null;
};
let inboundResult: InboundResult = {
  contact: { id: "contact_1" },
  conversation: { id: "conv_1", ai_enabled: true, state: "ai_active" },
  message: { id: "msg_1" },
};
mock.module("@/features/inbox/services/normalizer.ts", {
  exports: {
    processInbound: async (workspaceId: string, normalized: unknown) => {
      inboundCalls.push({ workspaceId, normalized: normalized as Record<string, unknown> });
      return inboundResult;
    },
    processOutboundEcho: async (workspaceId: string, echo: unknown) => {
      echoCalls.push({ workspaceId, echo: echo as Record<string, unknown> });
      return { conversationId: "conv_1", inserted: true, aiDisabled: true };
    },
    handOverToHuman: async (params: unknown) => {
      handOverCalls.push(params);
      return true;
    },
  },
});
const unused = async () => {
  throw new Error("not expected in this test");
};
mock.module("@/features/inbox/services/cost-tracker.ts", {
  exports: { checkRateLimits: async () => ({ allowed: true }) },
});
mock.module("@/features/inbox/services/buffer.ts", {
  exports: {
    upsertBatch: async (batch: unknown) => {
      batchCalls.push(batch);
    },
    processNextBatch: unused,
    hasTimeToClaim: () => false,
  },
});
mock.module("@/features/inbox/services/media-handler.ts", {
  exports: { downloadAndStoreMedia: unused, patchMessageMedia: unused },
});
mock.module("@/features/inbox/services/media-understanding.ts", {
  exports: { transcribeAudio: unused, describeImage: unused },
});

type Row = {
  workspace_id: string;
  credentials: Record<string, unknown>;
  config: Record<string, unknown>;
  provider?: string;
  enabled?: boolean;
};
let rows: Row[] = [];
const fakeSvc = {
  from: () => ({
    select: () => {
      const filters: Array<(r: Row) => boolean> = [];
      const q: any = {
        eq: (col: string, v: unknown) => {
          if (col === "workspace_id") filters.push((r) => r.workspace_id === v);
          if (col === "provider") filters.push((r) => r.provider === v);
          if (col === "enabled") filters.push((r) => r.enabled === v);
          return q;
        },
        maybeSingle: async () => ({
          data: rows.find((r) => filters.every((f) => f(r))) ?? null,
          error: null,
        }),
      };
      return q;
    },
  }),
};
mock.module("@supabase/supabase-js", { exports: { createClient: () => fakeSvc } });

const { POST } = await import("./route.ts");

const OWNER: Row = {
  workspace_id: WS,
  credentials: { webhook_signing_secret: "owner-secret" },
  config: { zernio_account_id: "acc_mia" },
};
// Otro cliente del mismo equipo de Zernio (misma llave), con su propio secreto.
const OTHER: Row = {
  workspace_id: OTHER_WS,
  credentials: { webhook_signing_secret: "other-secret" },
  config: { zernio_account_id: "acc_del_otro" },
};
const all = () => ({ ...OWNER, provider: "zernio", enabled: true });

function deliver(event: Record<string, unknown>, secret: string) {
  const body = JSON.stringify(event);
  return POST(
    new NextRequest("http://localhost/api/webhooks/zernio", {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "X-Zernio-Event": String(event.event),
        "X-Zernio-Signature": createHmac("sha256", secret).update(body).digest("hex"),
      },
    }),
  );
}

/** Un mensaje del contacto, como message.received. */
function received(overrides: Record<string, unknown> = {}) {
  return {
    id: "evt_in_1",
    event: "message.received",
    profiles: [{ id: "prof_1", externalId: WS }],
    message: {
      id: "msg_in_1",
      conversationId: "conv_zrn_1",
      platform: "instagram",
      platformMessageId: "pm_in_1",
      direction: "incoming",
      text: "¿Todavía lo tienes?",
      sender: { id: "17841400000000000", name: "Jane", username: "jane_doe" },
      sentAt: "2027-01-04T14:00:03Z",
      isRead: false,
      sentVia: null,
    },
    conversation: { id: "conv_zrn_1", status: "active", participantId: "17841400000000000" },
    account: { accountId: "acc_mia", platform: "instagram" },
    timestamp: "2027-01-04T14:00:03Z",
    ...overrides,
  };
}

/** Un mensaje que sale de la cuenta del negocio. */
function sent(sentVia: string | null) {
  return {
    id: "evt_out_1",
    event: "message.sent",
    profiles: [{ id: "prof_1", externalId: WS }],
    message: {
      id: "msg_out_interno",
      conversationId: "conv_zrn_1",
      platform: "instagram",
      platformMessageId: "pm_out_1",
      direction: "outgoing",
      text: "Sí, te lo aparto",
      sender: { id: "acc_mia", username: "mi_negocio" },
      sentAt: "2027-01-04T14:05:00Z",
      isRead: false,
      sentVia,
    },
    conversation: { id: "conv_zrn_1", status: "active", participantId: "17841400000000000" },
    account: { accountId: "acc_mia", platform: "instagram" },
    timestamp: "2027-01-04T14:05:01Z",
  };
}

function reset() {
  statusCalls.length = 0;
  inboundCalls.length = 0;
  echoCalls.length = 0;
  handOverCalls.length = 0;
  batchCalls.length = 0;
  afterTasks.length = 0;
  inboundResult = {
    contact: { id: "contact_1" },
    conversation: { id: "conv_1", ai_enabled: true, state: "ai_active" },
    message: { id: "msg_1" },
  };
}

test("sin ?wsid: el evento va al workspace que nombra su perfil, si SU secreto verifica", async () => {
  reset();
  rows = [all(), { ...OTHER, provider: "zernio", enabled: true }];
  const res = await deliver(received(), "owner-secret");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { received: true, buffered: true });
  assert.equal(inboundCalls.length, 1);
  assert.equal(inboundCalls[0].workspaceId, WS, "no al otro cliente del mismo equipo");
  assert.equal(batchCalls.length, 1, "un mensaje normal se prepara para responder");
});

test("con el secreto de otro workspace (o sin firma) nadie se queda el evento", async () => {
  reset();
  rows = [all()];
  assert.equal((await deliver(received(), "other-secret")).status, 401);
  assert.equal((await deliver(received(), "")).status, 401);
  assert.equal(inboundCalls.length, 0);
  assert.equal(statusCalls.length, 0);
});

test("el evento del perfil de OTRO workspace va a ese workspace con su propio secreto", async () => {
  reset();
  rows = [all(), { ...OTHER, provider: "zernio", enabled: true }];
  const res = await deliver(
    received({ profiles: [{ id: "prof_2", externalId: OTHER_WS }], account: { accountId: "acc_del_otro" } }),
    "other-secret",
  );
  assert.equal(res.status, 200);
  assert.deepEqual(
    inboundCalls.map((c) => c.workspaceId),
    [OTHER_WS],
  );
});

test("si el dueño responde desde la app (sentVia null) se registra como eco y NO como estado", async () => {
  reset();
  rows = [all()];
  const res = await deliver(sent(null), "owner-secret");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { received: true, echo: true, recorded: true, aiDisabled: true });
  assert.deepEqual(echoCalls, [
    {
      workspaceId: WS,
      echo: {
        to: "17841400000000000",
        wamid: "pm_out_1",
        type: "text",
        text: "Sí, te lo aparto",
        createTime: "2027-01-04T14:05:00.000Z",
        phoneNumberId: null,
      },
    },
  ]);
  assert.equal(statusCalls.length, 0, "el eco no se traga como un estado de un id desconocido");
});

test("un envío nuestro (sentVia api) es un estado, nunca un eco: no apaga la IA", async () => {
  reset();
  rows = [all()];
  assert.equal((await deliver(sent("api"), "owner-secret")).status, 200);
  assert.deepEqual(statusCalls, [{ workspaceId: WS, wamid: "pm_out_1", status: "sent" }]);
  assert.equal(echoCalls.length, 0);
});

test("entregado y leído llegan por platformMessageId, el id que guardamos al enviar", async () => {
  reset();
  rows = [all()];
  for (const [event, status] of [
    ["message.delivered", "delivered"],
    ["message.read", "read"],
  ] as const) {
    const res = await deliver({ ...sent("api"), event }, "owner-secret");
    assert.equal(res.status, 200);
    const last = statusCalls[statusCalls.length - 1];
    assert.equal(last.wamid, "pm_out_1", event);
    assert.equal(last.status, status);
  }
  assert.equal(echoCalls.length, 0);
});

test("standby: el mensaje se guarda, el bot NO responde y la conversación pasa a humano", async () => {
  reset();
  rows = [all()];
  const res = await deliver(received({ metadata: { standby: true } }), "owner-secret");

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { received: true, standby: true });
  assert.equal(inboundCalls.length, 1, "el mensaje se registra igual");
  assert.equal(inboundCalls[0].normalized.standby, true);
  assert.equal(batchCalls.length, 0, "nadie le contesta encima a la otra app");
  assert.deepEqual(handOverCalls, [
    { workspaceId: WS, conversationId: "conv_1", state: "ai_active", trigger: "provider_standby" },
  ]);
});

test("un mensaje normal no pasa la conversación a nadie", async () => {
  reset();
  rows = [all()];
  await deliver(received(), "owner-secret");
  assert.equal(handOverCalls.length, 0);
});

test("la conversación para responder llega hasta el mensaje guardado", async () => {
  reset();
  rows = [all()];
  await deliver(received(), "owner-secret");
  assert.equal(inboundCalls[0].normalized.providerConversationId, "conv_zrn_1");
});

test("un mensaje para OTRA cuenta del mismo cliente se acusa recibo (no se falla) y no se responde", async () => {
  reset();
  rows = [all()];
  const res = await deliver(received({ account: { accountId: "acc_segunda", platform: "facebook" } }), "owner-secret");
  assert.equal(res.status, 200, "un 4xx lo mandaría a la cola de muertos de Zernio");
  assert.deepEqual(await res.json(), { received: true, ignored: "account" });
  assert.equal(inboundCalls.length, 0);
});

test("un evento repetido (mismo mensaje) se descarta sin volver a responder", async () => {
  reset();
  rows = [all()];
  inboundResult = { ...inboundResult, message: null };
  const res = await deliver(received(), "owner-secret");
  assert.deepEqual(await res.json(), { received: true, dedup: true });
  assert.equal(batchCalls.length, 0);
});

test("el evento de prueba de Zernio se acusa sin tocar nada", async () => {
  reset();
  rows = [];
  const body = JSON.stringify({ id: "3f0c1c2e", event: "webhook.test", test: true, message: "This is a test webhook from Zernio" });
  const res = await POST(
    new NextRequest("http://localhost/api/webhooks/zernio", {
      method: "POST",
      body,
      headers: { "X-Zernio-Event": "webhook.test", "X-Zernio-Signature": createHmac("sha256", "owner-secret").update(body).digest("hex") },
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(inboundCalls.length + statusCalls.length + echoCalls.length, 0);
});

test("un JSON que no lo es responde 400", async () => {
  reset();
  const res = await POST(
    new NextRequest("http://localhost/api/webhooks/zernio", { method: "POST", body: "{ no es json" }),
  );
  assert.equal(res.status, 400);
});
