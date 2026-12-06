import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  loadWhatsAppIntegration,
  loadWhatsAppSettings,
  WHATSAPP_CHANNEL_PROVIDERS,
} from "./whatsapp-provider.ts";

// Fase 4: "el WhatsApp activo" nunca puede ser una fila de Zernio. Si los dos
// canales están encendidos, estas consultas deben seguir devolviendo UNA fila
// (si no, maybeSingle() falla y el inbox entero deja de responder).

type Answer = { data: Record<string, unknown> | null; error: { code?: string; message?: string } | null };

let answers: Answer[] = [];
let providerFilters: string[][] = [];

const fake = {
  from: () => ({
    select: () => {
      const q: Record<string, unknown> = {
        eq: () => q,
        in: (_col: string, providers: string[]) => {
          providerFilters.push(providers);
          return q;
        },
        maybeSingle: async () => answers.shift() ?? { data: null, error: null },
      };
      return q;
    },
  }),
} as unknown as SupabaseClient;

test("la consulta del WhatsApp activo excluye a Zernio", async () => {
  answers = [
    { data: { id: "int_1", provider: "kapso", enabled: true, config: {}, credentials: {} }, error: null },
  ];
  providerFilters = [];
  const row = await loadWhatsAppIntegration(fake, "ws_1");
  assert.equal(row?.provider, "kapso");
  assert.deepEqual(providerFilters[0], ["ycloud", "kapso", "conecta"]);
  assert.ok(!providerFilters[0].includes("zernio"), "Zernio tiene su propio puesto");
  assert.deepEqual([...WHATSAPP_CHANNEL_PROVIDERS], ["ycloud", "kapso", "conecta"]);
});

test("con solo Zernio activo, el puesto WhatsApp queda vacío", async () => {
  answers = [{ data: null, error: null }];
  const row = await loadWhatsAppIntegration(fake, "ws_1");
  assert.equal(row, null);
});

test("las lecturas de configuración usan la misma consulta del puesto WhatsApp", async () => {
  answers = [
    { data: { id: "int_1", provider: "conecta", enabled: true, config: { buffer_silence_seconds: 9 } }, error: null },
  ];
  providerFilters = [];
  const row = await loadWhatsAppSettings(fake, "ws_1");
  assert.equal(row?.provider, "conecta");
  assert.deepEqual(providerFilters[0], ["ycloud", "kapso", "conecta"]);
});

test("si la base todavía no conoce un proveedor nuevo, se reintenta solo con YCloud", async () => {
  answers = [
    { data: null, error: { code: "22P02", message: "invalid input value for enum integration_provider" } },
    { data: { id: "int_1", provider: "ycloud", enabled: true, config: {}, credentials: {} }, error: null },
  ];
  providerFilters = [];
  const original = console.error;
  console.error = () => {};
  try {
    const row = await loadWhatsAppIntegration(fake, "ws_1");
    assert.equal(row?.provider, "ycloud");
    assert.deepEqual(providerFilters[1], ["ycloud"]);
  } finally {
    console.error = original;
  }
});
