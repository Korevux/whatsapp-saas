import { NextRequest, NextResponse } from "next/server";
import { createClient as createSbClient } from "@supabase/supabase-js";
import { z } from "zod";
import { checkConnectCallback } from "@/lib/auth/connect-state";

// Conecta connect-link callback (T-3.1.2). After the merchant authorizes
// their WhatsApp Business number, the browser lands here with the connected
// account's ids (+ our own `wsid` and `state`, which survive the redirect).
//
// It is a browser redirect, so it cannot be gated like an API route — but it
// still writes the workspace's integration config, and that is exactly what
// anyone who knew a workspace id used to be able to do. The `state` is the
// proof that this notice answers a connection the signed-in admin started
// from this browser: it must match its httpOnly cookie, verify, be unexpired
// and name this workspace. Everything else bounces to Settings with an error
// and writes nothing (see src/lib/auth/connect-state.ts).
//
// Conecta's redirect param names are read defensively (accountId/account_id,
// phone_number/phone): the exact shape comes from the provider on first live
// use, and both spellings are accepted so nothing breaks either way.

const RESULT = "conecta";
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
    console.warn("[integrations/conecta/callback] error:", error);
    return bounce("error");
  }

  const wsid = wsidSchema.safeParse(params.get("wsid"));
  if (!wsid.success) {
    return NextResponse.json({ error: "wsid inválido" }, { status: 400 });
  }

  const gate = await checkConnectCallback(request, {
    purpose: "conecta",
    workspaceId: wsid.data,
  });
  const headers = gate.clearCookie ? { "Set-Cookie": gate.clearCookie } : undefined;
  if (!gate.ok) {
    console.warn(`[integrations/conecta/callback] rejected: ${gate.reason}`);
    return bounce("expired", headers);
  }

  const accountId = params.get("accountId") ?? params.get("account_id");
  if (!accountId) {
    console.warn("[integrations/conecta/callback] provider answer has no account id");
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
    .eq("provider", "conecta")
    .maybeSingle();

  if (readError) {
    console.error(
      "[integrations/conecta/callback] config read failed:",
      readError.message,
    );
    return bounce("error", headers);
  }
  if (!row) {
    // No Conecta row yet — the merchant must save the integration in
    // Settings first (that is where credentials live). Surface a clear state.
    return bounce("no_row", headers);
  }

  const config: Record<string, unknown> = {
    ...(typeof row.config === "object" && row.config !== null
      ? (row.config as Record<string, unknown>)
      : {}),
    conecta_account_id: accountId,
  };
  const phoneNumber =
    params.get("phone_number") ?? params.get("phoneNumber");
  if (phoneNumber) config.phone_number = phoneNumber;

  const { error: updateError } = await supabase
    .from("integrations")
    .update({ config })
    .eq("id", row.id);

  if (updateError) {
    console.error(
      "[integrations/conecta/callback] config update failed:",
      updateError.message,
    );
    return bounce("error", headers);
  }
  return bounce("connected", headers);
}
