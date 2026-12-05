import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { NextRequest } from "next/server";

// GET /api/integrations/conecta/callback — el aviso con el que Conecta
// devuelve al usuario tras autorizar su número de WhatsApp.
//
// Es una redirección del navegador: cualquiera puede llamarla, y escribe el
// Account ID en la configuración del workspace con el rol de servicio. Solo
// acepta el aviso cuando el `state` de la URL coincide con su cookie httpOnly,
// verifica, no venció, es de este workspace y vuelve el administrador que lo
// empezó (hallazgo C1, el agujero de seguridad).

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

const ORIGIN = "https://app.example.com";
const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";
const ROW = { id: "int_conecta_1" };

let memberResult: unknown = { ok: true, userId: "user_1", role: "admin" };
mock.module("@/lib/auth/workspace-access.ts", {
  exports: {
    requireWorkspaceMember: async () => memberResult,
    checkWorkspaceMember: async () => memberResult,
  },
});

let updates: Array<{ row: Record<string, unknown>; eqs: Array<[string, unknown]> }> = [];
let storedRow: Record<string, unknown> | null = { id: ROW.id, config: { keep: "me" } };
const fakeSvc = {
  from: () => ({
    select: () => {
      const chain: Record<string, unknown> = {
        eq: () => chain,
        maybeSingle: async () => ({ data: storedRow, error: null }),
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
        then: (resolve: (v: unknown) => void) => Promise.resolve({ error: null }).then(resolve),
      };
      updates.push({ row, eqs });
      return chain;
    },
  }),
};
mock.module("@supabase/supabase-js", {
  exports: { createClient: () => fakeSvc },
});

mock.module("@/features/inbox/services/conecta-client.ts", {
  exports: {
    createConnectLink: async () => ({ url: "https://conecta.tecnolink.net/link/abc", linkId: "lnk_1" }),
  },
});

const {
  connectStateCookie,
  connectStateCookieName,
  issueConnectState,
} = await import("@/lib/auth/connect-state.ts");
const { POST: connect } = await import("../connect/route.ts");
const { GET } = await import("./route.ts");

const GOOD = { accountId: "acc_nuevo", phone_number: "+584120000000" };

/** Lo que el POST de conectar le deja al navegador: el state y su cookie. */
async function startFlow() {
  const res = await connect(
    new NextRequest(new URL("/api/integrations/conecta/connect", ORIGIN), {
      method: "POST",
      body: JSON.stringify({ orgKey: "ck_org_typed", clientId: "cli_typed", workspaceId: WS }),
      headers: { "content-type": "application/json" },
    }),
  );
  const cookie = res.headers.get("set-cookie");
  assert.ok(cookie, "el POST de conectar no dejó cookie");
  const token = cookie.split(";")[0].split("=")[1];
  return { token, cookie: `${connectStateCookieName("conecta")}=${token}` };
}

function back(query: Record<string, string | undefined>, cookie?: string | null) {
  const url = new URL("/api/integrations/conecta/callback", ORIGIN);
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
    result: location.searchParams.get("conecta"),
    setCookie: res.headers.get("set-cookie"),
  };
}

function reset() {
  memberResult = { ok: true, userId: "user_1", role: "admin" };
  updates = [];
  storedRow = { id: ROW.id, config: { keep: "me" } };
}

test("el ataque original — solo wsid y un Account ID ajeno — ya no escribe nada", async () => {
  reset();
  const out = await land(back({ wsid: WS, ...GOOD }));

  assert.equal(updates.length, 0, "no se escribió la cuenta del atacante");
  assert.equal(out.redirectPath, "/settings");
  assert.equal(out.result, "expired");
});

test("state sin su cookie, cookie distinta al state, state vencido, de otro workspace o de Zernio: rechazados", async () => {
  const req0 = new NextRequest(new URL("/api/integrations/conecta/callback", ORIGIN));
  const cases: Array<[string, () => Promise<{ token: string; cookie?: string | null }>]> = [
    ["sin cookie", async () => ({ token: (await startFlow()).token })],
    [
      "cookie de otro intento",
      async () => {
        const legit = await startFlow();
        const other = issueConnectState({ purpose: "conecta", userId: "user_1", workspaceId: WS });
        return { token: other, cookie: legit.cookie };
      },
    ],
    [
      "vencido",
      async () => {
        const token = issueConnectState({ purpose: "conecta", userId: "user_1", workspaceId: WS }, -1000);
        return { token, cookie: connectStateCookie("conecta", token, req0) };
      },
    ],
    [
      "otro workspace",
      async () => {
        const token = issueConnectState({ purpose: "conecta", userId: "user_1", workspaceId: OTHER_WS });
        return { token, cookie: connectStateCookie("conecta", token, req0) };
      },
    ],
    [
      "state de Zernio",
      async () => {
        const token = issueConnectState({ purpose: "zernio", userId: "user_1", workspaceId: WS });
        return { token, cookie: connectStateCookie("conecta", token, req0) };
      },
    ],
  ];

  for (const [name, make] of cases) {
    reset();
    const { token, cookie } = await make();
    const out = await land(back({ wsid: WS, state: token, ...GOOD }, cookie));
    assert.equal(updates.length, 0, name);
    assert.equal(out.result, "expired", name);
  }
});

test("volvió sin sesión, siendo gerente o siendo otro usuario: rechazado", async () => {
  for (const who of [
    { ok: false, status: 401 },
    { ok: false, status: 403, reason: "insufficient_role" },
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

test("flujo legítimo: escribe el Account ID y el número, vuelve con «connected» y borra la cookie", async () => {
  reset();
  const flow = await startFlow();
  const out = await land(back({ wsid: WS, state: flow.token, ...GOOD }, flow.cookie));

  assert.equal(out.redirectPath, "/settings");
  assert.equal(out.result, "connected");
  assert.match(out.setCookie ?? "", /^connect_state_conecta=; .*Max-Age=0/);

  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].eqs, [["id", ROW.id]]);
  assert.deepEqual(updates[0].row.config, {
    keep: "me",
    conecta_account_id: "acc_nuevo",
    phone_number: "+584120000000",
  });
});

test("acepta la otra escritura de los nombres (account_id / phoneNumber)", async () => {
  reset();
  const flow = await startFlow();
  const out = await land(
    back({ wsid: WS, state: flow.token, account_id: "acc_snake", phoneNumber: "+584120000001" }, flow.cookie),
  );
  assert.equal(out.result, "connected");
  assert.deepEqual(updates[0].row.config, {
    keep: "me",
    conecta_account_id: "acc_snake",
    phone_number: "+584120000001",
  });
});

test("la misma URL no sirve dos veces: la primera respuesta ya borró la cookie", async () => {
  reset();
  const flow = await startFlow();
  assert.equal((await land(back({ wsid: WS, state: flow.token, ...GOOD }, flow.cookie))).result, "connected");

  updates = [];
  const again = await land(back({ wsid: WS, state: flow.token, ...GOOD }));
  assert.equal(again.result, "expired");
  assert.equal(updates.length, 0);
});

test("sin Account ID en el aviso: «error» y no escribe", async () => {
  reset();
  const flow = await startFlow();
  const out = await land(back({ wsid: WS, state: flow.token }, flow.cookie));
  assert.equal(out.result, "error");
  assert.equal(updates.length, 0);
});

test("Conecta volvió con error: redirige con «error» y no lee nada", async () => {
  reset();
  const out = await land(back({ wsid: WS, error: "denied" }));
  assert.equal(out.result, "error");
  assert.equal(updates.length, 0);
});

test("un wsid que no es UUID responde 400", async () => {
  reset();
  const flow = await startFlow();
  const res = await GET(back({ wsid: "abc", state: flow.token, ...GOOD }, flow.cookie));
  assert.equal(res.status, 400);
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
