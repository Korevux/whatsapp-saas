// Configuración del NEGOCIO (no del proveedor): tiempo de silencio, historial,
// traspaso a humano y Jev. Antes vivía dentro de integrations.config del canal
// activo; con dos canales a la vez (Fase 4) tiene su propia fila en
// workspace_settings.
//
// Compatibilidad durante una versión: si el negocio todavía no tiene fila, se
// leen las 10 claves del canal activo. La copia única de la migración
// 20261205000002 deja la fila creada para los negocios existentes.

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  WORKSPACE_WHATSAPP_SETTINGS,
  loadWhatsAppSettings,
} from "./whatsapp-provider";

export type WorkspaceSettings = Record<string, unknown>;

function isWorkspaceKey(key: string): boolean {
  return (WORKSPACE_WHATSAPP_SETTINGS as readonly string[]).includes(key);
}

/** Las 10 claves del negocio que vengan en un config (el resto es del proveedor). */
export function pickWorkspaceSettings(
  config: Record<string, unknown> | null | undefined,
): WorkspaceSettings {
  const picked: WorkspaceSettings = {};
  for (const [key, value] of Object.entries(config ?? {})) {
    if (isWorkspaceKey(key)) picked[key] = value;
  }
  return picked;
}

/** El config sin las claves del negocio: solo lo propio del proveedor. */
export function omitWorkspaceSettings(
  config: Record<string, unknown> | null | undefined,
): WorkspaceSettings {
  const rest: WorkspaceSettings = {};
  for (const [key, value] of Object.entries(config ?? {})) {
    if (!isWorkspaceKey(key)) rest[key] = value;
  }
  return rest;
}

/**
 * Lo que el negocio tiene guardado: primero workspace_settings; si todavía no
 * hay fila (o la tabla no existe porque el código llegó antes que la
 * migración), las 10 claves del canal activo.
 */
export async function loadWorkspaceSettings(
  supabase: SupabaseClient,
  workspaceId: string,
): Promise<WorkspaceSettings> {
  const { data, error } = await supabase
    .from("workspace_settings")
    .select("settings")
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  if (error) {
    console.error(
      "[workspace-settings] read failed, falling back to the channel row:",
      error.message,
    );
  } else if (data) {
    const settings = (data as { settings?: unknown }).settings;
    return (settings ?? {}) as WorkspaceSettings;
  }

  try {
    const channel = await loadWhatsAppSettings(supabase, workspaceId);
    return channel ? pickWorkspaceSettings(channel.config) : {};
  } catch (err) {
    console.error(
      "[workspace-settings] channel fallback failed:",
      err instanceof Error ? err.message : "unknown",
    );
    return {};
  }
}

/**
 * Guarda un cambio de configuración del negocio, mezclado con lo que ya había
 * (nunca borra las otras claves). Lanza si la escritura falla: el llamador
 * decide qué decirle a la persona.
 */
export async function saveWorkspaceSettings(
  supabase: SupabaseClient,
  workspaceId: string,
  patch: WorkspaceSettings,
): Promise<void> {
  if (Object.keys(patch).length === 0) return;

  const current = await loadWorkspaceSettings(supabase, workspaceId);
  const merged: WorkspaceSettings = { ...current, ...patch };

  const { error } = await supabase
    .from("workspace_settings")
    .upsert(
      { workspace_id: workspaceId, settings: merged },
      { onConflict: "workspace_id" },
    );

  if (error) {
    throw new Error(`[workspace-settings] save failed: ${error.message}`);
  }
}
