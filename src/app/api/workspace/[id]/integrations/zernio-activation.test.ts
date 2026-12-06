import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { NextRequest } from "next/server";

// PUT /api/workspace/[id]/integrations — activar Zernio. El servidor habla
// con Zernio en nombre del negocio: consigue su perfil, comprueba que el
// Account ID sea de ESE perfil y, la primera vez, registra el webhook (cuyo
// secreto es el que verifica los avisos). Un rechazo de Zernio bloquea el
// guardado, como ya hace Conecta.

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";
process.env.NEXT_PUBLIC_APP_URL = "https://chat.korevux.com";

const WS = "11111111-1111-4111-8111-111111111111";

mock.module("@/lib/auth/workspace-access.ts", {
  exports: {
    requireWorkspaceMember: async () => ({ ok: true, userId: "user_1", role: "manager" }),
    readJsonBody: async (req: Request) => ({ ok: true, body: await req.json() }),
  },
});

let failEncrypt = false;
mock.module("@/shared/lib/integration-secrets.ts", {
  exports: {
    encryptCredentials: async (c: Record<string, unknown>) => {
      if (failEncrypt) throw new Error("bad key");
      return Object.fromEntries(
        Object.entries(c).map(([k, v]) => [
          k,
          typeof v === "string" && v && !v.startsWith("enc:") ? `enc:${v}` : v,
        ]),
      );
    },
    decryptCredentials: async (c: unknown) => c ?? {},
  },
});

mock.module("@/features/inbox/services/country-code.ts", {
  exports: { workspaceCountryCode: async () => "58" },
});

type Stored = { credentials: Record<string, unknown>; config: Record<string, unknown> };
let stored: Record<string, Stored> = {};
let rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
/** Escrituras de la configuración del negocio (workspace_settings). */
let settingsWrites: Array<Record<string, unknown>> = [];

const fakeSvc = {
  from: (table: string) => {
    if (table === "workspace_settings") {
      return {
        select: () => {
          const q: any = {
            eq: () => q,
            maybeSingle: async () => ({ data: null, error: null }),
          };
          return q;
        },
        upsert: async (row: Record<string, unknown>) => {
          settingsWrites.push(row);
          return { data: null, error: null };
        },
      };
    }
    return {
      select: () => {
        const filters: Record<string, unknown> = {};
        const q: any = {
          eq: (c: string, v: unknown) => ((filters[c] = v), q),
          in: (c: string, v: unknown) => ((filters[c] = v), q),
          maybeSingle: async () => {
            if (Array.isArray(filters.provider)) {
              const provider = (filters.provider as string[]).find((p) => stored[p]);
              return {
                data: provider
                  ? { id: "int_1", provider, enabled: true, config: stored[provider].config }
                  : null,
                error: null,
              };
            }
            return { data: stored[filters.provider as string] ?? null, error: null };
          },
        };
        return q;
      },
    };
  },
  rpc: async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, args });
    return { data: null, error: null };
  },
};
mock.module("@supabase/supabase-js", { exports: { createClient: () => fakeSvc } });

// El cliente de Zernio se simula: aquí importa lo que el PUT decide con él.
class ZernioError extends Error {
  status: number;
  code: string | null;
  constructor(message: string, status: number, body: { code?: string }) {
    super(message);
    this.status = status;
    this.code = body.code ?? null;
  }
}
type Registration = { url: string; profileId: string; name: string; secret: string };
const zernioCalls = {
  ensureProfile: [] as unknown[],
  belongs: [] as Array<{ profileId: string; accountId: string }>,
  register: [] as Registration[],
};
let profileAccounts = ["acc_mia"];
let registerError: Error | null = null;
let registerAnswer = { webhookId: "whk_1", secret: "sec_devuelto", created: true };
mock.module("@/features/inbox/services/zernio-client.ts", {
  exports: {
    ZernioError,
    zernioProfileName: (ws: string) => `Chat Korevux ${ws.slice(0, 8)}`,
    ensureProfile: async (args: unknown) => {
      zernioCalls.ensureProfile.push(args);
      return { id: "prof_1", externalId: WS };
    },
    accountBelongsToProfile: async (args: { profileId: string; accountId: string }) => {
      zernioCalls.belongs.push(args);
      return profileAccounts.includes(args.accountId);
    },
    registerInboxWebhook: async (args: Registration) => {
      zernioCalls.register.push(args);
      if (registerError) throw registerError;
      return registerAnswer;
    },
  },
});

const { PUT } = await import("./route.ts");
const params = { params: Promise.resolve({ id: WS }) };
const put = (body: unknown) =>
  PUT(
    new NextRequest(`http://localhost/api/workspace/${WS}/integrations`, {
      method: "PUT",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    params,
  );

function reset() {
  stored = {};
  rpcCalls = [];
  settingsWrites = [];
  zernioCalls.ensureProfile = [];
  zernioCalls.belongs = [];
  zernioCalls.register = [];
  profileAccounts = ["acc_mia"];
  registerError = null;
  registerAnswer = { webhookId: "whk_1", secret: "sec_devuelto", created: true };
  process.env.NEXT_PUBLIC_APP_URL = "https://chat.korevux.com";
}

const READY = {
  provider: "zernio",
  credentials: { zernio_api_key: "sk_nueva" },
  config: { zernio_account_id: "acc_mia", buffer_silence_seconds: 30 },
};

test("primera activación sin secreto: registra el webhook del perfil y guarda el secreto que devuelve", async () => {
  reset();
  const res = await put(READY);

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(rpcCalls.length, 1);
  const { fn, args } = rpcCalls[0];
  assert.equal(fn, "save_channel_integration");
  assert.equal(args.p_enabled, true);
  assert.deepEqual(args.p_credentials, {
    zernio_api_key: "enc:sk_nueva",
    webhook_signing_secret: "enc:sec_devuelto",
  });
  const savedConfig = args.p_config as Record<string, unknown>;
  assert.equal(savedConfig.zernio_account_id, "acc_mia");
  assert.equal(savedConfig.zernio_profile_id, "prof_1", "el perfil queda guardado con la integración");
  assert.equal(savedConfig.buffer_silence_seconds, 30, "el config del canal se conserva como antes");
  assert.deepEqual(settingsWrites[0], {
    workspace_id: WS,
    settings: { buffer_silence_seconds: 30 },
  });
});

test("el webhook se registra sin ?wsid, para el perfil del negocio, con un secreto generado aquí", async () => {
  reset();
  await put(READY);
  assert.deepEqual(zernioCalls.ensureProfile, [
    { apiKey: "sk_nueva", workspaceId: WS, name: "Chat Korevux 11111111" },
  ]);
  assert.deepEqual(zernioCalls.belongs, [{ apiKey: "sk_nueva", profileId: "prof_1", accountId: "acc_mia" }]);
  assert.equal(zernioCalls.register.length, 1);
  const registered = zernioCalls.register[0];
  assert.equal(registered.url, "https://chat.korevux.com/api/webhooks/zernio");
  assert.equal(registered.profileId, "prof_1");
  assert.equal(registered.name, "chat.korevux.com · 11111111", "reconocible en el panel de Zernio");
  assert.match(registered.secret, /^[0-9a-f]{48}$/, "Zernio nunca genera el secreto: lo generamos nosotros");
});

test("un secreto ya guardado no se toca ni se vuelve a registrar", async () => {
  reset();
  stored = {
    zernio: {
      credentials: { zernio_api_key: "enc:sk_guardada", webhook_signing_secret: "enc:sec_anterior" },
      config: { zernio_account_id: "acc_mia", zernio_profile_id: "prof_1" },
    },
  };
  const res = await put({
    provider: "zernio",
    credentials: { zernio_api_key: "••••••", webhook_signing_secret: "••••••" },
    config: { zernio_account_id: "acc_mia" },
  });

  assert.equal(res.status, 200);
  assert.equal(zernioCalls.register.length, 0, "ya hay secreto: no se registra otro webhook");
  assert.equal(zernioCalls.ensureProfile.length, 1, "el perfil y la cuenta sí se comprueban");
  assert.deepEqual(rpcCalls[0].args.p_credentials, {
    zernio_api_key: "enc:sk_guardada",
    webhook_signing_secret: "enc:sec_anterior",
  });
});

test("un Account ID de otro perfil (otro cliente) se rechaza y no se guarda nada", async () => {
  reset();
  // El perfil de este negocio solo tiene «acc_mia»: el id escrito es de otro.
  profileAccounts = ["acc_mia"];
  const res = await put({ ...READY, config: { zernio_account_id: "acc_de_otro_cliente" } });

  assert.equal(res.status, 422);
  assert.match((await res.json()).error, /no pertenece al perfil de Zernio de este negocio/);
  assert.equal(rpcCalls.length, 0);
  assert.equal(zernioCalls.register.length, 0, "sin comprobar la cuenta no se registra nada");
});

test("si Zernio rechaza el registro, el guardado se bloquea con un mensaje claro", async () => {
  reset();
  registerError = new ZernioError("[zernio] create webhook failed (400): max", 400, { code: "max_webhooks" });
  const res = await put(READY);

  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /Zernio no aceptó la configuración/);
  assert.equal(rpcCalls.length, 0, "sin webhook que la verifique, la integración quedaría muda: no se guarda");
});

test("un webhook ya existente cuyo secreto esta llave no ve explica qué hacer", async () => {
  reset();
  registerError = new ZernioError("hidden", 403, { code: "webhook_secret_hidden" });
  const res = await put(READY);

  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /no puede ver su secreto/);
  assert.equal(rpcCalls.length, 0);
});

test("sin NEXT_PUBLIC_APP_URL no se inventa una dirección: se responde con el motivo", async () => {
  reset();
  delete process.env.NEXT_PUBLIC_APP_URL;
  const res = await put(READY);

  assert.equal(res.status, 500);
  assert.match((await res.json()).error, /NEXT_PUBLIC_APP_URL/);
  assert.equal(zernioCalls.register.length, 0);
  assert.equal(rpcCalls.length, 0);
});

test("el primer guardado (desactivado, solo la llave) no habla con Zernio", async () => {
  reset();
  const res = await put({
    provider: "zernio",
    enabled: false,
    credentials: { zernio_api_key: "sk_nueva" },
    config: {},
  });

  assert.equal(res.status, 200);
  assert.equal(rpcCalls[0].args.p_enabled, false);
  assert.equal(zernioCalls.ensureProfile.length + zernioCalls.register.length, 0);
});

test("sin llave ninguna, el 422 de siempre dice cuál falta", async () => {
  reset();
  const res = await put({ provider: "zernio", config: { zernio_account_id: "acc_mia" } });

  assert.equal(res.status, 422);
  assert.equal((await res.json()).error, "Para activar Zernio falta la API Key.");
  assert.equal(zernioCalls.register.length, 0);
});
