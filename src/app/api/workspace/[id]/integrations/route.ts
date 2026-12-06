import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { createClient as svcClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  requireWorkspaceMember,
  readJsonBody,
} from "@/lib/auth/workspace-access";
import {
  encryptCredentials,
  decryptCredentials,
} from "@/shared/lib/integration-secrets";
import {
  isWhatsAppProvider,
  missingWhatsAppFields,
  WHATSAPP_PROVIDER_LABELS,
} from "@/features/inbox/services/whatsapp-provider";
import {
  loadWorkspaceSettings,
  pickWorkspaceSettings,
  saveWorkspaceSettings,
} from "@/features/inbox/services/workspace-settings";
import { saveHLLocationTimeZone } from "@/features/inbox/services/highlevel-client";
import { registerWebhook } from "@/features/inbox/services/conecta-client";
import {
  accountBelongsToProfile,
  ensureProfile,
  registerInboxWebhook,
  zernioProfileName,
  ZernioError,
} from "@/features/inbox/services/zernio-client";

import {
  isCatalogModel,
  MODEL_NOT_IN_CATALOG,
} from "@/features/agents/lib/model-catalog";
import { normalizeConfiguredPhone } from "@/features/inbox/services/ycloud-client";
import { phoneString } from "@/features/inbox/services/phone";
import { workspaceCountryCode } from "@/features/inbox/services/country-code";
import { hubSpotTokenFingerprint } from "@/features/inbox/services/hubspot-client";
import { joinSpanish, singularOrPlural } from "@/shared/lib/spanish-list";

const IntegrationSchema = z.object({
  provider: z.enum(["ycloud", "kapso", "conecta", "zernio", "openrouter", "highlevel", "caldotcom", "hubspot"]),
  enabled: z.boolean().optional(),
  credentials: z.record(z.string(), z.string()).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Un solo CRM activo por workspace. Lo IMPONE el índice uq_integrations_one_active_crm
 * (20260922000002), para todos los escritores; acá solo se traduce su 23505 a un 409 legible.
 * Cal.com es agenda, no CRM.
 */
const CRM_LABELS = { highlevel: "HighLevel", hubspot: "HubSpot" } as const;

/** Claves de config que escribe SOLO el servidor (PUT e integrations/hubspot/test). */
const SERVER_CONFIG_KEYS = ["properties_ready", "token_fingerprint", "portal_id"] as const;

// Activating Zernio talks to the provider on the merchant's behalf; these
// say what went wrong in Spanish, without Zernio's own text.
const ZERNIO_FOREIGN_ACCOUNT =
  "El Account ID no pertenece al perfil de Zernio de este negocio. Pulsa «Probar conexión» y elige una de las cuentas que aparecen.";
const ZERNIO_SETUP_ERROR =
  "Zernio no aceptó la configuración del perfil o del webhook. Revisa la API Key y que la cuenta de Instagram o Facebook esté conectada, e intenta de nuevo.";
const ZERNIO_SECRET_HIDDEN =
  "Ya existe un webhook con esta dirección en Zernio y esta API Key no puede ver su secreto. Usa la API Key del dueño del equipo de Zernio, o borra ese webhook desde el panel de Zernio e intenta de nuevo.";
const MISSING_APP_URL =
  "Esta instalación no tiene configurada su dirección pública (NEXT_PUBLIC_APP_URL): no se puede registrar el webhook en Zernio.";

/** Zernio's dashboard label for this workspace's webhook (50 characters at most). */
function zernioWebhookName(appUrl: string, workspaceId: string): string {
  let host = "inbox";
  try {
    host = new URL(appUrl).host;
  } catch {
    // A malformed URL fails later, at the registration call.
  }
  return `${host} · ${workspaceId.slice(0, 8)}`.slice(0, 50);
}

type IntegrationRow = {
  id: string;
  provider: string;
  enabled: boolean;
  config: Record<string, unknown> | null;
  credentials: Record<string, unknown> | null;
  oauth_tokens: Record<string, unknown> | null;
};

function maskRecord(
  obj: Record<string, unknown> | null,
): Record<string, string> {
  if (!obj) return {};
  return Object.fromEntries(
    Object.entries(obj).map(([k, v]) => [k, v ? "••••••" : ""]),
  );
}

/** First value that is a non-empty string (typed now beats stored). */
function firstString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v !== "") return v;
  }
  return null;
}

/** The YCloud key this save will leave: the one typed now, else the stored one. */
async function ycloudApiKey(
  newCreds: Record<string, string>,
  stored: Record<string, unknown> | null,
  workspaceId: string,
): Promise<string | null> {
  if (newCreds.ycloud_api_key) return newCreds.ycloud_api_key;
  if (!stored) return null;
  try {
    const plain = (await decryptCredentials(stored, workspaceId, "ycloud")) as {
      ycloud_api_key?: unknown;
    };
    return typeof plain.ycloud_api_key === "string" ? plain.ycloud_api_key : null;
  } catch {
    return null;
  }
}

// GET: return integrations with masked credentials
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: workspaceId } = await params;

  // This route reads through the service-role client, which bypasses RLS, so it
  // has to reproduce the table's own policy: integrations_select_admins limits
  // SELECT to admin/manager. Without this, any member (viewer/agent included)
  // could read the HighLevel webhook token exposed below.
  const auth = await requireWorkspaceMember(workspaceId, {
    minRole: "manager",
  });
  if (!auth.ok) return auth.response;

  const svc = svcClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );

  const { data } = await svc
    .from("integrations")
    .select("id, provider, enabled, config, credentials, oauth_tokens")
    .eq("workspace_id", workspaceId);

  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "";

  const masked = await Promise.all(
    ((data ?? []) as IntegrationRow[]).map(async (row) => {
      const base = {
        id: row.id,
        provider: row.provider,
        enabled: row.enabled,
        config: row.config ?? {},
        credentials: maskRecord(row.credentials),
        oauth_tokens: maskRecord(row.oauth_tokens),
      };

      // The HighLevel inbound-sync webhook token has to travel to the client:
      // the operator copies the resulting URL into HighLevel, so there is no way
      // to render it masked. It is scoped to inbound contact-sync only, and this
      // route is manager+ (see the auth gate above).
      if (row.provider === "highlevel") {
        const creds = await decryptCredentials(
          row.credentials,
          workspaceId,
          row.provider,
        );
        const secret =
          typeof creds.highlevel_webhook_secret === "string"
            ? creds.highlevel_webhook_secret
            : "";
        return {
          ...base,
          highlevel_webhook_secret: secret,
          highlevel_webhook_url: secret
            ? `${appUrl}/api/webhooks/highlevel?wsid=${workspaceId}&token=${secret}`
            : "",
        };
      }

      return base;
    }),
  );

  return NextResponse.json({ integrations: masked });
}

// PUT: upsert integration — only write fields that are NOT masked placeholder
export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: workspaceId } = await params;

  // Admins only, the same rule as the integrations_write_admins policy: the
  // write below uses the service role, so this check is the policy.
  const auth = await requireWorkspaceMember(workspaceId, {
    minRole: "admin",
  });
  if (!auth.ok) return auth.response;

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) return parsedBody.response;
  const parsed = IntegrationSchema.safeParse(parsedBody.body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }

  const svc = svcClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );

  // Load existing to merge (don't overwrite masked values). `updated_at` es el testigo del CAS de
  // más abajo. Un error de lectura NO es "no existe": iría por el INSERT de una fila nueva.
  const { data: existing, error: readError } = await svc
    .from("integrations")
    .select("credentials, config, oauth_tokens, updated_at")
    .eq("workspace_id", workspaceId)
    .eq("provider", parsed.data.provider)
    .maybeSingle();
  if (readError) {
    console.error("[PUT /api/workspace/[id]/integrations] read error:", readError.message);
    return NextResponse.json(
      { error: "No se pudo guardar la integración. Intenta de nuevo." },
      { status: 500 },
    );
  }

  // OpenRouter models: only catalog models, like the agents. The value already
  // stored is accepted unchanged, so an older workspace can still save its
  // other settings.
  if (parsed.data.provider === "openrouter") {
    const storedConfig = (existing?.config as Record<string, unknown> | null) ?? {};
    // `model` is the key older configs used; getWorkspaceModel still reads it.
    for (const key of ["default_model", "fallback_model", "model"] as const) {
      const value = parsed.data.config?.[key];
      if (value === undefined || value === null || value === "") continue;
      if (typeof value !== "string" || (!isCatalogModel(value) && value !== storedConfig[key])) {
        return NextResponse.json({ error: MODEL_NOT_IN_CATALOG }, { status: 400 });
      }
    }
  }

  // Filter out masked placeholder values from credentials update
  const newCreds = Object.fromEntries(
    Object.entries(parsed.data.credentials ?? {}).filter(
      ([, v]) => v !== "••••••" && v !== "",
    ),
  );
  const mergedCreds: Record<string, unknown> = {
    ...((existing?.credentials as object) ?? {}),
    ...newCreds,
  };

  // For HighLevel, auto-generate a stable inbound-webhook token on first save.
  // Never overwrite an existing secret (so the configured URL stays valid).
  if (
    parsed.data.provider === "highlevel" &&
    typeof mergedCreds.highlevel_webhook_secret !== "string"
  ) {
    mergedCreds.highlevel_webhook_secret = randomBytes(24).toString("hex");
  }
  const provider = parsed.data.provider;
  const enabled = parsed.data.enabled ?? true;

  // YCloud's number: saved in E.164 when that is certain, confirmed against
  // the account's own lines when the key allows it (a warning, never a block).
  let config = parsed.data.config;
  let phoneWarning: string | undefined;
  const typedPhone = phoneString(config?.phone_number);
  if (provider === "ycloud" && config && typedPhone) {
    const normalized = await normalizeConfiguredPhone(
      typedPhone,
      await ycloudApiKey(newCreds, existing?.credentials ?? null, workspaceId),
      await workspaceCountryCode(svc, workspaceId),
    );
    config = { ...config, phone_number: normalized.value };
    phoneWarning = normalized.warning;
  }

  // Conecta (T-3.2.3): on first activation, register this app as the org's
  // webhook. Conecta answers with the signing secret the inbound route
  // verifies signatures with, so it is stored (then encrypted) with the rest.
  // Never overwrites an existing secret — same rule as HighLevel's token, so
  // the URL already configured at Conecta stays valid. A Conecta rejection
  // blocks the save: without the secret EVERY inbound event would fail
  // signature verification and the workspace would go silent.
  if (
    provider === "conecta" &&
    enabled &&
    typeof mergedCreds.webhook_signing_secret !== "string"
  ) {
    const storedPlain = existing?.credentials
      ? ((await decryptCredentials(
          existing.credentials,
          workspaceId,
          "conecta",
        ).catch(() => ({}))) as Record<string, unknown>)
      : {};
    const orgKey = firstString(
      newCreds.conecta_org_key,
      storedPlain.conecta_org_key,
    );
    const clientId = firstString(
      newCreds.conecta_client_id,
      storedPlain.conecta_client_id,
    );
    const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "";
    if (orgKey && clientId && appUrl) {
      try {
        const { secret } = await registerWebhook({
          auth: { orgKey, clientId },
          webhookUrl: `${appUrl}/api/webhooks/conecta?wsid=${workspaceId}`,
        });
        if (secret) mergedCreds.webhook_signing_secret = secret;
      } catch (err) {
        console.error(
          "[PUT /api/workspace/[id]/integrations] conecta webhook registration:",
          err instanceof Error ? err.message : "unknown",
        );
        return NextResponse.json(
          {
            error:
              "Conecta no aceptó el registro del webhook. Revisa la Organization Key y el Client ID, e intenta de nuevo.",
          },
          { status: 502 },
        );
      }
    }
  }

  // Zernio: activating it gets three things from the provider here, so the
  // merchant never copies anything by hand. A refusal blocks the save.
  //   1. The workspace's profile (found by externalId = workspace id): it
  //      is what its accounts and webhook events belong to.
  //   2. The Account ID has to be one of THAT profile's accounts. With one
  //      API key shared by several customers, a typed id could point at
  //      another customer's Instagram.
  //   3. First activation without a stored secret: register the inbox
  //      webhook (one endpoint per profile, routed by externalId). The
  //      secret it is signed with is what the webhook route verifies.
  if (provider === "zernio" && enabled) {
    const storedPlain = existing?.credentials
      ? ((await decryptCredentials(
          existing.credentials,
          workspaceId,
          "zernio",
        ).catch(() => ({}))) as Record<string, unknown>)
      : {};
    const zernioApiKey = firstString(
      newCreds.zernio_api_key,
      storedPlain.zernio_api_key,
    );
    const accountId = firstString(
      config?.zernio_account_id,
      (existing?.config as Record<string, unknown> | null)?.zernio_account_id,
    );
    // No key at all: the missing-fields check below names it.
    if (zernioApiKey) {
      try {
        const profile = await ensureProfile({
          apiKey: zernioApiKey,
          workspaceId,
          name: zernioProfileName(workspaceId),
        });
        config = { ...(config ?? {}), zernio_profile_id: profile.id };
        if (
          accountId &&
          !(await accountBelongsToProfile({
            apiKey: zernioApiKey,
            profileId: profile.id,
            accountId,
          }))
        ) {
          return NextResponse.json({ error: ZERNIO_FOREIGN_ACCOUNT }, { status: 422 });
        }
        if (typeof mergedCreds.webhook_signing_secret !== "string") {
          const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "";
          if (!appUrl) {
            console.error(
              "[PUT /api/workspace/[id]/integrations] NEXT_PUBLIC_APP_URL is not set: cannot register the Zernio webhook",
            );
            return NextResponse.json({ error: MISSING_APP_URL }, { status: 500 });
          }
          const { secret } = await registerInboxWebhook({
            apiKey: zernioApiKey,
            // No ?wsid: the event names its profile, and the profile's
            // externalId is the workspace.
            url: `${appUrl}/api/webhooks/zernio`,
            profileId: profile.id,
            name: zernioWebhookName(appUrl, workspaceId),
            secret: randomBytes(24).toString("hex"),
          });
          mergedCreds.webhook_signing_secret = secret;
        }
      } catch (err) {
        console.error(
          "[PUT /api/workspace/[id]/integrations] zernio setup:",
          err instanceof Error ? err.message : "unknown",
        );
        const hidden =
          err instanceof ZernioError && err.code === "webhook_secret_hidden";
        return NextResponse.json(
          { error: hidden ? ZERNIO_SECRET_HIDDEN : ZERNIO_SETUP_ERROR },
          { status: 502 },
        );
      }
    }
  }

  // A WhatsApp provider only becomes the active one when it can actually talk:
  // activating it disables the other, and without a key, secret or sender id
  // replies would be dropped silently. Checked against what is stored plus what
  // this request brings (masked values keep the stored ones).
  if (isWhatsAppProvider(provider) && enabled) {
    let missing = missingWhatsAppFields(provider, mergedCreds, {
      ...((existing?.config as Record<string, unknown> | null) ?? {}),
      ...(config ?? {}),
    });
    // Conecta and Zernio get their signing secret in the blocks above, and
    // those need the key. Without a key the secret was never requested:
    // naming it too would send the merchant looking for something that
    // comes by itself once the key is in.
    if (
      missing.includes("la API Key") &&
      (provider === "conecta" || provider === "zernio")
    ) {
      missing = missing.filter((field) => field !== "el Webhook Signing Secret");
    }
    if (missing.length > 0) {
      return NextResponse.json(
        {
          error: `Para activar ${WHATSAPP_PROVIDER_LABELS[provider]} ${singularOrPlural(missing.length, "falta", "faltan")} ${joinSpanish(missing)}.`,
          missing,
        },
        { status: 422 },
      );
    }
  }

  // Encrypt the whole merged set before writing anything: incoming plaintext
  // gets wrapped, values already stored encrypted are left untouched, and a
  // legacy plaintext row is migrated in place the first time it is saved.
  let encryptedCreds: Record<string, unknown>;
  try {
    encryptedCreds = await encryptCredentials(mergedCreds, workspaceId, provider);
  } catch (err) {
    console.error(
      "[PUT /api/workspace/[id]/integrations] encrypt error:",
      err instanceof Error ? err.message : "unknown",
    );
    return NextResponse.json(
      { error: "No se pudo guardar la integración. Intenta de nuevo." },
      { status: 500 },
    );
  }

  // Canales: cada uno ocupa su puesto. WhatsApp (YCloud ↔ Kapso ↔ Conecta) es
  // un puesto y Zernio (Instagram/Facebook) otro; activar uno NO apaga el otro
  // canal, solo al proveedor reemplazado dentro del mismo puesto.
  // save_channel_integration() hace el cambio en una transacción y devuelve el
  // proveedor reemplazado de su puesto (o null).
  // La configuración del negocio (silencio, historial, traspaso, Jev) ya no
  // vive en el canal: se separa y se guarda en workspace_settings.
  if (isWhatsAppProvider(provider)) {
    const workspaceSettings = pickWorkspaceSettings(config);
    // Compatibilidad hasta el Bloque 3: los lectores viejos sacan la
    // configuración del negocio del config del canal activo, así que de momento
    // se sigue guardando también ahí (además de en workspace_settings). La
    // migración final limpia esa copia cuando todo lea la tabla nueva.
    //
    // Al cambiar de proveedor (Kapso -> Conecta) la fila del canal nuevo no
    // tiene esas claves, así que se copian del negocio: workspace_settings, o
    // el canal activo anterior como respaldo. Sin esto, el canal recién
    // activado se quedaba sin silencio, historial, traspaso ni Jev para los
    // lectores viejos.
    const storedSettings = await loadWorkspaceSettings(svc, workspaceId);
    const carriedSettings = { ...storedSettings, ...workspaceSettings };
    // El RPC nuevo escribe el config tal cual: se conserva lo guardado de este
    // proveedor y encima va lo que mandó la pantalla.
    const { data: switchedFrom, error } = await svc.rpc("save_channel_integration", {
      p_workspace_id: workspaceId,
      p_provider: provider,
      p_enabled: enabled,
      p_credentials: encryptedCreds,
      p_config: {
        ...((existing?.config as Record<string, unknown> | null) ?? {}),
        ...carriedSettings,
        ...(config ?? {}),
      },
    });
    if (error) {
      console.error("[PUT /api/workspace/[id]/integrations] save error:", error.message);
      return NextResponse.json(
        { error: "No se pudo guardar la integración. Intenta de nuevo." },
        { status: 500 },
      );
    }
    try {
      await saveWorkspaceSettings(svc, workspaceId, workspaceSettings);
    } catch (err) {
      console.error(
        "[PUT /api/workspace/[id]/integrations] workspace settings save:",
        err instanceof Error ? err.message : "unknown",
      );
      return NextResponse.json(
        {
          error:
            "El canal se guardó, pero no la configuración del negocio. Vuelve a guardar.",
        },
        { status: 500 },
      );
    }
    return NextResponse.json({
      ok: true,
      ...(typeof switchedFrom === "string" && switchedFrom ? { switchedFrom } : {}),
      ...(provider === "ycloud" && typedPhone
        ? { phoneNumber: config?.phone_number, ...(phoneWarning ? { warning: phoneWarning } : {}) }
        : {}),
    });
  }

  const clientConfig: Record<string, unknown> = { ...(config ?? {}) };
  for (const key of SERVER_CONFIG_KEYS) delete clientConfig[key];
  const existingConfig = (existing?.config as Record<string, unknown> | null) ?? {};
  const mergedConfig: Record<string, unknown> = { ...existingConfig, ...clientConfig };
  // HighLevel: the stored zone belongs to the location it was read from.
  // Another location drops it until saveHLLocationTimeZone reads the new one.
  if (provider === "highlevel" && mergedConfig.location_id !== existingConfig.location_id) {
    delete mergedConfig.timezone;
    delete mergedConfig.timezone_source;
  }
  // Cal.com has no zone of its own: its tools use the workspace's scheduling
  // zone (scheduling-timezone.ts). A zone an earlier version saved goes away.
  if (provider === "caldotcom") {
    for (const key of Object.keys(mergedConfig)) delete mergedConfig[key];
  }

  // Un token DISTINTO puede ser otra cuenta de HubSpot: hay que volver a probar la conexión, que
  // es la que valida propiedades y portal. El mismo token reenviado no invalida nada. La huella se
  // calcula sobre el token EN CLARO que llega en el body (antes de cifrar): el cifrado usa IV
  // aleatorio, así que un hash del texto cifrado cambiaría en cada guardado del mismo token.
  if (provider === "hubspot" && typeof newCreds.hubspot_token === "string") {
    const fingerprint = hubSpotTokenFingerprint(newCreds.hubspot_token);
    if (fingerprint !== existingConfig.token_fingerprint) {
      mergedConfig.token_fingerprint = fingerprint;
      mergedConfig.properties_ready = false;
    }
  }

  // La fila se escribe con CAS sobre el `updated_at` leído, nunca con un upsert de la foto. Si
  // otro PUT o mark_hubspot_ready la cambió en el medio (el trigger trg_integrations_updated_at
  // mueve updated_at en todo UPDATE), no se afecta ninguna fila y se responde 409: sin esto, un
  // PUT atrasado restauraba token, huella, properties_ready y portal de la cuenta anterior sobre
  // enlaces ya hechos con la nueva. Sin fila leída va un INSERT; si otro primer guardado ganó la
  // carrera, su 23505 de (workspace_id, provider) es el mismo 409.
  const row = {
    enabled,
    credentials: encryptedCreds,
    config: mergedConfig,
  };
  const { data: written, error } = existing
    ? await svc
        .from("integrations")
        .update(row)
        .eq("workspace_id", workspaceId)
        .eq("provider", provider)
        .eq("updated_at", existing.updated_at)
        .select("id")
    : await svc
        .from("integrations")
        .insert({ workspace_id: workspaceId, provider, ...row })
        .select("id");

  const concurrent = NextResponse.json(
    { error: "La configuración cambió mientras guardabas. Recarga e inténtalo de nuevo." },
    { status: 409 },
  );
  if (error) {
    const otherCrmActive =
      error.code === "23505" && (error.message ?? "").includes("uq_integrations_one_active_crm");
    if (error.code === "23505" && !otherCrmActive) return concurrent;
    if (otherCrmActive && (provider === "highlevel" || provider === "hubspot")) {
      const other = provider === "highlevel" ? "hubspot" : "highlevel";
      return NextResponse.json(
        {
          error: `Ya tienes ${CRM_LABELS[other]} conectado como CRM. Desactívalo antes de conectar ${CRM_LABELS[provider]}.`,
        },
        { status: 409 },
      );
    }
    console.error("[PUT /api/workspace/[id]/integrations] write error:", error.message);
    return NextResponse.json(
      { error: "No se pudo guardar la integración. Intenta de nuevo." },
      { status: 500 },
    );
  }
  if (!written || written.length === 0) return concurrent;
  // HighLevel's bare times are read in the location's zone: store it with
  // the (possibly new) location. Never throws; a miss leaves the one stored.
  if (provider === "highlevel" && enabled) {
    await saveHLLocationTimeZone(workspaceId);
  }
  return NextResponse.json({ ok: true });
}
