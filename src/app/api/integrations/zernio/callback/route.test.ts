import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { NextRequest, NextResponse } from "next/server";

// GET /api/integrations/zernio/callback — el aviso con el que Zernio devuelve
// al usuario tras autorizar su cuenta de Instagram/Facebook.
//
// Es una redirección del navegador: cualquiera puede llamarla. Escribe la
// cuenta conectada en la configuración del workspace con el rol de servicio,
// así que solo acepta el aviso cuando el `state` de la URL coincide con su
// cookie httpOnly, verifica, no venció, es de este workspace y vuelve el
// administrador que lo empezó (hallazgo C1, el agujero de seguridad).

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

const ORIGIN = "https://app.example.com";
const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";
const ROW = { id: "int_zernio_1" };

let memberResult: unknown = { ok: true, userId: "user_1", role: "admin" };
mock.module("@/lib/auth/workspace-access.ts", {
  exports: {
    requireWorkspaceMember: async () => memberResult,
    checkWorkspaceMember: async () => memberResult,
  },
});

type Update = { row: Record<string, unknown>; eqs: Array<[string, unknown]> };
/** Cada UPDATE que el callback intenta: sirve para afirmar que NO se escribió. */
let updates: Update[] = [];
/** Fila guardada de Zernio (o null: todavía no guardó nada). */
let storedRow: Record<string, unknown> | null = { id: ROW.id, config: { keep: "me" } };
let readError: { message: string } | null = null;
let updateError: { message: string } | null = null;

const fakeSvc = {
  from: () => ({
    select: () => {
      const chain: Record<string, unknown> = {
        eq: () => chain,
        maybeSingle: async () => ({ data: readError ? null : storedRow, error: readError }),
      };
      return chain;
    },
    update: (row: Record<string, unknown>) => {
      const eqs: Array<[string, unknown]> = [];
      const chain = {
        eq: (col: string, val: unknown) => {
          eqs.push([col, val]);
          return chain;
        },
        // El callback hace `await …update().eq()`: la cadena se puede esperar.
        then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
          Promise.resolve({ error: updateError }).then(resolve, reject),
      };
      updates.push({ row, eqs });
      return chain;
    },
  }),
};
mock.module("@supabase/supabase-js", {
  exports: { createClient: () => fakeSvc },
});

// El flujo real empieza en el POST de conectar: se usa de verdad para tener
// un `state` y una cookie legítimos.
mock.module("@/features/inbox/services/zernio-client.ts", {
  exports: {
    ZERNIO_DM_PLATFORMS: ["instagram", "facebook"],
    zernioProfileName: (workspaceId: string) => `Chat Korevux ${workspaceId.slice(0, 8)}`,
    ensureProfile: async () => ({ id: "prof_1", externalId: WS }),
    getConnectUrl: async () => ({ authUrl: "https://zernio.com/connect/abc" }),
  },
});

const {
  connectStateCookie,
  connectStateCookieName,
  issueConnectState,
} = await import("@/lib/auth/connect-state.ts");
const { POST: connect } = await import("../connect/route.ts");
const { GET } = await import("./route.ts");

const GOOD = { connected: "instagram", accountId: "acc_nueva", username: "tienda.oficial", profileId: "prof_1" };

/** Lo que el POST de conectar le deja al navegador: el state y su cookie. */
async function startFlow(body: Partial<Record<"apiKey" | "platform" | "workspaceId", string>> = {}) {
  const res = await connect(
    new NextRequest(new URL("/api/integrations/zernio/connect", ORIGIN), {
      method: "POST",
      body: JSON.stringify({ apiKey: "typed_key", platform: "instagram", workspaceId: WS, ...body }),
      headers: { "content-type": "application/json" },
    }),
  );
  const cookie = res.headers.get("set-cookie");
  assert.ok(cookie, "el POST de conectar no dejó cookie");
  const token = cookie.split(";")[0].split("=")[1];
  return { token, cookie: `${connectStateCookieName("zernio")}=${token}` };
}

/** El navegador volviendo de Zernio. */
function back(query: Record<string, string | undefined>, cookie?: string | null) {
  const url = new URL("/api/integrations/zernio/callback", ORIGIN);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return new NextRequest(url, { headers: cookie ? { cookie } : {} });
}

async function land(req: NextRequest) {
  const res = await GET(req);
  const location = new URL(res.headers.get("location") ?? "");
  return {
    status: res.status,
    redirectPath: location.pathname,
    result: location.searchParams.get("zernio"),
    setCookie: res.headers.get("set-cookie"),
  };
}

function reset() {
  memberResult = { ok: true, userId: "user_1", role: "admin" };
  updates = [];
  storedRow = { id: ROW.id, config: { keep: "me" } };
  readError = null;
  updateError = null;
}

test("el ataque original — solo wsid, cuenta y perfil, sin state — ya no escribe nada", async () => {
  reset();
  const { result, redirectPath } = await land(back({ wsid: WS, ...GOOD }));

  assert.equal(updates.length, 0, "no se escribió la cuenta del atacante");
  assert.equal(redirectPath, "/settings");
  assert.equal(result, "expired");
});

test("con el state en la URL pero sin su cookie (enlace copiado a otro navegador): rechazado", async () => {
  reset();
  const { token } = await startFlow();
  const out = await land(back({ wsid: WS, state: token, ...GOOD }));

  assert.equal(updates.length, 0);
  assert.equal(out.result, "expired");
  assert.equal(out.setCookie, null, "no toca cookies que no coinciden");
});

test("state de la URL distinto a su cookie: rechazado y la cookie buena sigue ahí", async () => {
  reset();
  const legit = await startFlow();
  const forged = issueConnectState({
    purpose: "zernio",
    userId: "user_1",
    workspaceId: WS,
    profileId: "prof_1",
    platform: "instagram",
  });
  const out = await land(back({ wsid: WS, state: forged, ...GOOD }, legit.cookie));

  assert.equal(updates.length, 0);
  assert.equal(out.result, "expired");
  assert.equal(out.setCookie, null);
});

test("state inventado con una cookie igual: rechazado y se consume", async () => {
  reset();
  const bogus = `${Buffer.from('{"purpose":"zernio"}').toString("base64url")}.${"A".repeat(43)}`;
  const out = await land(back({ wsid: WS, state: bogus, ...GOOD }, `${connectStateCookieName("zernio")}=${bogus}`));

  assert.equal(updates.length, 0);
  assert.equal(out.result, "expired");
  assert.match(out.setCookie ?? "", /^connect_state_zernio=; .*Max-Age=0/);
});

test("state vencido: rechazado sin escribir", async () => {
  reset();
  const req0 = new NextRequest(new URL("/api/integrations/zernio/callback", ORIGIN));
  const token = issueConnectState(
    { purpose: "zernio", userId: "user_1", workspaceId: WS, profileId: "prof_1", platform: "instagram" },
    -1000,
  );
  const out = await land(back({ wsid: WS, state: token, ...GOOD }, connectStateCookie("zernio", token, req0)));

  assert.equal(updates.length, 0);
  assert.equal(out.result, "expired");
});

test("state de otro workspace, o del flujo de Conecta: rechazado", async () => {
  reset();
  const req0 = new NextRequest(new URL("/api/integrations/zernio/callback", ORIGIN));
  const base = { userId: "user_1", profileId: "prof_1", platform: "instagram" as const };

  const foreign = issueConnectState({ purpose: "zernio", workspaceId: OTHER_WS, ...base });
  const a = await land(back({ wsid: WS, state: foreign, ...GOOD }, connectStateCookie("zernio", foreign, req0)));
  assert.equal(a.result, "expired");

  const conecta = issueConnectState({ purpose: "conecta", userId: "user_1", workspaceId: WS });
  const b = await land(back({ wsid: WS, state: conecta, ...GOOD }, connectStateCookie("zernio", conecta, req0)));
  assert.equal(b.result, "expired");

  assert.equal(updates.length, 0);
});

test("volvió sin sesión, siendo gerente, siendo otro usuario o sin ser del workspace: rechazado", async () => {
  for (const who of [
    { ok: false, status: 401 },
    { ok: false, status: 403, reason: "insufficient_role" },
    { ok: false, status: 403, reason: "not_member" },
    { ok: true, userId: "user_2", role: "admin" },
  ]) {
    reset();
    const flow = await startFlow();
    memberResult = who;
    const out = await land(back({ wsid: WS, state: flow.token, ...GOOD }, flow.cookie));

    assert.equal(updates.length, 0, JSON.stringify(who));
    assert.equal(out.result, "expired");
    assert.match(out.setCookie ?? "", /Max-Age=0/, "el intento se consume");
  }
});

test("flujo legítimo: escribe la cuenta, vuelve con «connected» y borra la cookie", async () => {
  reset();
  const flow = await startFlow();
  const out = await land(back({ wsid: WS, state: flow.token, ...GOOD }, flow.cookie));

  assert.equal(out.redirectPath, "/settings");
  assert.equal(out.result, "connected");
  assert.match(out.setCookie ?? "", /^connect_state_zernio=; Path=\/api\/integrations\/zernio\/callback; .*Max-Age=0/);

  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].eqs, [["id", ROW.id]]);
  assert.deepEqual(updates[0].row.config, {
    keep: "me", // lo que ya estaba guardado se conserva
    zernio_account_id: "acc_nueva",
    zernio_username: "tienda.oficial",
    zernio_profile_id: "prof_1",
  });
});

test("la misma URL no sirve dos veces: la primera respuesta ya borró la cookie", async () => {
  reset();
  const flow = await startFlow();
  const first = await land(back({ wsid: WS, state: flow.token, ...GOOD }, flow.cookie));
  assert.equal(first.result, "connected");
  assert.match(first.setCookie ?? "", /Max-Age=0/);

  // El navegador ya no la tiene: reutilizar el enlace (o recargar) no reescribe.
  updates = [];
  const again = await land(back({ wsid: WS, state: flow.token, ...GOOD }));
  assert.equal(again.result, "expired");
  assert.equal(updates.length, 0);
});

test("Facebook conectado cuando se pidió Instagram: no escribe", async () => {
  reset();
  const flow = await startFlow();
  const out = await land(back({ wsid: WS, state: flow.token, ...GOOD, connected: "facebook" }, flow.cookie));

  assert.equal(updates.length, 0);
  assert.equal(out.result, "error");
});

test("una cuenta de otro perfil (otro cliente) no se guarda", async () => {
  reset();
  const flow = await startFlow();
  const out = await land(back({ wsid: WS, state: flow.token, ...GOOD, profileId: "prof_de_otro" }, flow.cookie));

  assert.equal(updates.length, 0);
  assert.equal(out.result, "error");
});

test("Zernio volvió con error: redirige con «error» y no lee nada", async () => {
  reset();
  const out = await land(back({ wsid: WS, error: "access_denied", state: "x" }));
  assert.equal(out.result, "error");
  assert.equal(updates.length, 0);
});

test("un wsid que no es UUID responde 400", async () => {
  reset();
  const flow = await startFlow();
  for (const wsid of ["no-es-un-uuid", "", undefined]) {
    const res = await GET(back({ wsid, state: flow.token, ...GOOD }, flow.cookie));
    assert.equal(res.status, 400);
  }
  assert.equal(updates.length, 0);
});

test("sin la integración guardada todavía: «no_row» y no escribe", async () => {
  reset();
  storedRow = null;
  const flow = await startFlow();
  const out = await land(back({ wsid: WS, state: flow.token, ...GOOD }, flow.cookie));

  assert.equal(out.result, "no_row");
  assert.equal(updates.length, 0);
});

test("un fallo al leer o al guardar en la base de datos no se disfraza de éxito", async () => {
  reset();
  const flow = await startFlow();
  readError = { message: "db down" };
  const unreadable = await land(back({ wsid: WS, state: flow.token, ...GOOD }, flow.cookie));
  assert.equal(unreadable.result, "error", "antes un error de lectura salía como «no_row»");
  assert.equal(updates.length, 0);

  reset();
  const again = await startFlow();
  updateError = { message: "db down" };
  const unwritten = await land(back({ wsid: WS, state: again.token, ...GOOD }, again.cookie));
  assert.equal(unwritten.result, "error");
  assert.equal(updates.length, 1, "lo intentó una sola vez");
});
