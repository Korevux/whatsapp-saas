import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { NextRequest } from "next/server";

// POST /api/workspace/[id]/integrations/test — «Probar conexión» de Zernio.
// Lista las cuentas del perfil de ESTE negocio, nunca las de todos los
// clientes del equipo de Zernio (una llave puede alcanzar para varios).

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";

const WS = "11111111-1111-4111-8111-111111111111";

class ZernioError extends Error {
  status: number;
  constructor(status: number) {
    super(`zernio ${status}`);
    this.status = status;
  }
}
let accounts: unknown[] = [];
let failure: Error | null = null;
const listCalls: unknown[] = [];
mock.module("@/features/inbox/services/zernio-client.ts", {
  exports: {
    ZernioError,
    ZERNIO_DM_PLATFORMS: ["instagram", "facebook"],
    zernioProfileName: (ws: string) => `Chat Korevux ${ws.slice(0, 8)}`,
    ensureProfile: async (args: { workspaceId: string }) => {
      listCalls.push({ ensure: args });
      return { id: "prof_de_este_negocio", externalId: args.workspaceId };
    },
    listAccounts: async (apiKey: string, opts: { profileId: string }) => {
      listCalls.push({ apiKey, opts });
      if (failure) throw failure;
      return accounts;
    },
  },
});

mock.module("@/lib/auth/workspace-access.ts", {
  exports: {
    requireWorkspaceMember: async () => ({ ok: true, userId: "user_1", role: "manager" }),
    readJsonBody: async (req: Request) => ({ ok: true, body: await req.json() }),
  },
});
mock.module("@/shared/lib/integration-secrets.ts", {
  exports: { decryptCredentials: async (c: unknown) => c ?? {} },
});

const fakeSvc = {
  from: () => ({
    select: () => {
      const q: any = {
        eq: () => q,
        in: () => q,
        maybeSingle: async () => ({ data: null, error: null }),
      };
      return q;
    },
  }),
};
mock.module("@supabase/supabase-js", { exports: { createClient: () => fakeSvc } });

const { POST } = await import("./route.ts");
const params = { params: Promise.resolve({ id: WS }) };
const post = async (body: unknown) => {
  const res = await POST(
    new NextRequest(`http://localhost/api/workspace/${WS}/integrations/test`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    params,
  );
  return { status: res.status, json: await res.json() };
};

function reset() {
  accounts = [];
  failure = null;
  listCalls.length = 0;
}

test("lista solo las cuentas del perfil de este negocio", async () => {
  reset();
  accounts = [
    { accountId: "acc_ig", platform: "instagram", username: "tienda.oficial", isActive: true, profileId: "prof_de_este_negocio" },
    { accountId: "acc_fb", platform: "facebook", username: "tienda", isActive: true, profileId: "prof_de_este_negocio" },
  ];
  const { status, json } = await post({ provider: "zernio", apiKey: "sk_llave" });

  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.deepEqual(json.accounts.map((a: { accountId: string }) => a.accountId), ["acc_ig", "acc_fb"]);
  assert.deepEqual(listCalls, [
    { ensure: { apiKey: "sk_llave", workspaceId: WS, name: "Chat Korevux 11111111" } },
    { apiKey: "sk_llave", opts: { profileId: "prof_de_este_negocio" } },
  ]);
});

test("una cuenta que no es de Instagram/Facebook en el mismo perfil no se ofrece", async () => {
  reset();
  accounts = [
    { accountId: "acc_wa", platform: "whatsapp", username: null, isActive: true, profileId: "p" },
    { accountId: "acc_ig", platform: "instagram", username: "tienda", isActive: true, profileId: "p" },
  ];
  const { json } = await post({ provider: "zernio", apiKey: "sk" });
  assert.deepEqual(json.accounts.map((a: { accountId: string }) => a.accountId), ["acc_ig"]);
});

test("sin cuentas conectadas explica el siguiente paso con los botones que existen", async () => {
  reset();
  const { json } = await post({ provider: "zernio", apiKey: "sk" });
  assert.equal(json.ok, true);
  assert.deepEqual(json.accounts, []);
  assert.match(json.warnings[0], /todavía no tiene cuentas de Instagram o Facebook/);
  assert.match(json.warnings[0], /«Conectar Instagram» o «Conectar Facebook»/);
});

test("llave inválida y fallo de red se distinguen, sin texto de Zernio", async () => {
  reset();
  failure = new ZernioError(401);
  const denied = await post({ provider: "zernio", apiKey: "sk_mala" });
  assert.equal(denied.json.ok, false);
  assert.equal(denied.json.error, "API Key inválida o sin acceso");

  failure = new Error("ECONNRESET");
  const down = await post({ provider: "zernio", apiKey: "sk" });
  assert.equal(down.json.error, "No se pudo conectar con Zernio");
});
