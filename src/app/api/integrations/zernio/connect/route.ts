import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspaceMember } from "@/lib/auth/workspace-access";
import {
  connectStateCookie,
  issueConnectState,
} from "@/lib/auth/connect-state";
import { resolveConnectSecrets } from "@/features/inbox/services/connect-credentials";
import {
  ensureProfile,
  getConnectUrl,
  zernioProfileName,
  ZERNIO_DM_PLATFORMS,
} from "@/features/inbox/services/zernio-client";

// Starts Zernio's OAuth flow for a workspace (T-2.1.1/T-2.1.3). Admins of
// the workspace only — the same gate as saving the integration. The API key
// is typed in Settings and never leaves the server — here it is used once to
// (1) find-or-create the workspace's Zernio profile (externalId = workspace
// id, the multi-tenant routing key the webhooks carry back) and (2) get the
// hosted authUrl for Instagram or Facebook.
//
// The callback comes back on /api/integrations/zernio/callback carrying our
// `wsid` plus a one-time `state` (Zernio preserves the params we add to the
// redirect_url). The same `state` travels in an httpOnly cookie, and the
// callback only writes the connected account when both halves match — see
// src/lib/auth/connect-state.ts.

const bodySchema = z.object({
  apiKey: z.string().min(1, "API key requerida"),
  platform: z.enum(ZERNIO_DM_PLATFORMS),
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
  const { apiKey: typedApiKey, platform, workspaceId } = parsed.data;

  // Connecting an account changes what this workspace sends from: admins
  // only (integrations_write_admins), and the user has to belong to THIS
  // workspace — knowing its id is not enough.
  const auth = await requireWorkspaceMember(workspaceId, { minRole: "admin" });
  if (!auth.ok) return auth.response;

  // "••••••" means the saved key (the form never sees the real one back).
  const { zernio_api_key: apiKey } = await resolveConnectSecrets({
    typed: { zernio_api_key: typedApiKey },
    workspaceId,
    provider: "zernio",
  });
  if (!apiKey) {
    return NextResponse.json(
      { ok: false, error: "Escribe la API Key de Zernio para conectar" },
      { status: 400 },
    );
  }

  try {
    const profile = await ensureProfile({
      apiKey,
      workspaceId,
      name: zernioProfileName(workspaceId),
    });
    // What the callback will demand back: this user, this workspace, this
    // profile, this platform — and unexpired.
    const state = issueConnectState({
      purpose: "zernio",
      userId: auth.userId,
      workspaceId,
      profileId: profile.id,
      platform,
    });
    const redirectUrl = new URL(
      "/api/integrations/zernio/callback",
      req.nextUrl.origin,
    );
    redirectUrl.searchParams.set("wsid", workspaceId);
    redirectUrl.searchParams.set("state", state);

    const { authUrl } = await getConnectUrl({
      apiKey,
      platform,
      profileId: profile.id,
      redirectUrl: redirectUrl.toString(),
    });
    return NextResponse.json(
      { ok: true, authUrl, profileId: profile.id },
      { headers: { "Set-Cookie": connectStateCookie("zernio", state, req) } },
    );
  } catch (err) {
    console.error(
      "[integrations/zernio/connect] error:",
      err instanceof Error ? err.message : "unknown",
    );
    return NextResponse.json({
      ok: false,
      error: "No se pudo iniciar la conexión con Zernio (¿API Key válida?)",
    });
  }
}
