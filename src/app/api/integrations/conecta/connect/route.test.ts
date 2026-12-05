import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { NextRequest, NextResponse } from "next/server";

// POST /api/integrations/conecta/connect — genera el enlace para conectar un
// número de WhatsApp por Conecta. Solo administradores del workspace; un
// «••••••» usa el valor guardado; la dirección de retorno lleva un `state` de
// un solo uso que viaja también en una cookie httpOnly (hallazgos C1, H1, U5).

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

const WS = "11111111-1111-4111-8111-111111111111";

let memberResult: unknown = { ok: true, userId: "user_1", role: "admin" };
const memberCalls: unknown[] = [];
mock.module("@/lib/auth/workspace-access.ts", {
  exports: {
    requireWorkspaceMember: async (...args: unknown[]) => {
      memberCalls.push(args);
      return memberResult;
    },
    checkWorkspaceMember: async () => memberResult,
  },
});

let storedRow: Record<string, unknown> | null = null;
const fakeSvc = {
  from: () => ({
    select: () => {
      const chain: Record<string, unknown> = {
        eq: () => chain,
        maybeSingle: async () => ({ data: storedRow, error: null }),
      };
      return chain;
    },
  }),
};
mock.module("@supabase/supabase-js", {
  exports: { createClient: () => fakeSvc },
});

const linkCalls: Array<{ auth: { orgKey: string; clientId: string }; redirectUrl: string }> = [];
mock.module("@/features/inbox/services/conecta-client.ts", {
  exports: {
    createConnectLink: async (args: { auth: { orgKey: string; clientId: string }; redirectUrl: string }) => {
      linkCalls.push(args);
      return { url: "https://conecta.tecnolink.net/link/abc", linkId: "lnk_1" };
    },
  },
});

const { encryptCredentials } = await import("@/shared/lib/integration-secrets.ts");
const { verifyConnectState } = await import("@/lib/auth/connect-state.ts");
const { POST } = await import("./route.ts");

const valid = { orgKey: "ck_org_typed", clientId: "cli_typed", workspaceId: WS };

async function connect(body: unknown) {
  const res = await POST(
    new NextRequest(new URL("/api/integrations/conecta/connect", "https://app.example.com"), {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );
  return { status: res.status, json: await res.json(), cookie: res.headers.get("set-cookie") };
}

function reset() {
  memberResult = { ok: true, userId: "user_1", role: "admin" };
  memberCalls.length = 0;
  linkCalls.length = 0;
  storedRow = null;
}

test("sin sesión (401) o sin ser administrador del workspace (403): no se llama a Conecta", async () => {
  for (const [status, message] of [
    [401, "Unauthorized"],
    [403, "Permisos insuficientes"],
  ] as const) {
    reset();
    memberResult = { ok: false, response: NextResponse.json({ error: message }, { status }) };
    const res = await connect(valid);
    assert.equal(res.status, status);
    assert.deepEqual(memberCalls, [[WS, { minRole: "admin" }]]);
    assert.equal(linkCalls.length, 0);
    assert.equal(res.cookie, null);
  }
});

test("cuerpo inválido: 400 sin preguntar por membresía", async () => {
  reset();
  assert.equal((await connect({ ...valid, workspaceId: "abc" })).status, 400);
  assert.equal((await connect({ ...valid, clientId: "" })).status, 400);
  assert.equal(memberCalls.length, 0);
});

test("siendo administrador: devuelve el enlace, con el state en la URL de retorno y en una cookie httpOnly", async () => {
  reset();
  const res = await connect(valid);

  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.url, "https://conecta.tecnolink.net/link/abc");
  assert.equal(res.json.linkId, "lnk_1");

  const token = res.cookie?.split(";")[0].split("=")[1];
  assert.ok(token);
  assert.match(res.cookie ?? "", /^connect_state_conecta=/);
  for (const attribute of [
    "Path=/api/integrations/conecta/callback",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=600",
    "Secure",
  ]) {
    assert.ok(res.cookie?.includes(attribute), `falta "${attribute}" en la cookie`);
  }

  const redirect = new URL(linkCalls[0].redirectUrl);
  assert.equal(redirect.pathname, "/api/integrations/conecta/callback");
  assert.equal(redirect.searchParams.get("wsid"), WS);
  assert.equal(redirect.searchParams.get("state"), token, "la URL y la cookie llevan el MISMO state");
  const state = verifyConnectState(token, { purpose: "conecta", workspaceId: WS });
  assert.ok(state);
  assert.equal(state.userId, "user_1");
  // Las credenciales van a Conecta, nunca a la URL.
  assert.equal(redirect.toString().includes("ck_org_typed"), false);
});

test("las credenciales escritas ahora son las que se usan", async () => {
  reset();
  await connect(valid);
  assert.deepEqual(linkCalls[0].auth, { orgKey: "ck_org_typed", clientId: "cli_typed" });
});

test("las máscaras «••••••» usan lo guardado, cada campo por su cuenta", async () => {
  reset();
  storedRow = {
    provider: "conecta",
    credentials: await encryptCredentials(
      { conecta_org_key: "ck_org_stored", conecta_client_id: "cli_stored" },
      WS,
      "conecta",
    ),
  };
  const res = await connect({ ...valid, orgKey: "••••••", clientId: "••••••" });
  assert.equal(res.status, 200);
  assert.deepEqual(linkCalls[0].auth, { orgKey: "ck_org_stored", clientId: "cli_stored" });

  linkCalls.length = 0;
  await connect({ ...valid, orgKey: "••••••", clientId: "cli_typed_now" });
  assert.deepEqual(linkCalls[0].auth, { orgKey: "ck_org_stored", clientId: "cli_typed_now" });
});

test("máscara sin nada guardado: 400 diciendo qué falta, sin llamar a Conecta", async () => {
  reset();
  const both = await connect({ ...valid, orgKey: "••••••", clientId: "••••••" });
  assert.equal(both.status, 400);
  assert.match(both.json.error, /Escribe la Organization Key y el Client ID de Conecta/);

  storedRow = {
    provider: "conecta",
    credentials: await encryptCredentials({ conecta_client_id: "cli_stored" }, WS, "conecta"),
  };
  const one = await connect({ ...valid, orgKey: "••••••", clientId: "••••••" });
  assert.equal(one.status, 400);
  assert.match(one.json.error, /Escribe la Organization Key de Conecta/);

  assert.equal(linkCalls.length, 0);
  assert.equal(both.cookie, null);
});
