// Credenciales para las rutas de "conectar mi cuenta" (Zernio, Conecta), a
// partir de lo que manda el formulario de Configuración → Integraciones.
//
// El servidor nunca devuelve un secreto guardado: el campo lo muestra como
// «••••••». Por eso un «••••••» en la petición significa "usa la guardada" —
// la misma regla que ya aplican integrations/test y el PUT. Antes las rutas
// de conectar mandaban la máscara tal cual al proveedor y fallaban con
// "¿API Key válida?" aunque la llave fuera buena (hallazgo U5).

import { createClient as svcClient } from "@supabase/supabase-js";
import { decryptCredentials } from "@/shared/lib/integration-secrets";

export const MASKED_SECRET = "••••••";

export function isMaskedSecret(value: unknown): boolean {
  return value === MASKED_SECRET;
}

type ConnectProvider = "zernio" | "conecta";

/**
 * Para cada credencial: el valor escrito ahora, o la guardada si el campo
// vino con la máscara (o vacío). `""` cuando no hay ninguna de las dos —el
 * llamador es quien pide el dato al usuario.
 *
 * La fila guardada se lee (y descifra) una sola vez, y solo si hace falta.
 */
export async function resolveConnectSecrets(params: {
  /** clave de credencial → lo que trae el formulario. */
  typed: Record<string, string>;
  workspaceId: string;
  provider: ConnectProvider;
}): Promise<Record<string, string>> {
  const entries = Object.entries(params.typed);
  const resolved: Record<string, string> = {};
  let stored: Record<string, unknown> | null | undefined;

  for (const [key, typed] of entries) {
    const value = typed.trim();
    if (value && !isMaskedSecret(value)) {
      resolved[key] = value;
      continue;
    }
    if (stored === undefined) {
      stored = await loadStoredSecrets(params.workspaceId, params.provider);
    }
    const saved = stored?.[key];
    resolved[key] = typeof saved === "string" ? saved : "";
  }
  return resolved;
}

async function loadStoredSecrets(
  workspaceId: string,
  provider: ConnectProvider,
): Promise<Record<string, unknown> | null> {
  const svc = svcClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
  const { data } = await svc
    .from("integrations")
    .select("credentials")
    .eq("workspace_id", workspaceId)
    .eq("provider", provider)
    .maybeSingle();
  const credentials = data?.credentials as Record<string, unknown> | null | undefined;
  if (!credentials) return null;
  try {
    return await decryptCredentials(credentials, workspaceId, provider);
  } catch {
    // ENCRYPTION_KEY cambiada o fila movida de tenant: no hay nada usable.
    console.error(
      `[connect-credentials] could not decrypt the stored ${provider} credentials`,
    );
    return null;
  }
}
