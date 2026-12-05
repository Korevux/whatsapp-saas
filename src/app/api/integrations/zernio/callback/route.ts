import { NextRequest, NextResponse } from "next/server";
import { createClient as createSbClient } from "@supabase/supabase-js";
import { z } from "zod";
import { checkConnectCallback } from "@/lib/auth/connect-state";

// Zernio OAuth callback (T-2.1.2). Zernio redirects the merchant here with
// `connected`, `accountId`, `username`, `profileId` (+ our own `wsid` and
// `state`, which survive the redirect).
//
// It is a browser redirect, so it cannot be gated like an API route — but it
// still writes the workspace's integration config, and that is exactly what
// anyone who knew a workspace id used to be able to do. The `state` is the
// proof that this notice answers a connection the signed-in admin started
// from this browser: it must match its httpOnly cookie, verify, be unexpired,
// name this workspace, and the account must come back under the profile the
// flow was started with. Everything else bounces to Settings with an error
// and writes nothing (see src/lib/auth/connect-state.ts).
//
// Nothing secret is stored here (accountId is a public identifier); the
// credentials were already saved by the Settings form.

const RESULT = "zernio";
const wsidSchema = z.string().uuid();

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const settingsUrl = new URL("/settings", request.nextUrl.origin);
  /** Back to Settings → Integraciones, with the outcome in the URL (the page reads it). */
  const bounce = (status: string, headers?: HeadersInit) => {
    settingsUrl.searchParams.set(RESULT, status);
    return NextResponse.redirect(settingsUrl, headers ? { headers } : undefined);
  };

  // The provider itself reported a failed authorization: nothing to verify.
  const error = params.get("error");
  if (error) {
    console.warn("[integrations/zernio/callback] OAuth error:", error);
    return bounce("error");
  }

  const wsid = wsidSchema.safeParse(params.get("wsid"));
  if (!wsid.success) {
    return NextResponse.json({ error: "wsid inválido" }, { status: 400 });
  }

  const gate = await checkConnectCallback(request, {
    purpose: "zernio",
    workspaceId: wsid.data,
  });
  const headers = gate.clearCookie ? { "Set-Cookie": gate.clearCookie } : undefined;
  if (!gate.ok) {
    console.warn(`[integrations/zernio/callback] rejected: ${gate.reason}`);
    return bounce("expired", headers);
  }
  const state = gate.state;

  // The account has to be the kind that was asked for, and land in the
  // workspace's own Zernio profile — not another tenant's.
  const accountId = params.get("accountId");
  if (
    params.get("connected") !== state.platform ||
    !accountId ||
    params.get("profileId") !== state.profileId
  ) {
    console.warn("[integrations/zernio/callback] provider answer does not match the flow");
    return bounce("error", headers);
  }

  const supabase = createSbClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );

  const { data: row, error: readError } = await supabase
    .from("integrations")
    .select("id, config")
    .eq("workspace_id", wsid.data)
    .eq("provider", "zernio")
    .maybeSingle();

  if (readError) {
    console.error(
      "[integrations/zernio/callback] config read failed:",
      readError.message,
    );
    return bounce("error", headers);
  }
  if (!row) {
    // No Zernio row yet — the merchant must save the integration in Settings
    // first (that is where credentials live). Surface a clear state.
    return bounce("no_row", headers);
  }

  const config: Record<string, unknown> = {
    ...(typeof row.config === "object" && row.config !== null
      ? (row.config as Record<string, unknown>)
      : {}),
    zernio_account_id: accountId,
  };
  const username = params.get("username");
  if (username) config.zernio_username = username;
  if (state.profileId) config.zernio_profile_id = state.profileId;

  const { error: updateError } = await supabase
    .from("integrations")
    .update({ config })
    .eq("id", row.id);

  if (updateError) {
    console.error(
      "[integrations/zernio/callback] config update failed:",
      updateError.message,
    );
    return bounce("error", headers);
  }
  return bounce("connected", headers);
}
