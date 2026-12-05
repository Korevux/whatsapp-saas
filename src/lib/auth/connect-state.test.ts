import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { NextRequest } from "next/server";

// `state` de un solo uso para conectar Zernio / Conecta: firma, vencimiento,
// cookie del callback y la puerta completa que usan los dos callbacks.

process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");

const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";

let member: unknown = { ok: true, userId: "user_1", role: "admin" };
const memberCalls: unknown[] = [];
mock.module("@/lib/auth/workspace-access.ts", {
  exports: {
    requireWorkspaceMember: async (...args: unknown[]) => {
      memberCalls.push(args);
      return member;
    },
    checkWorkspaceMember: async (...args: unknown[]) => {
      memberCalls.push(args);
      return member;
    },
  },
});

const {
  CONNECT_STATE_TTL_MS,
  checkConnectCallback,
  connectStateCookie,
  connectStateCookieName,
  issueConnectState,
  verifyConnectState,
} = await import("./connect-state.ts");

const ZERNIO = { purpose: "zernio", workspaceId: WS } as const;
const input = {
  purpose: "zernio" as const,
  userId: "user_1",
  workspaceId: WS,
  profileId: "prof_1",
  platform: "instagram" as const,
};

function callback(query: Record<string, string>, cookie?: string | null, origin = "https://app.example.com") {
  const url = new URL("/api/integrations/zernio/callback", origin);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = `${connectStateCookieName("zernio")}=${cookie}`;
  return new NextRequest(url, { headers });
}

test("el state vuelve íntegro: propósito, usuario, workspace, perfil y plataforma", () => {
  const token = issueConnectState(input);
  const state = verifyConnectState(token, ZERNIO);
  assert.ok(state);
  assert.equal(state.userId, "user_1");
  assert.equal(state.workspaceId, WS);
  assert.equal(state.profileId, "prof_1");
  assert.equal(state.platform, "instagram");
  assert.equal(state.expiresAt - state.issuedAt, CONNECT_STATE_TTL_MS);
  assert.equal(CONNECT_STATE_TTL_MS, 10 * 60 * 1000);
});

test("cada emisión es distinta (lleva hora de emisión)", () => {
  assert.notEqual(issueConnectState(input), issueConnectState(input));
});

test("un payload tocado o una firma inventada no verifican", () => {
  const token = issueConnectState(input);
  const [payload, signature] = token.split(".");

  const forged = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  forged.workspaceId = OTHER_WS;
  const swapped = `${Buffer.from(JSON.stringify(forged), "utf8").toString("base64url")}.${signature}`;
  assert.equal(verifyConnectState(swapped, ZERNIO), null, "otro workspace con la firma original");

  assert.equal(verifyConnectState(`${payload}.${"A".repeat(43)}`, ZERNIO), null, "firma al azar");
  assert.equal(verifyConnectState("sin-punto", ZERNIO), null);
  assert.equal(verifyConnectState(`${payload}.`, ZERNIO), null);
  assert.equal(verifyConnectState(`basura.${signature}`, ZERNIO), null, "payload que no es JSON");
  assert.equal(verifyConnectState("", ZERNIO), null);
});

test("firmado con otra ENCRYPTION_KEY no verifica", () => {
  const token = issueConnectState(input);
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 10).toString("base64");
  try {
    assert.equal(verifyConnectState(token, ZERNIO), null);
  } finally {
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  }
});

test("vencido a los 10 minutos; un segundo antes todavía sirve", () => {
  const token = issueConnectState(input);
  const issuedAt = Date.now();
  assert.ok(verifyConnectState(token, ZERNIO, issuedAt + CONNECT_STATE_TTL_MS - 1000));
  assert.equal(verifyConnectState(token, ZERNIO, issuedAt + CONNECT_STATE_TTL_MS + 1), null);
});

test("sirve para su propio callback y workspace, no para otros", () => {
  const token = issueConnectState(input);
  assert.equal(verifyConnectState(token, { purpose: "conecta", workspaceId: WS }), null);
  assert.equal(verifyConnectState(token, { purpose: "zernio", workspaceId: OTHER_WS }), null);

  const conecta = issueConnectState({ purpose: "conecta", userId: "user_1", workspaceId: WS });
  assert.ok(verifyConnectState(conecta, { purpose: "conecta", workspaceId: WS }));
  assert.equal(verifyConnectState(conecta, ZERNIO), null);
});

test("sin ENCRYPTION_KEY no se puede emitir ni verificar (falla cerrado)", () => {
  const token = issueConnectState(input);
  const saved = process.env.ENCRYPTION_KEY;
  delete process.env.ENCRYPTION_KEY;
  try {
    assert.throws(() => issueConnectState(input), /ENCRYPTION_KEY/);
    assert.throws(() => verifyConnectState(token, ZERNIO), /ENCRYPTION_KEY/);
  } finally {
    process.env.ENCRYPTION_KEY = saved;
  }
});

test("la cookie: httpOnly, SameSite=Lax, solo la ruta del callback, 10 minutos, Secure en https", () => {
  const req = new NextRequest("https://app.example.com/api/integrations/zernio/connect");
  const cookie = connectStateCookie("zernio", "abc.def", req);
  assert.equal(
    cookie,
    "connect_state_zernio=abc.def; Path=/api/integrations/zernio/callback; HttpOnly; SameSite=Lax; Max-Age=600; Secure",
  );
  assert.match(connectStateCookie("conecta", "abc.def", req), /^connect_state_conecta=abc\.def; Path=\/api\/integrations\/conecta\/callback; /);
});

test("la cookie no lleva Secure solo en desarrollo local (loopback por http)", () => {
  const local = new NextRequest("http://localhost:3000/api/integrations/zernio/connect");
  assert.doesNotMatch(connectStateCookie("zernio", "abc.def", local), /Secure/);
  const plain = new NextRequest("http://app.example.com/api/integrations/zernio/connect");
  assert.match(connectStateCookie("zernio", "abc.def", plain), /;\s*Secure$/);
});

test("la cookie que borra: misma ruta y nombre, vacía, Max-Age 0", () => {
  const req = new NextRequest("https://app.example.com/api/integrations/zernio/callback");
  assert.equal(
    connectStateCookie("zernio", null, req),
    "connect_state_zernio=; Path=/api/integrations/zernio/callback; HttpOnly; SameSite=Lax; Max-Age=0; Secure",
  );
});

// ─── Puerta del callback ─────────────────────────────────────────────────────

test("con state y cookie iguales, usuario administrador: pasa y consume la cookie", async () => {
  member = { ok: true, userId: "user_1", role: "admin" };
  memberCalls.length = 0;
  const token = issueConnectState(input);
  const req = callback({ wsid: WS, state: token }, token);
  const decision = await checkConnectCallback(req, ZERNIO);

  assert.equal(decision.ok, true);
  if (!decision.ok) return;
  assert.equal(decision.state.profileId, "prof_1");
  assert.match(decision.clearCookie, /^connect_state_zernio=; .*Max-Age=0/);
  assert.deepEqual(memberCalls, [[WS, { minRole: "admin" }]]);
});

test("sin state en la URL, o sin cookie: se rechaza y la cookie ajena no se toca", async () => {
  const token = issueConnectState(input);
  const onlyCookie = callback({ wsid: WS }, token);
  const a = await checkConnectCallback(onlyCookie, ZERNIO);
  assert.deepEqual(a, { ok: false, reason: "no_state" });

  const onlyUrl = callback({ wsid: WS, state: token });
  const b = await checkConnectCallback(onlyUrl, ZERNIO);
  assert.deepEqual(b, { ok: false, reason: "no_state" });
});

test("state de la URL distinto a su cookie (enlace falsificado): rechazado sin borrar la cookie buena", async () => {
  const legit = issueConnectState(input);
  const forged = issueConnectState({ ...input, userId: "attacker" });
  const req = callback({ wsid: WS, state: forged }, legit);

  assert.deepEqual(await checkConnectCallback(req, ZERNIO), { ok: false, reason: "cookie_mismatch" });
});

test("URL y cookie iguales pero inventadas: rechazado y se consume", async () => {
  const bogus = `${Buffer.from('{"a":1}').toString("base64url")}.${"A".repeat(43)}`;
  const decision = await checkConnectCallback(callback({ wsid: WS, state: bogus }, bogus), ZERNIO);
  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.reason, "invalid_state");
  assert.match(decision.clearCookie ?? "", /Max-Age=0/);
});

test("vencido, de otro workspace o del otro proveedor: rechazado como inválido", async () => {
  const expired = issueConnectState(input, -1000);
  assert.equal(
    (await checkConnectCallback(callback({ wsid: WS, state: expired }, expired), ZERNIO)).ok,
    false,
  );

  const foreign = issueConnectState({ ...input, workspaceId: OTHER_WS });
  const other = await checkConnectCallback(callback({ wsid: WS, state: foreign }, foreign), ZERNIO);
  assert.equal(other.ok, false);

  const conecta = issueConnectState({ purpose: "conecta", userId: "user_1", workspaceId: WS });
  assert.equal(
    (await checkConnectCallback(callback({ wsid: WS, state: conecta }, conecta), ZERNIO)).ok,
    false,
  );
});

test("sin sesión, sin ser administrador o siendo otro usuario: rechazado", async () => {
  const token = issueConnectState(input);
  const run = async (who: unknown) => {
    member = who;
    return checkConnectCallback(callback({ wsid: WS, state: token }, token), ZERNIO);
  };

  const signedOut = await run({ ok: false, status: 401 });
  assert.equal(signedOut.ok === false && signedOut.reason, "not_signed_in");
  assert.match(signedOut.ok ? "" : signedOut.clearCookie ?? "", /Max-Age=0/, "el intento se consume");

  const manager = await run({ ok: false, status: 403, reason: "insufficient_role" });
  assert.equal(manager.ok === false && manager.reason, "not_admin");

  const outsider = await run({ ok: false, status: 403, reason: "not_member" });
  assert.equal(outsider.ok === false && outsider.reason, "not_admin");

  const otherUser = await run({ ok: true, userId: "user_2", role: "admin" });
  assert.equal(otherUser.ok === false && otherUser.reason, "other_user");
});
