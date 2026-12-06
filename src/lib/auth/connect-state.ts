// `state` de un solo uso para los flujos de "conectar mi cuenta" con un
// proveedor: el OAuth de Zernio (Instagram/Facebook) y el enlace de conexión
// de Conecta (WhatsApp).
//
// Por qué existe: los dos callbacks son redirecciones del navegador —URL
// públicas que terminan escribiendo la configuración de integraciones con el
// rol de servicio—. Antes bastaba con conocer el id de un workspace para
// avisar "conecté la cuenta X" y apuntar el canal de ese negocio a una cuenta
// ajena (hallazgo C1 de la auditoría del 2026-12-04).
//
// Cómo funciona (doble envío, sin base de datos):
//   1. El POST de conectar (sesión + administrador del workspace) emite un
//      token firmado y lo devuelve dos veces: en la dirección de retorno del
//      proveedor (`&state=`) y en una cookie httpOnly acotada a la ruta del
//      callback.
//   2. El callback solo acepta el aviso del proveedor cuando el `state` de la
//      URL verifica, no venció, se emitió para ese callback, ese workspace y
//      para el usuario que tiene la sesión —y es idéntico al de su cookie—.
//      La cookie se borra al consumirla, así la URL no se puede reutilizar.
//
// Ninguna de las dos mitades se puede inventar: la de la URL necesita la llave
// de firma; la de la cookie necesita el navegador del usuario (httpOnly la
// saca del alcance de los scripts y SameSite=Lax la mantiene fuera de los
// POST entre sitios, pero la deja viajar en la redirección de vuelta).

import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { checkWorkspaceMember } from "@/lib/auth/workspace-access";

/** Los dos callbacks que consumen un `state`. Un `state` de Zernio no sirve para Conecta. */
export const CONNECT_PURPOSES = ["zernio", "conecta"] as const;
export type ConnectPurpose = (typeof CONNECT_PURPOSES)[number];

/** Cuánto tiene un intento de conexión, desde que se pulsa «Conectar», para volver. */
export const CONNECT_STATE_TTL_MS = 10 * 60 * 1000;

const VERSION = "v1";

export interface ConnectState {
  /** El único callback que puede consumirlo. */
  purpose: ConnectPurpose;
  /** El usuario que empezó la conexión: tiene que ser el que vuelve. */
  userId: string;
  workspaceId: string;
  /** Solo Zernio: el perfil del workspace donde tiene que caer la cuenta. */
  profileId?: string;
  /** Solo Zernio: la plataforma que se está conectando. */
  platform?: "instagram" | "facebook";
  /** Aleatorio por emisión: dos `state` nunca comparten token. */
  jti: string;
  /** Epoch en milisegundos. */
  issuedAt: number;
  /** Epoch en milisegundos. */
  expiresAt: number;
}

export type ConnectStateInput = Omit<ConnectState, "jti" | "issuedAt" | "expiresAt">;

const stateSchema = z.object({
  purpose: z.enum(CONNECT_PURPOSES),
  userId: z.string().min(1),
  workspaceId: z.string().min(1),
  profileId: z.string().min(1).optional(),
  platform: z.enum(["instagram", "facebook"]).optional(),
  jti: z.string().min(1),
  issuedAt: z.number(),
  expiresAt: z.number(),
});

/**
 * Llave HMAC derivada de ENCRYPTION_KEY (HKDF-SHA256, así la llave AES que
 * cifra las credenciales nunca se usa también como llave de firma). Se lee en
 * cada llamada y no se cachea: sin ENCRYPTION_KEY debe fallar la petición que
 * la necesite, no el arranque de la app.
 */
function signingKey(): Buffer {
  const raw = process.env.ENCRYPTION_KEY;
  if (!raw) throw new Error("ENCRYPTION_KEY env var is not set");
  const ikm = Buffer.from(raw, "base64");
  if (ikm.length !== 32) {
    throw new Error(`ENCRYPTION_KEY must be 32 bytes (got ${ikm.length}).`);
  }
  return Buffer.from(
    hkdfSync("sha256", ikm, Buffer.alloc(0), `connect-state/${VERSION}`, 32),
  );
}

function sign(payload: string): string {
  return createHmac("sha256", signingKey())
    .update(`${VERSION}:${payload}`)
    .digest("base64url");
}

/** `true` solo si `a` y `b` son iguales byte a byte, sin delatarlo por tiempo. */
function sameBytes(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Emite el token que viaja a la vuelta del proveedor: `<payload>.<firma>`.
 * El payload es JSON en base64url (ids públicos y vencimiento, nada secreto).
 */
export function issueConnectState(
  input: ConnectStateInput,
  ttlMs: number = CONNECT_STATE_TTL_MS,
): string {
  const issuedAt = Date.now();
  const payload = Buffer.from(
    JSON.stringify({
      ...input,
      jti: randomBytes(16).toString("base64url"),
      issuedAt,
      expiresAt: issuedAt + ttlMs,
    }),
    "utf8",
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/**
 * Valida un `state`: firma, propósito, workspace y vencimiento. Devuelve
 * `null` ante cualquier cosa rara —el llamador no distingue por qué—.
 * `expected.workspaceId` es el que venía en la URL (`wsid`): un token de
 * otro workspace no sirve aunque esté bien firmado.
 */
export function verifyConnectState(
  token: string,
  expected: { purpose: ConnectPurpose; workspaceId: string },
  now: number = Date.now(),
): ConnectState | null {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);

  if (!sameBytes(signature, sign(payload))) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const result = stateSchema.safeParse(parsed);
  if (!result.success) return null;
  const state: ConnectState = result.data;

  if (state.purpose !== expected.purpose) return null;
  if (state.workspaceId !== expected.workspaceId) return null;
  if (state.expiresAt <= now) return null;
  return state;
}

// ─── Cookie ──────────────────────────────────────────────────────────────────

export function connectStateCookieName(purpose: ConnectPurpose): string {
  return `connect_state_${purpose}`;
}

function callbackPath(purpose: ConnectPurpose): string {
  return `/api/integrations/${purpose}/callback`;
}

/** `Secure` en todas partes, salvo en desarrollo local (loopback por http). */
function isSecureRequest(request: { nextUrl: URL }): boolean {
  if (request.nextUrl.protocol === "https:") return true;
  const host = request.nextUrl.hostname;
  return !(host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]");
}

/**
 * La cookie `Set-Cookie` con el `state` de un propósito. Con `token: null`
 * devuelve la que la borra (misma ruta, Max-Age 0).
 *
 * httpOnly: ningún script de la página la lee. SameSite=Lax: no viaja en POST
 * entre sitios, sí en la redirección de vuelta del proveedor. Path acotado al
 * callback: no se manda a ninguna otra ruta de la app.
 */
export function connectStateCookie(
  purpose: ConnectPurpose,
  token: string | null,
  request: { nextUrl: URL },
): string {
  const parts = [
    `${connectStateCookieName(purpose)}=${token ?? ""}`,
    `Path=${callbackPath(purpose)}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${token ? Math.floor(CONNECT_STATE_TTL_MS / 1000) : 0}`,
  ];
  if (isSecureRequest(request)) parts.push("Secure");
  return parts.join("; ");
}

// ─── Puerta del callback ─────────────────────────────────────────────────────

export type ConnectCallbackDecision =
  | { ok: true; state: ConnectState; clearCookie: string }
  | {
      ok: false;
      reason:
        | "no_state"
        | "cookie_mismatch"
        | "invalid_state"
        | "not_signed_in"
        | "not_admin"
        | "other_user";
      clearCookie?: string;
    };

/**
 * Todo lo que un callback debe comprobar antes de escribir algo, en orden:
 * `state` en la URL, igual a la cookie, bien firmado y sin vencer, emitido
 * para este callback y este workspace, y a nombre del administrador que
 * tiene la sesión ahora mismo.
 *
 * `clearCookie` viene cuando la URL y la cookie coinciden —es el intento del
 * propio usuario, bueno o vencido, y se consume para que no se repita—. Si no
 * coinciden no se toca la cookie: un enlace falsificado enviado a la víctima
 * no debe romper la conexión que ella tenía a medias.
 *
 * Devuelve también un `reason` para el registro del servidor; al usuario se
 * le manda siempre el mismo aviso, sin detalles.
 */
export async function checkConnectCallback(
  request: NextRequest,
  expected: { purpose: ConnectPurpose; workspaceId: string },
): Promise<ConnectCallbackDecision> {
  const params = request.nextUrl.searchParams;
  const token = params.get("state");
  const cookie = request.cookies.get(connectStateCookieName(expected.purpose))?.value ?? null;

  const matched = Boolean(token) && Boolean(cookie) && sameBytes(token ?? "", cookie ?? "");
  const clearCookie = matched ? connectStateCookie(expected.purpose, null, request) : null;

  if (!token || !cookie) return { ok: false, reason: "no_state" };
  if (!matched || !clearCookie) return { ok: false, reason: "cookie_mismatch" };

  const state = verifyConnectState(token, expected);
  if (!state) return { ok: false, reason: "invalid_state", clearCookie };

  // La sesión viaja en la redirección (Lax): sin usuario no hay conexión.
  const member = await checkWorkspaceMember(expected.workspaceId, { minRole: "admin" });
  if (!member.ok) {
    return {
      ok: false,
      reason: member.status === 401 ? "not_signed_in" : "not_admin",
      clearCookie,
    };
  }
  if (member.userId !== state.userId) {
    return { ok: false, reason: "other_user", clearCookie };
  }

  return { ok: true, state, clearCookie };
}
