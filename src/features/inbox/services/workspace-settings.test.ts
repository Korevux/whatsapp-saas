import assert from "node:assert/strict";
import { test, mock } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";

// La configuración del negocio sale de workspace_settings; solo si esa fila no
// existe se cae al canal activo (compatibilidad durante la Fase 4). Aquí se
// prueba la lectura con respaldo y la escritura que mezcla sin borrar.

const SETTING_KEYS = [
  "buffer_silence_seconds",
  "message_history_window",
  "handoff_ack_enabled",
  "handoff_ack_message",
  "cost_cut_handoff",
  "handoff_team_email",
  "jev_enabled",
  "jev_stage",
  "jev_reply",
  "jev_opt_out",
];

let channelConfig: Record<string, unknown> | null = null;
const channelCalls: string[] = [];

mock.module("@/features/inbox/services/whatsapp-provider.ts", {
  exports: {
    WORKSPACE_WHATSAPP_SETTINGS: SETTING_KEYS,
    loadWhatsAppSettings: async (_svc: unknown, workspaceId: string) => {
      channelCalls.push(workspaceId);
      return channelConfig ? { id: "int_1", provider: "kapso", enabled: true, config: channelConfig } : null;
    },
  },
});

type SettingsRow = { settings: Record<string, unknown> };

let settingsRow: SettingsRow | null = null;
let readError: { message: string; code?: string } | null = null;
let writeError: { message: string } | null = null;
let writes: Array<{ table: string; row: Record<string, unknown> }> = [];

const fake = {
  from: (table: string) => ({
    select: () => {
      const q: Record<string, unknown> = {
        eq: () => q,
        maybeSingle: async () => ({ data: readError ? null : settingsRow, error: readError }),
      };
      return q;
    },
    upsert: async (row: Record<string, unknown>) => {
      writes.push({ table, row });
      if (writeError) return { data: null, error: writeError };
      return { data: null, error: null };
    },
  }),
} as unknown as SupabaseClient;

const {
  loadWorkspaceSettings,
  saveWorkspaceSettings,
  pickWorkspaceSettings,
  omitWorkspaceSettings,
} = await import("./workspace-settings.ts");

function reset() {
  settingsRow = null;
  readError = null;
  writeError = null;
  writes = [];
  channelConfig = null;
  channelCalls.length = 0;
}

test("lee workspace_settings cuando la fila existe y no toca el canal", async () => {
  reset();
  settingsRow = { settings: { buffer_silence_seconds: 12, jev_enabled: true } };
  const settings = await loadWorkspaceSettings(fake, "ws_1");
  assert.deepEqual(settings, { buffer_silence_seconds: 12, jev_enabled: true });
  assert.equal(channelCalls.length, 0, "no necesita el respaldo");
});

test("sin fila, cae al canal activo y copia SOLO las 10 claves del negocio", async () => {
  reset();
  channelConfig = {
    phone_number_id: "pn_1",
    waba_id: "waba_1",
    buffer_silence_seconds: 15,
    message_history_window: 20,
  };
  const settings = await loadWorkspaceSettings(fake, "ws_1");
  assert.deepEqual(settings, { buffer_silence_seconds: 15, message_history_window: 20 });
  assert.deepEqual(channelCalls, ["ws_1"]);
});

test("sin fila y sin canal activo devuelve vacío (un negocio nuevo puede guardar)", async () => {
  reset();
  const settings = await loadWorkspaceSettings(fake, "ws_1");
  assert.deepEqual(settings, {});
});

test("un error leyendo workspace_settings no rompe: usa el respaldo del canal", async () => {
  reset();
  readError = { message: "relation does not exist", code: "42P01" };
  channelConfig = { buffer_silence_seconds: 9, phone_number: "+15550001111" };
  const original = console.error;
  console.error = () => {};
  try {
    const settings = await loadWorkspaceSettings(fake, "ws_1");
    assert.deepEqual(settings, { buffer_silence_seconds: 9 });
  } finally {
    console.error = original;
  }
});

test("guardar mezcla con lo que ya había: no borra las otras claves", async () => {
  reset();
  settingsRow = { settings: { buffer_silence_seconds: 30, jev_enabled: true } };
  await saveWorkspaceSettings(fake, "ws_1", { buffer_silence_seconds: 45 });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].table, "workspace_settings");
  assert.deepEqual(writes[0].row, {
    workspace_id: "ws_1",
    settings: { buffer_silence_seconds: 45, jev_enabled: true },
  });
});

test("el primer guardado de un negocio viejo copia las claves del canal y encima pone el cambio", async () => {
  reset();
  channelConfig = { buffer_silence_seconds: 15, jev_stage: "nuevo", phone_number: "+1555" };
  await saveWorkspaceSettings(fake, "ws_1", { jev_stage: "seguimiento" });
  assert.deepEqual((writes[0].row as { settings: unknown }).settings, {
    buffer_silence_seconds: 15,
    jev_stage: "seguimiento",
  });
});

test("un cambio vacío no escribe nada", async () => {
  reset();
  await saveWorkspaceSettings(fake, "ws_1", {});
  assert.equal(writes.length, 0);
});

test("si la escritura falla, lanza para que la ruta lo diga", async () => {
  reset();
  settingsRow = { settings: {} };
  writeError = { message: "boom" };
  await assert.rejects(
    () => saveWorkspaceSettings(fake, "ws_1", { jev_enabled: false }),
    /\[workspace-settings\] save failed: boom/,
  );
});

test("pick/omit reparten el config del canal sin mezclarlos", () => {
  const config = {
    phone_number_id: "pn_1",
    buffer_silence_seconds: 15,
    jev_enabled: true,
  };
  assert.deepEqual(pickWorkspaceSettings(config), {
    buffer_silence_seconds: 15,
    jev_enabled: true,
  });
  assert.deepEqual(omitWorkspaceSettings(config), { phone_number_id: "pn_1" });
  assert.deepEqual(pickWorkspaceSettings(undefined), {});
  assert.deepEqual(omitWorkspaceSettings(null), {});
});
