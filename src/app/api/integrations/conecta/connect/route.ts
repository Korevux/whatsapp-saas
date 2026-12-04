import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createConnectLink } from "@/features/inbox/services/conecta-client";

// Generates Conecta's number-connection link for a workspace (T-3.1.2).
// Auth-gated: the org key + client id are typed in Settings and never leave
// the server. The merchant opens the returned url, authorizes their WhatsApp
// Business number, and Conecta fires `account.updated`; the browser lands on
// /api/integrations/conecta/callback?wsid=… which stamps the account id.

const bodySchema = z.object({
  orgKey: z.string().min(1, "Organization Key requerida"),
  clientId: z.string().min(1, "Client ID requerido"),
  workspaceId: z.string().uuid("workspaceId inválido"),
});

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: parsed.error.issues[0].message },
      { status: 400 },
    );
  }

  try {
    const link = await createConnectLink({
      auth: { orgKey: parsed.data.orgKey, clientId: parsed.data.clientId },
      redirectUrl: `${req.nextUrl.origin}/api/integrations/conecta/callback?wsid=${parsed.data.workspaceId}`,
    });
    return NextResponse.json({ ok: true, url: link.url, linkId: link.linkId });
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
