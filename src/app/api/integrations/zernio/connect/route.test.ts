import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { NextRequest, NextResponse } from "next/server";

// POST /api/integrations/zernio/connect — arranca el OAuth de Zernio.
// Solo administradores del workspace; un «••••••» usa la llave guardada; la
// dirección de retorno lleva un `state` de un solo uso que viaja también en
// una cookie httpOnly (hallazgos C1, H1 y U5 de la auditoría del 2026-12-04).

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
    checkWorkspaceMember: async (...args: unknown[]) => memberResult,
  },
});

/** Fila guardada de Zernio (credenciales ya cifradas, como en la base). */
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

const profileCalls: Array<{ apiKey: string; workspaceId: string }> = [];
const connectUrlCalls: Array<{ platform: string; profileId: string; redirectUrl: string }> = [];
mock.module("@/features/inbox/services/zernio-client.ts", {
  exports: {
    ZERNIO_DM_PLATFORMS: ["instagram", "facebook"],
    zernioProfileName: (workspaceId: string) => `Chat Korevux ${workspaceId.slice(0, 8)}`,
    ensureProfile: async (args: { apiKey: string; workspaceId: string }) => {
      profileCalls.push(args);
      return { id: "prof_1", externalId: args.workspaceId };
    },
    getConnectUrl: async (args: { platform: string; profileId: string; redirectUrl: string }) => {
      connectUrlCalls.push(args);
      return { authUrl: "https://zernio.com/connect/abc" };
    },
  },
});

const { encryptCredentials } = await import("@/shared/lib/integration-secrets.ts");
const { verifyConnectState } = await import("@/lib/auth/connect-state.ts");
const { POST } = await import("./route.ts");

const denied = (status: number, message: string) => ({
  ok: false,
  response: NextResponse.json({ error: message }, { status }),
});

async function connect(body: unknown, origin = "https://app.example.com") {
  const res = await POST(
    new NextRequest(new URL("/api/integrations/zernio/connect", origin), {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );
  return { status: res.status, json: await res.json(), cookie: res.headers.get("set-cookie") };
}

const valid = { apiKey: "typed_key", platform: "instagram", workspaceId: WS };

function reset() {
  memberResult = { ok: true, userId: "user_1", role: "admin" };
  memberCalls.length = 0;
  profileCalls.length = 0;
  connectUrlCalls.length = 0;
  storedRow = null;
}

test("sin sesión (401) o sin ser administrador del workspace (403): no se llama a Zernio", async () => {
  for (const status of [401, 403]) {
    reset();
    memberResult = denied(status, status === 401 ? "Unauthorized" : "Permisos insuficientes");
    const res = await connect(valid);
    assert.equal(res.status, status);
    assert.deepEqual(memberCalls, [[WS, { minRole: "admin" }]], "pide el rol administrador, como el PUT");
    assert.equal(profileCalls.length, 0);
    assert.equal(connectUrlCalls.length, 0);
    assert.equal(res.cookie, null, "no emite state ni cookie");
  }
});

test("con un cuerpo inválido responde 400 sin preguntar por membresía", async () => {
  reset();
  const res = await connect({ ...valid, workspaceId: "no-es-un-uuid" });
  assert.equal(res.status, 400);
  assert.equal(memberCalls.length, 0);
  assert.equal(profileCalls.length, 0);

  const malformed = await connect(null);
  assert.equal(malformed.status, 400);
});

test("siendo administrador: devuelve la dirección y deja el state en una cookie httpOnly", async () => {
  reset();
  const res = await connect(valid);

  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.authUrl, "https://zernio.com/connect/abc");
  assert.equal(res.json.profileId, "prof_1");

  assert.match(res.cookie ?? "", /^connect_state_zernio=/);
  for (const attribute of ["Path=/api/integrations/zernio/callback", "HttpOnly", "SameSite=Lax", "Max-Age=600", "Secure"]) {
    assert.ok(res.cookie?.includes(attribute), `falta "${attribute}" en la cookie`);
  }
});

test("la dirección de retorno lleva el workspace y el state: este usuario, este perfil, esta plataforma", async () => {
  reset();
  const res = await connect(valid);
  const token = res.cookie?.split(";")[0].split("=")[1];
  assert.ok(token);

  assert.equal(connectUrlCalls.length, 1);
  const redirect = new URL(connectUrlCalls[0].redirectUrl);
  assert.equal(`${redirect.origin}${redirect.pathname}`, "https://app.example.com/api/integrations/zernio/callback");
  assert.equal(redirect.searchParams.get("wsid"), WS);
  assert.equal(redirect.searchParams.get("state"), token, "la URL y la cookie llevan el MISMO state");

  const state = verifyConnectState(token, { purpose: "zernio", workspaceId: WS });
  assert.ok(state);
  assert.equal(state.userId, "user_1");
  assert.equal(state.workspaceId, WS);
  assert.equal(state.profileId, "prof_1");
  assert.equal(state.platform, "instagram");
  assert.equal(connectUrlCalls[0].platform, "instagram");
  assert.equal(connectUrlCalls[0].profileId, "prof_1");
});

test("la llave escrita ahora es la que se usa (también para buscar el perfil)", async () => {
  reset();
  storedRow = {
    provider: "zernio",
    credentials: await encryptCredentials({ zernio_api_key: "stored_key" }, WS, "zernio"),
  };
  await connect(valid);
  assert.deepEqual(profileCalls, [{ apiKey: "typed_key", workspaceId: WS, name: "Chat Korevux 11111111" }]);
});

test("la máscara «••••••» usa la llave guardada (antes se mandaba la máscara a Zernio)", async () => {
  reset();
  storedRow = {
    provider: "zernio",
    credentials: await encryptCredentials({ zernio_api_key: "stored_key", webhook_signing_secret: "whsec_x" }, WS, "zernio"),
  };
  const res = await connect({ ...valid, apiKey: "••••••" });

  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(profileCalls[0]?.apiKey, "stored_key");
});

test("la máscara sin nada guardado (o con credenciales ilegibles) pide la llave: 400, sin llamar a Zernio", async () => {
  reset();
  const nothing = await connect({ ...valid, apiKey: "••••••" });
  assert.equal(nothing.status, 400);
  assert.equal(nothing.json.ok, false);
  assert.match(nothing.json.error, /Escribe la API Key de Zernio/);

  // Fila de otro tenant: el descifrado falla porque va firmada con su workspace.
  storedRow = {
    provider: "zernio",
    credentials: await encryptCredentials(
      { zernio_api_key: "someone_elses_key" },
      "99999999-9999-4999-8999-999999999999",
      "zernio",
    ),
  };
  const foreign = await connect({ ...valid, apiKey: "••••••" });
  assert.equal(foreign.status, 400);

  assert.equal(profileCalls.length, 0);
  assert.equal(connectUrlCalls.length, 0);
  assert.equal(nothing.cookie, null);
});

test("una llave de solo espacios cuenta como vacía: 400 pidiéndola, sin llamar a Zernio", async () => {
  reset();
  const res = await connect({ ...valid, apiKey: "   " });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /Escribe la API Key de Zernio/);
  assert.equal(profileCalls.length, 0);
  assert.equal(connectUrlCalls.length, 0);
  assert.equal(res.cookie, null);
});
