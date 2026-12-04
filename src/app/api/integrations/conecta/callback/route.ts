import { NextRequest, NextResponse } from "next/server";
import { createClient as createSbClient } from "@supabase/supabase-js";

// Conecta connect-link callback (T-3.1.2). After the merchant authorizes
// their WhatsApp Business number, the browser lands here with the connected
// account's ids (+ our own ?wsid, which survives the redirect). NOT
// auth-gated — it cannot be, it's a browser redirect — so it does exactly one
// thing: stamp the returned accountId into the workspace's Conecta
// integration config, then bounce back to Settings.
//
// Conecta's redirect param names are read defensively (accountId/account_id,
// phone_number/phone): the exact shape comes from the provider on first live
// use, and both spellings are accepted so nothing breaks either way.

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const wsid = params.get("wsid");
  const error = params.get("error");
  const settingsUrl = new URL("/settings", request.nextUrl.origin);

  if (error) {
    console.warn("[integrations/conecta/callback] error:", error);
    settingsUrl.searchParams.set("conecta", "error");
    return NextResponse.redirect(settingsUrl);
  }
  if (!wsid) {
    return NextResponse.json({ error: "Missing wsid" }, { status: 400 });
  }

  const accountId = params.get("accountId") ?? params.get("account_id");
  if (!accountId) {
    settingsUrl.searchParams.set("conecta", "error");
    return NextResponse.redirect(settingsUrl);
  }

  const supabase = createSbClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );

  const { data: row } = await supabase
    .from("integrations")
    .select("id, config")
    .eq("workspace_id", wsid)
    .eq("provider", "conecta")
    .maybeSingle();

  if (!row) {
    settingsUrl.searchParams.set("conecta", "no_row");
    return NextResponse.redirect(settingsUrl);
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

  settingsUrl.searchParams.set(
    "conecta",
    updateError ? "error" : "connected",
  );
  if (updateError) {
    console.error(
      "[integrations/conecta/callback] config update failed:",
      updateError.message,
    );
  }
  return NextResponse.redirect(settingsUrl);
}
