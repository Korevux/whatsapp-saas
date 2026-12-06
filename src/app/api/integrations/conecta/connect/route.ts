import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspaceMember } from "@/lib/auth/workspace-access";
import {
  connectStateCookie,
  issueConnectState,
} from "@/lib/auth/connect-state";
import { resolveConnectSecrets } from "@/features/inbox/services/connect-credentials";
import { createConnectLink } from "@/features/inbox/services/conecta-client";

// Generates Conecta's number-connection link for a workspace (T-3.1.2).
// Admins of the workspace only — the same gate as saving the integration.
// The org key + client id are typed in Settings and never leave the server.
// The merchant opens the returned url, authorizes their WhatsApp Business
// number, and the browser lands on /api/integrations/conecta/callback
// carrying our `wsid` plus a one-time `state`; the same `state` travels in an
// httpOnly cookie, and the callback only writes the account when both halves
// match — see src/lib/auth/connect-state.ts.

const bodySchema = z.object({
  orgKey: z.string().min(1, "Organization Key requerida"),
  clientId: z.string().min(1, "Client ID requerido"),
  workspaceId: z.string().uuid("workspaceId inválido"),
});

export async function POST(req: NextRequest) {
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: parsed.error.issues[0].message },
      { status: 400 },
    );
  }
  const { orgKey, clientId, workspaceId } = parsed.data;

  // Linking a number changes what this workspace sends from: admins only
  // (integrations_write_admins), and the user has to belong to THIS
  // workspace — knowing its id is not enough.
  const auth = await requireWorkspaceMember(workspaceId, { minRole: "admin" });
  if (!auth.ok) return auth.response;

  // "••••••" means the saved value (the form never sees the real one back).
  const creds = await resolveConnectSecrets({
    typed: { conecta_org_key: orgKey, conecta_client_id: clientId },
    workspaceId,
    provider: "conecta",
  });
  const missing = [
    !creds.conecta_org_key && "la Organization Key",
    !creds.conecta_client_id && "el Client ID",
  ].filter(Boolean);
  if (missing.length > 0) {
    return NextResponse.json(
      { ok: false, error: `Escribe ${missing.join(" y ")} de Conecta para generar el enlace` },
      { status: 400 },
    );
  }

  try {
    // What the callback will demand back: this user and this workspace, unexpired.
    const state = issueConnectState({
      purpose: "conecta",
      userId: auth.userId,
      workspaceId,
    });
    const redirectUrl = new URL(
      "/api/integrations/conecta/callback",
      req.nextUrl.origin,
    );
    redirectUrl.searchParams.set("wsid", workspaceId);
    redirectUrl.searchParams.set("state", state);

    const link = await createConnectLink({
      auth: { orgKey: creds.conecta_org_key, clientId: creds.conecta_client_id },
      redirectUrl: redirectUrl.toString(),
    });
    return NextResponse.json(
      { ok: true, url: link.url, linkId: link.linkId },
      { headers: { "Set-Cookie": connectStateCookie("conecta", state, req) } },
    );
  } catch (err) {
    console.error(
      "[integrations/conecta/connect] error:",
      err instanceof Error ? err.message : "unknown",
    );
    return NextResponse.json({
      ok: false,
      error: "No se pudo generar el enlace de conexión (¿credenciales válidas?)",
    });
  }
}
