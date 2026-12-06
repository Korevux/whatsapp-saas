"use client";

import { useState, useCallback, useEffect } from "react";
import { toast } from "sonner";
import {
  Copy,
  CheckCircle2,
  Loader2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { DEFAULT_HANDOFF_ACK } from "@/features/inbox/types/handoff";
import { ModelPicker } from "@/features/agents/components/model-picker";
import {
  describeKapsoNumber,
  e164FromDisplay,
  KapsoNumberSelect,
  WhatsAppProviderPicker,
  WHATSAPP_LABEL,
  type KapsoNumberOption,
  type WhatsAppProviderId,
} from "./whatsapp-provider-picker";
import {
  crmBlockedBy,
  crmBlockedMessage,
  crmControls,
  crmDisableBody,
  hubSpotSaveBody,
} from "@/features/settings/lib/crm-integration";
import {
  activationNote,
  canStartConnect,
  canTestChannel,
  CHANNEL_PURPOSE,
  connectHint,
  describeConnectedAccount,
  missingMessage,
  missingToActivate,
  missingToSave,
  safeLinkUrl,
  savedMessage,
  savesEnabled,
  switchNote,
  webhookHint,
  type ChannelForm,
} from "@/features/settings/lib/channel-setup";

// ─── Types ────────────────────────────────────────────────────────────────────

type Provider =
  | "ycloud"
  | "kapso"
  | "conecta"
  | "zernio"
  | "openrouter"
  | "highlevel"
  | "caldotcom"
  | "hubspot";

type IntegrationData = {
  provider: Provider;
  enabled: boolean;
  credentials: Record<string, string>;
  oauth_tokens: Record<string, string>;
  config: Record<string, unknown>;
  // HighLevel-only: inbound contact-sync webhook token (low-sensitivity,
  // returned unmasked by the integrations GET so the UI can show the URL).
  highlevel_webhook_secret?: string;
  highlevel_webhook_url?: string;
};

// HighLevel pipeline + stages, as returned by the pipelines endpoint.
type HLPipelineOption = {
  id: string;
  name: string;
  stages: { id: string; name: string }[];
};

// Native <select> styling, matching the setter advanced-config selects.
const SELECT_CLASS =
  "flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function findIntegration(
  integrations: IntegrationData[],
  provider: Provider,
): IntegrationData | undefined {
  return integrations.find((i) => i.provider === provider);
}

// ─── Section wrapper ──────────────────────────────────────────────────────────

function Section({
  title,
  description,
  defaultOpen = false,
  children,
}: {
  title: string;
  description: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="space-y-4">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between text-left"
        aria-expanded={open}
      >
        <div>
          <h2 className="font-display text-base font-medium text-foreground">
            {title}
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
        </div>
        {open ? (
          <ChevronDown
            className="h-4 w-4 text-muted-foreground shrink-0"
            aria-hidden
          />
        ) : (
          <ChevronRight
            className="h-4 w-4 text-muted-foreground shrink-0"
            aria-hidden
          />
        )}
      </button>

      {open && <div className="space-y-4 pt-2">{children}</div>}
    </div>
  );
}

// Integrations are written by admins only (integrations_write_admins); managers
// can read and test them.
const ADMIN_ONLY_NOTE =
  "Solo un administrador del workspace puede guardar cambios en las integraciones.";

function AdminOnlyNote({ id }: { id: string }) {
  return (
    <p id={id} className="text-xs text-muted-foreground">
      {ADMIN_ONLY_NOTE}
    </p>
  );
}

// Aviso en línea. El texto va en el color normal sobre un fondo tenue: los
// colores de aviso solos no dan contraste suficiente para leer.
function Note({
  tone,
  children,
}: {
  tone: "warning" | "info";
  children: React.ReactNode;
}) {
  return (
    <p
      className={cn(
        "rounded-lg border px-3 py-2 text-xs leading-relaxed",
        tone === "warning"
          ? "border-warning/40 bg-warning/10"
          : "border-border/60 bg-muted/40",
      )}
    >
      {children}
    </p>
  );
}

// ─── WhatsApp section (provider per workspace: YCloud or Kapso) ───────────────

function WhatsAppSection({
  workspaceId,
  ycloud,
  kapso,
  conecta,
  zernio,
  canEdit,
  onSaved,
  onReturn,
  teamEmailReady,
  initialProvider,
}: {
  workspaceId: string;
  ycloud: IntegrationData | undefined;
  kapso: IntegrationData | undefined;
  conecta: IntegrationData | undefined;
  zernio: IntegrationData | undefined;
  canEdit: boolean;
  onSaved: () => void;
  /** Reload the saved rows: the merchant came back from Conecta's link. */
  onReturn: () => void;
  /** The server has RESEND_API_KEY and HANDOFF_NOTIFY_FROM. */
  teamEmailReady: boolean;
  /** The provider to show first (the one the user just came back from connecting). */
  initialProvider?: WhatsAppProviderId;
}) {
  // The provider this workspace talks through today (at most one is enabled).
  const ROW_BY_PROVIDER: Record<
    WhatsAppProviderId,
    IntegrationData | undefined
  > = { ycloud, kapso, conecta, zernio };
  const active = (Object.keys(ROW_BY_PROVIDER) as WhatsAppProviderId[]).find(
    (p) => ROW_BY_PROVIDER[p]?.enabled,
  ) ?? null;
  const [selected, setSelected] = useState<WhatsAppProviderId>(
    initialProvider ??
      (active ?? (kapso && !ycloud ? "kapso" : "ycloud")),
  );
  // Workspace-level settings live in the active row (the server carries them
  // over when the provider changes).
  const settings = ROW_BY_PROVIDER[active ?? selected]?.config ?? {};

  // YCloud credentials
  const [ycApiKey, setYcApiKey] = useState(
    ycloud?.credentials?.ycloud_api_key ?? "",
  );
  const [ycPhone, setYcPhone] = useState(
    (ycloud?.config?.phone_number as string | undefined) ?? "",
  );
  const [ycSecret, setYcSecret] = useState(
    ycloud?.credentials?.webhook_signing_secret ?? "",
  );
  // Kapso credentials — Kapso sends by Meta's phone_number_id (the E.164
  // number is kept for display and the CRM) and needs the WABA id for
  // templates.
  const [kpApiKey, setKpApiKey] = useState(
    kapso?.credentials?.kapso_api_key ?? "",
  );
  const [kpPhone, setKpPhone] = useState(
    (kapso?.config?.phone_number as string | undefined) ?? "",
  );
  const [kpPhoneNumberId, setKpPhoneNumberId] = useState(
    (kapso?.config?.phone_number_id as string | undefined) ?? "",
  );
  const [kpWabaId, setKpWabaId] = useState(
    (kapso?.config?.waba_id as string | undefined) ?? "",
  );
  const [kpSecret, setKpSecret] = useState(
    kapso?.credentials?.webhook_signing_secret ?? "",
  );
  // Conecta credentials — organization key (ck_org_…) + client id header, and
  // the account id it sends from (saved after the connect link flow).
  const [cnOrgKey, setCnOrgKey] = useState(
    conecta?.credentials?.conecta_org_key ?? "",
  );
  const [cnClientId, setCnClientId] = useState(
    conecta?.credentials?.conecta_client_id ?? "",
  );
  const [cnAccountId, setCnAccountId] = useState(
    (conecta?.config?.conecta_account_id as string | undefined) ?? "",
  );
  const [cnSecret, setCnSecret] = useState(
    conecta?.credentials?.webhook_signing_secret ?? "",
  );
  // Zernio credentials — API key (sk_…) + the connected account id.
  const [znApiKey, setZnApiKey] = useState(
    zernio?.credentials?.zernio_api_key ?? "",
  );
  const [znAccountId, setZnAccountId] = useState(
    (zernio?.config?.zernio_account_id as string | undefined) ?? "",
  );
  const [znSecret, setZnSecret] = useState(
    zernio?.credentials?.webhook_signing_secret ?? "",
  );

  const [bufferSeconds, setBufferSeconds] = useState<number>(
    (settings.buffer_silence_seconds as number | undefined) ?? 30,
  );
  const [messagesInMemory, setMessagesInMemory] = useState<number>(
    (settings.message_history_window as number | undefined) ?? 10,
  );
  // Handoff acknowledgement: defaults to on, so a workspace that never opens
  // this screen still replies to the contact instead of going silent.
  const [handoffAckEnabled, setHandoffAckEnabled] = useState<boolean>(
    (settings.handoff_ack_enabled as boolean | undefined) !== false,
  );
  const [handoffAckMessage, setHandoffAckMessage] = useState<string>(
    (settings.handoff_ack_message as string | undefined) ?? "",
  );
  // Off by default: a handoff does not return to the AI by itself when the
  // daily budget resets.
  const [costCutHandoff, setCostCutHandoff] = useState<boolean>(
    (settings.cost_cut_handoff as boolean | undefined) === true,
  );
  // Off by default: emailing the team needs a Resend account (INSTALAR).
  const [handoffTeamEmail, setHandoffTeamEmail] = useState<boolean>(
    (settings.handoff_team_email as boolean | undefined) === true,
  );
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  // Zernio OAuth connect in flight: the platform being connected (both
  // buttons stay disabled while it runs).
  const [connecting, setConnecting] = useState<"instagram" | "facebook" | null>(null);
  // Conecta connect-link generation in flight.
  const [connectingConecta, setConnectingConecta] = useState(false);
  const [copied, setCopied] = useState(false);
  // Conecta's connection link, shown on screen to open or copy: a window the
  // page tries to open by itself is often blocked by the browser without a word.
  const [cnLink, setCnLink] = useState<{ url: string } | null>(null);
  const [cnLinkCopied, setCnLinkCopied] = useState(false);
  // Kapso numbers to choose from, when a test with a typed key found several.
  const [kapsoChoices, setKapsoChoices] = useState<KapsoNumberOption[]>([]);

  const label = WHATSAPP_LABEL[selected];
  // Zernio's webhook is registered by the server without ?wsid: its events
  // name the profile, and the profile's externalId is the workspace.
  const webhookPath =
    selected === "zernio"
      ? "/api/webhooks/zernio"
      : `/api/webhooks/${selected}?wsid=${workspaceId}`;
  const webhookUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}${webhookPath}`
      : webhookPath;
  const switching = active !== null && active !== selected;

  // What the form has, for the shared rules in
  // src/features/settings/lib/channel-setup.ts. "••••••" means stored, which counts.
  const form: ChannelForm = {
    provider: selected,
    saved: Boolean(ROW_BY_PROVIDER[selected]),
    active: active === selected,
    apiKey:
      selected === "kapso" ? kpApiKey : selected === "zernio" ? znApiKey : ycApiKey,
    orgKey: cnOrgKey,
    clientId: cnClientId,
    secret:
      selected === "kapso"
        ? kpSecret
        : selected === "conecta"
          ? cnSecret
          : selected === "zernio"
            ? znSecret
            : ycSecret,
    accountId: selected === "conecta" ? cnAccountId : znAccountId,
    phone: ycPhone,
    phoneNumberId: kpPhoneNumberId,
  };
  /** What blocks «Guardar». */
  const toSave = missingToSave(form);
  /** What it still lacks to be the active channel (Conecta/Zernio save disabled meanwhile). */
  const toActivate = missingToActivate(form);
  /** Whether this save turns the channel on (it never turns one off silently). */
  const willActivate = savesEnabled(form);

  // Conecta's link is authorized in another tab: our callback then saves the
  // Account ID on the server. Bring it into the form when it arrives, without
  // wiping anything the user may have typed (React's "adjust state when a prop
  // changes" pattern: react.dev/learn/you-might-not-need-an-effect).
  const savedCnAccountId =
    (conecta?.config?.conecta_account_id as string | undefined) ?? "";
  const [seenCnAccountId, setSeenCnAccountId] = useState(savedCnAccountId);
  if (seenCnAccountId !== savedCnAccountId) {
    setSeenCnAccountId(savedCnAccountId);
    if (!cnAccountId.trim()) setCnAccountId(savedCnAccountId);
  }

  // While the link is on screen, coming back to this tab reloads the saved
  // rows: the merchant has usually authorized the number by then.
  useEffect(() => {
    if (!cnLink) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") onReturn();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [cnLink, onReturn]);

  function pickKapsoNumber(n: KapsoNumberOption, how: "filled" | "picked") {
    setKpPhoneNumberId(n.phone_number_id ?? "");
    setKpWabaId(n.waba_id ?? "");
    const e164 = e164FromDisplay(n.display_phone_number);
    if (e164) setKpPhone(e164);
    setKapsoChoices([]);
    toast.info(
      how === "filled"
        ? `Rellené los datos con ${describeKapsoNumber(n)} — revisa y guarda`
        : `Elegiste ${describeKapsoNumber(n)} — prueba la conexión y guarda`,
    );
  }

  function handleCopy() {
    navigator.clipboard.writeText(webhookUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  function handleCopyLink() {
    if (!cnLink) return;
    navigator.clipboard.writeText(cnLink.url).then(() => {
      setCnLinkCopied(true);
      setTimeout(() => setCnLinkCopied(false), 2000);
    });
  }

  // T-3.1.2: generate Conecta's number-connection link and show it on screen.
  // The keys are already saved (the button waits for that): the form sends
  // the mask and the server swaps in the stored ones. The merchant opens the
  // link with «Abrir» or copies it, authorizes the WhatsApp number, and the
  // callback route stamps the Account ID into the integration. A window
  // opened by the page itself is blocked by many browsers without a word.
  async function handleConnectConecta() {
    setConnectingConecta(true);
    try {
      const res = await fetch("/api/integrations/conecta/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orgKey: cnOrgKey,
          clientId: cnClientId,
          workspaceId,
        }),
      });
      const json = (await res.json()) as { ok: boolean; url?: string; error?: string };
      const url = json.ok ? safeLinkUrl(json.url) : null;
      if (url) {
        setCnLinkCopied(false);
        setCnLink({ url });
        toast.info(
          "Enlace listo: ábrelo con la cuenta de WhatsApp Business del negocio y autoriza el número.",
        );
        return;
      }
      toast.error(json.error ?? "No se pudo generar el enlace de conexión");
    } catch {
      toast.error("No se pudo generar el enlace de conexión");
    } finally {
      setConnectingConecta(false);
    }
  }

  // T-2.1.3: start Zernio's OAuth flow. The typed API key goes to the server
  // (never in the redirect), which finds-or-creates the workspace's Zernio
  // profile and returns the hosted authUrl. The callback route stamps the
  // connected accountId into the integration config.
  async function handleConnect(platform: "instagram" | "facebook") {
    setConnecting(platform);
    try {
      const res = await fetch("/api/integrations/zernio/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey: znApiKey,
          platform,
          workspaceId,
        }),
      });
      const json = (await res.json()) as { ok: boolean; authUrl?: string; error?: string };
      if (json.ok && json.authUrl) {
        window.location.href = json.authUrl;
        return;
      }
      toast.error(json.error ?? "No se pudo iniciar la conexión con Zernio");
    } catch {
      toast.error("No se pudo iniciar la conexión con Zernio");
    } finally {
      setConnecting(null);
    }
  }

  async function handleTest() {
    setTesting(true);
    try {
      // What is on screen, saved or not: the server falls back to the stored
      // value for anything masked ("••••••") or left out.
      const res = await fetch(
        `/api/workspace/${workspaceId}/integrations/test`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            selected === "kapso"
              ? {
                  provider: "kapso",
                  apiKey: kpApiKey,
                  config: {
                    phone_number_id: kpPhoneNumberId.trim(),
                    waba_id: kpWabaId.trim(),
                  },
                }
              : selected === "zernio"
                ? { provider: "zernio", apiKey: znApiKey }
                : selected === "conecta"
                  ? { provider: "conecta", apiKey: cnOrgKey }
                  : { provider: "ycloud", apiKey: ycApiKey },
          ),
        },
      );
      const json = (await res.json()) as {
        ok: boolean;
        error?: string;
        warnings?: string[];
        balance?: { balance?: unknown; currency?: unknown };
        phoneNumbers?: KapsoNumberOption[];
        accounts?: {
          accountId: string;
          platform?: string;
          displayName?: string | null;
          phoneNumber?: string | null;
          username?: string | null;
        }[];
      };
      if (json.ok) {
        const detail =
          selected === "ycloud"
            ? json.balance
              ? ` — Saldo: ${json.balance.balance ?? "?"} ${json.balance.currency ?? ""}`
              : ""
            : selected === "kapso"
              ? json.phoneNumbers?.[0]
                ? ` — ${describeKapsoNumber(json.phoneNumbers[0])}`
                : ""
              : json.accounts?.[0]
                ? ` — ${describeConnectedAccount(json.accounts[0])}`
                : "";
        // One connected account and nothing configured → fill the Account ID.
        if (
          (selected === "zernio" || selected === "conecta") &&
          json.accounts?.length === 1 &&
          !(selected === "zernio" ? znAccountId : cnAccountId).trim()
        ) {
          const account = json.accounts[0];
          if (selected === "zernio") setZnAccountId(account.accountId);
          else setCnAccountId(account.accountId);
          toast.info(
            `Rellené el Account ID con ${describeConnectedAccount(account)} — revisa y guarda`,
          );
        }
        setKapsoChoices([]);
        toast.success(`${label} conectado${detail}`);
        for (const warning of json.warnings ?? []) toast.warning(warning);
      } else {
        // Kapso with a typed key: a failed test lists the project's numbers
        // (connected production first). One and nothing filled in → fill it;
        // otherwise let them choose — never assume which client's number it is.
        const numbers = json.phoneNumbers ?? [];
        if (selected === "kapso" && numbers.length > 0) {
          if (numbers.length === 1 && !kpPhoneNumberId.trim()) {
            pickKapsoNumber(numbers[0], "filled");
          } else {
            setKapsoChoices(numbers);
          }
        }
        toast.error(json.error ?? "Error al probar la conexión");
      }
    } catch {
      toast.error("Error de red al probar la conexión");
    } finally {
      setTesting(false);
    }
  }

  async function handleSave() {
    setSaving(true);
    const shared = {
      buffer_silence_seconds: bufferSeconds,
      message_history_window: messagesInMemory,
      handoff_ack_enabled: handoffAckEnabled,
      handoff_ack_message: handoffAckMessage.trim(),
      cost_cut_handoff: costCutHandoff,
      handoff_team_email: handoffTeamEmail,
    };
    const payload =
      selected === "kapso"
        ? {
            provider: "kapso",
            credentials: {
              kapso_api_key: kpApiKey,
              webhook_signing_secret: kpSecret,
            },
            config: {
              phone_number: kpPhone,
              phone_number_id: kpPhoneNumberId.trim(),
              waba_id: kpWabaId.trim(),
              ...shared,
            },
          }
        : selected === "conecta"
          ? {
              provider: "conecta",
              // The first save goes in disabled (no Account ID yet); the
              // next one, with the number connected, activates it.
              enabled: willActivate,
              credentials: {
                conecta_org_key: cnOrgKey,
                conecta_client_id: cnClientId,
                webhook_signing_secret: cnSecret,
              },
              config: {
                conecta_account_id: cnAccountId.trim(),
                ...shared,
              },
            }
          : selected === "zernio"
            ? {
                provider: "zernio",
                enabled: willActivate,
                credentials: {
                  zernio_api_key: znApiKey,
                  webhook_signing_secret: znSecret,
                },
                config: {
                  zernio_account_id: znAccountId.trim(),
                  ...shared,
                },
              }
            : {
                provider: "ycloud",
                credentials: {
                  ycloud_api_key: ycApiKey,
                  webhook_signing_secret: ycSecret,
                },
                config: { phone_number: ycPhone, ...shared },
              };
    try {
      const res = await fetch(`/api/workspace/${workspaceId}/integrations`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        error?: string;
        switchedFrom?: string;
        /** YCloud's number as it was saved (E.164 when certain). */
        phoneNumber?: string;
        warning?: string;
      };
      if (json.ok) {
        toast.success(
          json.switchedFrom
            ? `Listo: este workspace ahora usa ${label}`
            : savedMessage(form, label),
        );
        if (json.phoneNumber) setYcPhone(json.phoneNumber);
        if (json.warning) toast.warning(json.warning);
        onSaved();
      } else {
        toast.error(json.error ?? "Error al guardar");
      }
    } catch {
      toast.error("Error de red al guardar");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="WhatsApp"
      description="Conecta WhatsApp con YCloud, Kapso o Conecta, o Instagram y Facebook con Zernio. Solo un canal puede estar activo a la vez: al activar uno, el otro se apaga (su configuración queda guardada)."
      defaultOpen
    >
      <div className="grid gap-4">
        <div className="space-y-2">
          <Label id="whatsapp-provider-label">Proveedor</Label>
          <WhatsAppProviderPicker
            value={selected}
            onChange={setSelected}
            active={active}
            labelledBy="whatsapp-provider-label"
          />
          {/* Qué conversaciones conecta la opción elegida: Zernio no es WhatsApp. */}
          <p className="text-xs text-muted-foreground" aria-live="polite">
            {CHANNEL_PURPOSE[selected]}
          </p>
          {switching && (
            <Note tone={willActivate ? "warning" : "info"}>
              {switchNote(form, label, WHATSAPP_LABEL[active])}
            </Note>
          )}
        </div>

        {selected === "ycloud" ? (
          <>
            <div className="space-y-2">
              <Label htmlFor="ycloud-api-key">API Key</Label>
              <Input
                id="ycloud-api-key"
                type="password"
                placeholder="yk_..."
                value={ycApiKey}
                onChange={(e) => setYcApiKey(e.target.value)}
                autoComplete="off"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ycloud-phone">Número de WhatsApp (E.164)</Label>
              <Input
                id="ycloud-phone"
                type="tel"
                placeholder="+521234567890"
                value={ycPhone}
                onChange={(e) => setYcPhone(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ycloud-secret">Webhook Signing Secret</Label>
              <Input
                id="ycloud-secret"
                type="password"
                placeholder="whsec_..."
                value={ycSecret}
                onChange={(e) => setYcSecret(e.target.value)}
                autoComplete="off"
              />
            </div>
          </>
        ) : selected === "kapso" ? (
          <>
            <div className="space-y-2">
              <Label htmlFor="kapso-api-key">API Key</Label>
              <Input
                id="kapso-api-key"
                type="password"
                placeholder="kapso_..."
                value={kpApiKey}
                onChange={(e) => {
                  setKpApiKey(e.target.value);
                  setKapsoChoices([]);
                }}
                autoComplete="off"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="kapso-phone">Número de WhatsApp (E.164)</Label>
              <Input
                id="kapso-phone"
                type="tel"
                placeholder="+15551234567"
                value={kpPhone}
                onChange={(e) => setKpPhone(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="kapso-phone-number-id">Phone Number ID (Meta)</Label>
              <Input
                id="kapso-phone-number-id"
                inputMode="numeric"
                placeholder="123456789012345"
                value={kpPhoneNumberId}
                onChange={(e) => setKpPhoneNumberId(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                El ID numérico del número en Meta, no el número en sí. Sin esto
                no se puede enviar ningún mensaje. Lo encuentras en el dashboard
                de Kapso, o escribe la API Key y prueba la conexión para elegirlo.
              </p>
            </div>
            {kapsoChoices.length > 0 && (
              <KapsoNumberSelect
                id="kapso-number-choice"
                numbers={kapsoChoices}
                value={kpPhoneNumberId}
                onPick={(n) => pickKapsoNumber(n, "picked")}
              />
            )}
            <div className="space-y-2">
              <Label htmlFor="kapso-waba-id">WABA ID</Label>
              <Input
                id="kapso-waba-id"
                inputMode="numeric"
                placeholder="123456789012345"
                value={kpWabaId}
                onChange={(e) => setKpWabaId(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                ID de la cuenta de WhatsApp Business. Necesario para las
                plantillas.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="kapso-secret">Webhook Signing Secret</Label>
              <Input
                id="kapso-secret"
                type="password"
                placeholder="whsec_..."
                value={kpSecret}
                onChange={(e) => setKpSecret(e.target.value)}
                autoComplete="off"
              />
            </div>
          </>
        ) : selected === "conecta" ? (
          <>
            <div className="space-y-2">
              <Label htmlFor="conecta-org-key">Organization Key</Label>
              <Input
                id="conecta-org-key"
                type="password"
                placeholder="ck_org_..."
                value={cnOrgKey}
                onChange={(e) => setCnOrgKey(e.target.value)}
                autoComplete="off"
              />
              <p className="text-xs text-muted-foreground">
                La clave de organización de Conecta (Tecnolink). WhatsApp con
                factura en Bs. y soporte local.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="conecta-client-id">Client ID</Label>
              <Input
                id="conecta-client-id"
                type="password"
                placeholder="cli_..."
                value={cnClientId}
                onChange={(e) => setCnClientId(e.target.value)}
                autoComplete="off"
              />
              <p className="text-xs text-muted-foreground">
                Va en el encabezado Conecta-Client de cada llamada a la API.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="conecta-secret">Webhook Signing Secret</Label>
              <Input
                id="conecta-secret"
                type="password"
                placeholder="(opcional) se consigue solo al guardar"
                value={cnSecret}
                onChange={(e) => setCnSecret(e.target.value)}
                autoComplete="off"
              />
              <p className="text-xs text-muted-foreground">
                No hace falta escribirlo: se consigue solo, al guardar el número
                ya conectado. Solo escríbelo si lo copiaste a mano del panel de
                Conecta.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="conecta-account-id">Account ID</Label>
              <Input
                id="conecta-account-id"
                placeholder="acc_..."
                value={cnAccountId}
                onChange={(e) => setCnAccountId(e.target.value)}
                autoComplete="off"
              />
              <p className="text-xs text-muted-foreground">
                La cuenta de WhatsApp conectada (acc_…). Se rellena sola después
                de «Generar enlace de conexión» (o pégala a mano).
              </p>
            </div>

            {/* Paso 2 de la conexión: el enlace. Solo con las llaves ya guardadas. */}
            <div className="space-y-3 border-t border-border/60 pt-4">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canEdit || connectingConecta || !canStartConnect(form)}
                  onClick={handleConnectConecta}
                  aria-label="Generar enlace de conexión de WhatsApp con Conecta"
                  aria-busy={connectingConecta}
                  aria-describedby={!canEdit ? "whatsapp-admin-only" : undefined}
                >
                  {connectingConecta && (
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
                  )}
                  Generar enlace de conexión
                </Button>
                <p className="text-xs text-muted-foreground">{connectHint(form)}</p>
              </div>
              {cnLink && (
                <div className="space-y-2 rounded-lg border border-border/60 p-3">
                  <Label htmlFor="conecta-link">Enlace de conexión</Label>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      id="conecta-link"
                      readOnly
                      value={cnLink.url}
                      className="font-mono text-xs"
                      onFocus={(e) => e.currentTarget.select()}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleCopyLink}
                      aria-label="Copiar enlace de conexión"
                    >
                      {cnLinkCopied ? (
                        <CheckCircle2 className="h-4 w-4 text-green-500" aria-hidden />
                      ) : (
                        <Copy className="h-4 w-4" aria-hidden />
                      )}
                    </Button>
                    <Button type="button" size="sm" asChild>
                      <a href={cnLink.url} target="_blank" rel="noopener noreferrer">
                        <ExternalLink aria-hidden />
                        Abrir
                      </a>
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Ábrelo con la cuenta de WhatsApp Business del negocio y
                    autoriza el número. Al volver aquí el Account ID se rellena
                    solo; si no aparece,{" "}
                    <button
                      type="button"
                      className="underline underline-offset-2 hover:text-foreground"
                      onClick={onReturn}
                    >
                      comprueba ahora
                    </button>
                    .
                  </p>
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="space-y-2">
              <Label htmlFor="zernio-api-key">API Key</Label>
              <Input
                id="zernio-api-key"
                type="password"
                placeholder="sk_..."
                value={znApiKey}
                onChange={(e) => setZnApiKey(e.target.value)}
                autoComplete="off"
              />
              <p className="text-xs text-muted-foreground">
                Clave de Zernio para los mensajes privados de Instagram y
                Facebook (2 cuentas gratis, 10.000 mensajes/mes incluidos).
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="zernio-secret">Webhook Signing Secret</Label>
              <Input
                id="zernio-secret"
                type="password"
                placeholder="(opcional) se consigue sola al activar"
                value={znSecret}
                onChange={(e) => setZnSecret(e.target.value)}
                autoComplete="off"
              />
              <p className="text-xs text-muted-foreground">
                No hace falta escribirla: se consigue sola, al activar la cuenta
                (registramos el webhook en Zernio). Solo escríbela si la copiaste
                a mano del panel de Zernio.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="zernio-account-id">Account ID</Label>
              <Input
                id="zernio-account-id"
                placeholder="Cuenta conectada de Instagram o Facebook"
                value={znAccountId}
                onChange={(e) => setZnAccountId(e.target.value)}
                autoComplete="off"
              />
              <p className="text-xs text-muted-foreground">
                La cuenta conectada de Instagram o Facebook. Se rellena sola
                después de «Conectar Instagram» o «Conectar Facebook» (o pégala
                a mano).
              </p>
            </div>

            {/* Paso 2 de la conexión. Solo con la API Key ya guardada. */}
            <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-4">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canEdit || connecting !== null || !canStartConnect(form)}
                onClick={() => handleConnect("instagram")}
                aria-label="Conectar cuenta de Instagram con Zernio"
                aria-busy={connecting === "instagram"}
                aria-describedby={!canEdit ? "whatsapp-admin-only" : undefined}
              >
                {connecting === "instagram" && (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
                )}
                Conectar Instagram
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canEdit || connecting !== null || !canStartConnect(form)}
                onClick={() => handleConnect("facebook")}
                aria-label="Conectar página de Facebook con Zernio"
                aria-busy={connecting === "facebook"}
                aria-describedby={!canEdit ? "whatsapp-admin-only" : undefined}
              >
                {connecting === "facebook" && (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
                )}
                Conectar Facebook
              </Button>
              <p className="text-xs text-muted-foreground">{connectHint(form)}</p>
            </div>
          </>
        )}

        <div className="space-y-2">
          <Label>Webhook URL</Label>
          <div className="flex items-center gap-2">
            <Input
              readOnly
              value={webhookUrl}
              className="font-mono text-xs text-muted-foreground"
              aria-label="Webhook URL (solo lectura)"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleCopy}
              aria-label="Copiar URL del webhook"
            >
              {copied ? (
                <CheckCircle2 className="h-4 w-4 text-green-500" aria-hidden />
              ) : (
                <Copy className="h-4 w-4" aria-hidden />
              )}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {webhookHint(selected, label)}
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="whatsapp-buffer">
            Tiempo de espera del buffer (segundos)
          </Label>
          <Input
            id="whatsapp-buffer"
            type="number"
            min={3}
            max={120}
            step={1}
            value={bufferSeconds}
            onChange={(e) =>
              setBufferSeconds(
                Math.min(120, Math.max(3, Number(e.target.value) || 30)),
              )
            }
          />
          <p className="text-xs text-muted-foreground">
            La IA espera este tiempo de silencio tras el último mensaje antes de
            responder, para agrupar mensajes seguidos. Por defecto 30s.
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="whatsapp-memory">Mensajes en memoria de la IA</Label>
          <Input
            id="whatsapp-memory"
            type="number"
            min={5}
            max={50}
            step={1}
            value={messagesInMemory}
            onChange={(e) =>
              setMessagesInMemory(
                Math.min(50, Math.max(5, Number(e.target.value) || 10)),
              )
            }
          />
          <p className="text-xs text-muted-foreground">
            Cuántos mensajes recientes recuerda la IA al responder (entre 5 y
            50). Por defecto 10.
          </p>
        </div>

        <div className="space-y-2 border-t border-border/60 pt-4">
          <div className="flex items-center justify-between gap-4">
            <Label htmlFor="whatsapp-handoff-ack">
              Avisar al contacto cuando pasa a un humano
            </Label>
            <Switch
              id="whatsapp-handoff-ack"
              checked={handoffAckEnabled}
              onCheckedChange={setHandoffAckEnabled}
            />
          </div>
          <Textarea
            id="whatsapp-handoff-ack-message"
            rows={2}
            maxLength={500}
            disabled={!handoffAckEnabled}
            placeholder={DEFAULT_HANDOFF_ACK}
            value={handoffAckMessage}
            onChange={(e) => setHandoffAckMessage(e.target.value)}
            aria-label="Mensaje de aviso al contacto"
          />
          <p className="text-xs text-muted-foreground">
            Se envía en cuanto la conversación queda en espera de un asesor, para
            que el contacto no se quede sin respuesta. Si lo dejas vacío se usa:
            “{DEFAULT_HANDOFF_ACK}”
          </p>
        </div>

        <div className="space-y-2 border-t border-border/60 pt-4">
          <div className="flex items-center justify-between gap-4">
            <Label htmlFor="whatsapp-cost-cut-handoff">
              Pasar a una persona si se acaba el presupuesto diario de IA
            </Label>
            <Switch
              id="whatsapp-cost-cut-handoff"
              checked={costCutHandoff}
              onCheckedChange={setCostCutHandoff}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Cuando el workspace llega a su tope diario de IA, el agente deja de
            responder hasta el día siguiente. Con esto activado, cada
            conversación que escriba en ese lapso queda en espera de un asesor
            (y recibe el aviso de arriba). Esas conversaciones no regresan solas
            a la IA: devuélvelas desde el inbox.
          </p>
        </div>

        <div className="space-y-2 border-t border-border/60 pt-4">
          <div className="flex items-center justify-between gap-4">
            <Label htmlFor="whatsapp-handoff-team-email">
              Avisar al equipo por correo cuando una conversación pase a una persona
            </Label>
            <Switch
              id="whatsapp-handoff-team-email"
              checked={handoffTeamEmail}
              onCheckedChange={setHandoffTeamEmail}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Cada admin, manager y agente activo recibe su propio correo, con un
            tope por hora por workspace. Requiere configurar Resend en la
            instalación (RESEND_API_KEY y HANDOFF_NOTIFY_FROM); sin eso no se
            manda nada.
          </p>
          {handoffTeamEmail && !teamEmailReady && (
            <p className="text-xs text-warning" role="status">
              Está activado, pero esta instalación no tiene RESEND_API_KEY y
              HANDOFF_NOTIFY_FROM configuradas: no se mandará ningún correo hasta
              que las agregues en Vercel.
            </p>
          )}
        </div>

        <div className="flex items-center gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleTest}
            disabled={testing || !canTestChannel(form)}
            aria-busy={testing}
            aria-describedby={!canTestChannel(form) ? "whatsapp-test-first" : undefined}
          >
            {testing && (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
            )}
            Probar conexión
          </Button>

          <Button
            type="button"
            size="sm"
            onClick={handleSave}
            disabled={!canEdit || saving || toSave.length > 0}
            aria-busy={saving}
            aria-describedby={
              !canEdit
                ? "whatsapp-admin-only"
                : toSave.length > 0
                  ? "whatsapp-missing"
                  : undefined
            }
          >
            {saving && (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
            )}
            {/* Conecta y Zernio solo encienden el canal cuando ya tienen todo. */}
            {switching && willActivate ? `Guardar y cambiar a ${label}` : "Guardar"}
          </Button>
        </div>
        {!canEdit ? (
          <AdminOnlyNote id="whatsapp-admin-only" />
        ) : (
          <>
            {toSave.length > 0 && (
              <p id="whatsapp-missing" className="text-xs text-muted-foreground">
                {missingMessage("guardar", label, toSave)}
              </p>
            )}
            {!canTestChannel(form) && (
              <p id="whatsapp-test-first" className="text-xs text-muted-foreground">
                Guarda primero la integración: {label} se prueba contra lo guardado.
              </p>
            )}
            {toSave.length === 0 && activationNote(form, label) && (
              <Note tone="warning">{activationNote(form, label)}</Note>
            )}
          </>
        )}
      </div>
    </Section>
  );
}

// ─── OpenRouter section ───────────────────────────────────────────────────────

function OpenRouterSection({
  workspaceId,
  initial,
  canEdit,
  onSaved,
}: {
  workspaceId: string;
  initial: IntegrationData | undefined;
  canEdit: boolean;
  onSaved: () => void;
}) {
  const [apiKey, setApiKey] = useState(
    initial?.credentials?.openrouter_api_key ?? "",
  );
  const [model, setModel] = useState(
    (initial?.config?.default_model as string | undefined) ??
      "anthropic/claude-sonnet-4.6",
  );
  const [fallbackModel, setFallbackModel] = useState(
    (initial?.config?.fallback_model as string | undefined) ?? "",
  );
  const [dailyBudget, setDailyBudget] = useState<number>(
    (initial?.config?.daily_budget_tokens as number | undefined) ?? 1_000_000,
  );
  const [saving, setSaving] = useState(false);

  async function handleSave() {
    setSaving(true);
    try {
      const res = await fetch(`/api/workspace/${workspaceId}/integrations`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "openrouter",
          credentials: { openrouter_api_key: apiKey },
          config: {
            default_model: model,
            fallback_model: fallbackModel,
            daily_budget_tokens: dailyBudget,
          },
        }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (json.ok) {
        toast.success("Configuración de OpenRouter guardada");
        onSaved();
      } else {
        toast.error(json.error ?? "Error al guardar");
      }
    } catch {
      toast.error("Error de red al guardar");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="OpenRouter"
      description="Gateway de modelos de lenguaje. Requerido para el agente de IA."
    >
      <div className="grid gap-4">
        <div className="space-y-2">
          <Label htmlFor="or-api-key">API Key</Label>
          <Input
            id="or-api-key"
            type="password"
            placeholder="sk-or-..."
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            autoComplete="off"
          />
        </div>

        <div className="space-y-2">
          <Label>Modelo por defecto (fallback del workspace)</Label>
          <ModelPicker
            value={model}
            onChange={setModel}
            emptyHint="Modelo que se usa cuando un agente no define el suyo."
          />
        </div>

        <div className="space-y-2">
          <Label>Modelo de respaldo</Label>
          <ModelPicker
            value={fallbackModel || null}
            onChange={setFallbackModel}
            emptyHint="Opcional. Se usa si el modelo principal falla."
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="or-budget">Budget diario (tokens)</Label>
          <Input
            id="or-budget"
            type="number"
            min={0}
            step={100000}
            value={dailyBudget}
            onChange={(e) => setDailyBudget(Number(e.target.value))}
          />
          <p className="text-xs text-muted-foreground">
            El agente se detendrá cuando alcance este límite diario de tokens.
          </p>
        </div>

        <div className="space-y-2 pt-2">
          <Button
            type="button"
            size="sm"
            onClick={handleSave}
            disabled={!canEdit || saving}
            aria-busy={saving}
            aria-describedby={!canEdit ? "openrouter-admin-only" : undefined}
          >
            {saving && (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
            )}
            Guardar
          </Button>
          {!canEdit && <AdminOnlyNote id="openrouter-admin-only" />}
        </div>
      </div>
    </Section>
  );
}

// ─── HighLevel section ────────────────────────────────────────────────────────

function HighLevelSection({
  workspaceId,
  initial,
  canEdit,
  blockedBy,
  onSaved,
}: {
  workspaceId: string;
  initial: IntegrationData | undefined;
  canEdit: boolean;
  /** CRM que ya está activo; un solo CRM por workspace. */
  blockedBy: string | null;
  onSaved: () => void;
}) {
  const [pit, setPit] = useState(initial?.credentials?.highlevel_pit ?? "");
  const [locationId, setLocationId] = useState(
    (initial?.config?.location_id as string | undefined) ?? "",
  );
  const [calendarId, setCalendarId] = useState(
    (initial?.config?.calendar_id as string | undefined) ?? "",
  );
  const [pipelineId, setPipelineId] = useState(
    (initial?.config?.pipeline_id as string | undefined) ?? "",
  );
  const [stageId, setStageId] = useState(
    (initial?.config?.pipeline_stage_id as string | undefined) ?? "",
  );
  const isConnected = Boolean(
    initial?.credentials?.highlevel_pit && initial?.config?.location_id,
  );
  const [pipelines, setPipelines] = useState<HLPipelineOption[]>([]);
  // Seed the loading flag from isConnected so the mount fetch doesn't flash the
  // empty state before the effect runs.
  const [loadingPipelines, setLoadingPipelines] = useState(isConnected);
  const [pipelinesError, setPipelinesError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const loadPipelines = useCallback(async () => {
    setLoadingPipelines(true);
    setPipelinesError(null);
    try {
      const res = await fetch(
        `/api/workspace/${workspaceId}/integrations/highlevel/pipelines`,
      );
      const json = (await res.json()) as {
        ok: boolean;
        error?: string;
        pipelines?: HLPipelineOption[];
      };
      if (json.ok && json.pipelines) {
        setPipelines(json.pipelines);
      } else {
        setPipelinesError(json.error ?? "No se pudieron cargar los pipelines");
      }
    } catch {
      setPipelinesError("Error de red al cargar los pipelines");
    } finally {
      setLoadingPipelines(false);
    }
  }, [workspaceId]);

  // Auto-load pipelines on mount when HighLevel is already connected.
  useEffect(() => {
    if (!isConnected) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: loadPipelines resets loading/error before each (re)fetch
    loadPipelines();
  }, [isConnected, loadPipelines]);

  const selectedPipeline = pipelines.find((p) => p.id === pipelineId);
  const stages = selectedPipeline?.stages ?? [];

  function handlePipelineChange(nextPipelineId: string) {
    setPipelineId(nextPipelineId);
    // Reset the stage when it doesn't belong to the newly selected pipeline.
    const next = pipelines.find((p) => p.id === nextPipelineId);
    if (!next?.stages.some((s) => s.id === stageId)) {
      setStageId(next?.stages[0]?.id ?? "");
    }
  }

  async function handleSave() {
    setSaving(true);
    try {
      const res = await fetch(`/api/workspace/${workspaceId}/integrations`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "highlevel",
          enabled: true,
          credentials: { highlevel_pit: pit },
          config: {
            location_id: locationId,
            calendar_id: calendarId,
            pipeline_id: pipelineId,
            pipeline_stage_id: stageId,
          },
        }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (json.ok) {
        toast.success("Configuración de HighLevel guardada");
        onSaved();
        // Refresh pipelines in case the PIT/Location just changed.
        void loadPipelines();
      } else {
        toast.error(json.error ?? "Error al guardar");
      }
    } catch {
      toast.error("Error de red al guardar");
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    try {
      const res = await fetch(
        `/api/workspace/${workspaceId}/integrations/highlevel/test`,
        { method: "POST" },
      );
      const json = (await res.json()) as {
        ok: boolean;
        error?: string;
        locationName?: string | null;
        hasCalendar?: boolean;
      };
      if (json.ok) {
        const loc = json.locationName ? ` — ${json.locationName}` : "";
        const cal = json.hasCalendar ? "" : " (falta Calendar ID para agendar)";
        toast.success(`HighLevel conectado${loc}${cal}`);
      } else {
        toast.error(json.error ?? "Error al probar la conexión");
      }
    } catch {
      toast.error("Error de red al probar la conexión");
    } finally {
      setTesting(false);
    }
  }

  const controls = crmControls({ blockedBy, enabled: Boolean(initial?.enabled), saving, testing });

  async function handleDisable() {
    // Mientras HubSpot no tenga agenda propia,
    // desactivar HighLevel también apaga el agendamiento de citas — no es un efecto obvio del
    // botón "Desactivar CRM", así que se avisa antes de ejecutarlo.
    if (
      !window.confirm(
        "Desactivar HighLevel también apaga el agendamiento de citas por HighLevel. HubSpot no agenda citas: para agendar con HubSpot como CRM, conecta Cal.com. ¿Desactivar igual?",
      )
    ) {
      return;
    }
    setSaving(true);
    try {
      const res = await fetch(`/api/workspace/${workspaceId}/integrations`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(crmDisableBody("highlevel")),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (json.ok) {
        toast.success("HighLevel desactivado");
        onSaved();
      } else {
        toast.error(json.error ?? "No se pudo desactivar");
      }
    } catch {
      toast.error("Error de red al desactivar");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="HighLevel"
      description="Conecta tu CRM con un Private Integration Token (PIT). Requerido para sincronizar contactos y agendar en el calendario."
    >
      <div className="grid gap-4">
        {blockedBy && (
          <p className="text-sm text-destructive" role="status">
            {crmBlockedMessage(blockedBy, "highlevel")}
          </p>
        )}

        <div className="space-y-2">
          <Label htmlFor="hl-pit">Private Integration Token (PIT)</Label>
          <Input
            id="hl-pit"
            type="password"
            placeholder="pit-..."
            value={pit}
            onChange={(e) => setPit(e.target.value)}
            autoComplete="off"
          />
          <p className="text-xs text-muted-foreground">
            GHL → Settings → Private Integrations → crea un token con permisos
            de contactos y calendarios.
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="hl-location">Location ID</Label>
          <Input
            id="hl-location"
            placeholder="bfilCH1kUaWjdh22WREh"
            value={locationId}
            onChange={(e) => setLocationId(e.target.value)}
            className="font-mono text-sm"
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="hl-calendar">Calendar ID</Label>
          <Input
            id="hl-calendar"
            placeholder="ID del calendario donde se agendan las citas"
            value={calendarId}
            onChange={(e) => setCalendarId(e.target.value)}
            className="font-mono text-sm"
          />
          <p className="text-xs text-muted-foreground">
            GHL → Calendars → el calendario → Settings. Necesario para que el
            agente reserve citas.
          </p>
        </div>

        <Separator />

        <div className="space-y-3">
          <div>
            <Label>Pipeline de oportunidades (modo setter)</Label>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Cuando un lead califica con la acción “Crear oportunidad en HL”,
              se crea en este pipeline y etapa.
            </p>
          </div>

          {loadingPipelines ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              Cargando pipelines…
            </div>
          ) : pipelinesError ? (
            <div className="space-y-2">
              <p className="text-sm text-destructive">{pipelinesError}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadPipelines()}
              >
                Reintentar
              </Button>
            </div>
          ) : pipelines.length === 0 ? (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">
                Guarda tu PIT y Location ID, luego carga los pipelines de tu
                cuenta de HighLevel.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadPipelines()}
              >
                Cargar pipelines
              </Button>
            </div>
          ) : (
            <div className="grid gap-4">
              <div className="space-y-2">
                <Label htmlFor="hl-pipeline">Pipeline</Label>
                <select
                  id="hl-pipeline"
                  value={pipelineId}
                  onChange={(e) => handlePipelineChange(e.target.value)}
                  className={SELECT_CLASS}
                >
                  <option value="">— Selecciona un pipeline —</option>
                  {pipelines.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-2">
                <Label htmlFor="hl-stage">Etapa</Label>
                <select
                  id="hl-stage"
                  value={stageId}
                  onChange={(e) => setStageId(e.target.value)}
                  disabled={!selectedPipeline}
                  className={SELECT_CLASS}
                >
                  <option value="">— Selecciona una etapa —</option>
                  {stages.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleTest}
            disabled={!canEdit || !controls.canTest}
            aria-busy={testing}
          >
            {testing && (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
            )}
            Probar conexión
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={handleSave}
            disabled={!canEdit || !controls.canSave}
            aria-busy={saving}
            aria-describedby={!canEdit ? "highlevel-admin-only" : undefined}
          >
            {saving && (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
            )}
            Guardar
          </Button>
          {controls.showDisable && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void handleDisable()}
              disabled={!canEdit || saving}
            >
              Desactivar
            </Button>
          )}
        </div>
        {!canEdit && <AdminOnlyNote id="highlevel-admin-only" />}
      </div>
    </Section>
  );
}

// ─── HubSpot section ──────────────────────────────────────────────────────────

function HubSpotSection({
  workspaceId,
  initial,
  blockedBy,
  canEdit,
  onSaved,
}: {
  workspaceId: string;
  initial: IntegrationData | undefined;
  /** CRM que ya está activo; un solo CRM por workspace. */
  blockedBy: string | null;
  /** Admin: guardar, probar (escribe propiedades en HubSpot) y desactivar. */
  canEdit: boolean;
  onSaved: () => void;
}) {
  // El GET devuelve la credencial enmascarada ("••••••"). Solo se envía si el usuario la edita.
  const [token, setToken] = useState(initial?.credentials?.hubspot_token ?? "");
  const [tokenDirty, setTokenDirty] = useState(false);
  const [pipelineId, setPipelineId] = useState(
    (initial?.config?.pipeline_id as string | undefined) ?? "",
  );
  const [stageId, setStageId] = useState(
    (initial?.config?.deal_stage_id as string | undefined) ?? "",
  );
  const isConnected = Boolean(initial?.enabled && initial?.credentials?.hubspot_token);
  const propertiesReady = initial?.config?.properties_ready === true;
  const [pipelines, setPipelines] = useState<HLPipelineOption[]>([]);
  const [loadingPipelines, setLoadingPipelines] = useState(isConnected && propertiesReady);
  const [pipelinesError, setPipelinesError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const controls = crmControls({ blockedBy, enabled: Boolean(initial?.enabled), saving, testing, tokenDirty });

  const loadPipelines = useCallback(async () => {
    setLoadingPipelines(true);
    setPipelinesError(null);
    try {
      const res = await fetch(
        `/api/workspace/${workspaceId}/integrations/hubspot/pipelines`,
      );
      const json = (await res.json()) as {
        ok: boolean;
        error?: string;
        pipelines?: HLPipelineOption[];
      };
      if (json.ok && json.pipelines) {
        setPipelines(json.pipelines);
      } else {
        setPipelinesError(json.error ?? "No se pudieron cargar los pipelines");
      }
    } catch {
      setPipelinesError("Error de red al cargar los pipelines");
    } finally {
      setLoadingPipelines(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    if (!isConnected || !propertiesReady) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: loadPipelines resets loading/error before each (re)fetch
    loadPipelines();
  }, [isConnected, propertiesReady, loadPipelines]);

  const selectedPipeline = pipelines.find((p) => p.id === pipelineId);
  const stages = selectedPipeline?.stages ?? [];

  function handlePipelineChange(nextPipelineId: string) {
    setPipelineId(nextPipelineId);
    const next = pipelines.find((p) => p.id === nextPipelineId);
    if (!next?.stages.some((s) => s.id === stageId)) {
      setStageId(next?.stages[0]?.id ?? "");
    }
  }

  async function put(body: unknown, okMessage: string) {
    setSaving(true);
    try {
      const res = await fetch(`/api/workspace/${workspaceId}/integrations`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (json.ok) {
        toast.success(okMessage);
        setTokenDirty(false);
        onSaved();
      } else {
        toast.error(json.error ?? "No se pudo guardar");
      }
    } catch {
      toast.error("Error de red al guardar");
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    try {
      const res = await fetch(
        `/api/workspace/${workspaceId}/integrations/hubspot/test`,
        { method: "POST" },
      );
      const json = (await res.json()) as {
        ok: boolean;
        error?: string;
        portalChanged?: boolean;
        requeued?: number;
      };
      if (json.ok) {
        toast.success(
          json.portalChanged
            ? "HubSpot conectado a otra cuenta. Los contactos se volverán a enlazar solos. Elige de nuevo el pipeline y la etapa de negocios: los anteriores eran de la otra cuenta."
            : json.requeued
              ? `HubSpot conectado. ${json.requeued} resumen(es) de conversaciones que esperaban vuelven a enviarse.`
              : "HubSpot conectado. Las propiedades del agente quedaron listas.",
        );
        // The server dropped the old account's pipeline and stage: so does the form.
        if (json.portalChanged) {
          setPipelineId("");
          setStageId("");
        }
        onSaved();
        void loadPipelines();
      } else {
        toast.error(json.error ?? "Error al probar la conexión");
      }
    } catch {
      toast.error("Error de red al probar la conexión");
    } finally {
      setTesting(false);
    }
  }

  return (
    <Section
      title="HubSpot (beta)"
      description="Conecta tu CRM con el token de una app privada. Sincroniza contactos, etiquetas, negocios y el resumen de cada conversación. Pruébalo primero con un portal de HubSpot de prueba."
    >
      <div className="grid gap-4">
        {blockedBy && (
          <p className="text-sm text-destructive" role="status">
            {crmBlockedMessage(blockedBy, "hubspot")}
          </p>
        )}

        <div className="space-y-2">
          <Label htmlFor="hs-token">Token de la app privada</Label>
          <Input
            id="hs-token"
            type="password"
            placeholder="pat-..."
            value={token}
            onChange={(e) => {
              setToken(e.target.value);
              setTokenDirty(true);
            }}
            autoComplete="off"
            disabled={!canEdit}
          />
          <p className="text-xs text-muted-foreground">
            HubSpot → Configuración → Integraciones → Apps privadas: crea una
            app con permisos de contactos, negocios, propiedades de contactos
            y comunicaciones, y copia su token.
          </p>
          {isConnected && !propertiesReady && (
            <p className="text-xs text-warning">
              Falta probar la conexión: ahí se validan la cuenta y las
              propiedades que usa el agente.
            </p>
          )}
        </div>

        <Separator />

        <div className="space-y-3">
          <div>
            <Label>Pipeline de negocios (modo setter)</Label>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Cuando un lead califica con la acción “Crear negocio en
              HubSpot”, se crea en este pipeline y etapa.
            </p>
          </div>

          {loadingPipelines ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              Cargando pipelines…
            </div>
          ) : pipelinesError ? (
            <div className="space-y-2">
              <p className="text-sm text-destructive">{pipelinesError}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadPipelines()}
              >
                Reintentar
              </Button>
            </div>
          ) : pipelines.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Guarda tu token y prueba la conexión; los pipelines aparecen
              acá.
            </p>
          ) : (
            <div className="grid gap-4">
              <div className="space-y-2">
                <Label htmlFor="hs-pipeline">Pipeline</Label>
                <select
                  id="hs-pipeline"
                  value={pipelineId}
                  onChange={(e) => handlePipelineChange(e.target.value)}
                  className={SELECT_CLASS}
                >
                  <option value="">— Selecciona un pipeline —</option>
                  {pipelines.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-2">
                <Label htmlFor="hs-stage">Etapa</Label>
                <select
                  id="hs-stage"
                  value={stageId}
                  onChange={(e) => setStageId(e.target.value)}
                  disabled={!selectedPipeline}
                  className={SELECT_CLASS}
                >
                  <option value="">— Selecciona una etapa —</option>
                  {stages.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleTest}
            disabled={!canEdit || !controls.canTest}
            aria-busy={testing}
          >
            {testing && (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
            )}
            Probar conexión
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() =>
              void put(
                hubSpotSaveBody({ token, tokenDirty, pipelineId, stageId }),
                "Configuración de HubSpot guardada.",
              )
            }
            disabled={!canEdit || !controls.canSave}
            aria-busy={saving}
            aria-describedby={!canEdit ? "hubspot-admin-only" : undefined}
          >
            {saving && (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
            )}
            Guardar
          </Button>
          {controls.showDisable && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void put(crmDisableBody("hubspot"), "HubSpot desactivado")}
              disabled={!canEdit || saving}
            >
              Desactivar
            </Button>
          )}
          {controls.testHint && (
            <p className="text-xs text-muted-foreground">{controls.testHint}</p>
          )}
        </div>
        {!canEdit && <AdminOnlyNote id="hubspot-admin-only" />}
      </div>
    </Section>
  );
}

// ─── Cal.com section ──────────────────────────────────────────────────────────

function CalDotComSection({
  workspaceId,
  initial,
  canEdit,
  onSaved,
}: {
  workspaceId: string;
  initial: IntegrationData | undefined;
  canEdit: boolean;
  onSaved: () => void;
}) {
  // The GET masks the stored key ("••••••"); the PUT keeps the stored one when
  // it comes back masked.
  const [apiKey, setApiKey] = useState(
    initial?.credentials?.calcom_api_key ?? "",
  );
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const connected = Boolean(initial?.enabled && initial?.credentials?.calcom_api_key);

  async function save(enabled: boolean) {
    setSaving(true);
    try {
      const res = await fetch(`/api/workspace/${workspaceId}/integrations`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "caldotcom",
          enabled,
          credentials: { calcom_api_key: apiKey },
        }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (json.ok) {
        toast.success(enabled ? "Configuración de Cal.com guardada" : "Cal.com desactivado");
        onSaved();
      } else {
        toast.error(json.error ?? "Error al guardar");
      }
    } catch {
      toast.error("Error de red al guardar");
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    try {
      const res = await fetch(
        `/api/workspace/${workspaceId}/integrations/calcom/test`,
        { method: "POST" },
      );
      const json = (await res.json()) as {
        ok: boolean;
        error?: string;
        eventTypeCount?: number;
      };
      if (json.ok) {
        toast.success(
          `Cal.com conectado — ${json.eventTypeCount ?? 0} tipos de evento`,
        );
      } else {
        toast.error(json.error ?? "Error al probar la conexión");
      }
    } catch {
      toast.error("Error de red al probar la conexión");
    } finally {
      setTesting(false);
    }
  }

  return (
    <Section
      title="Cal.com (beta)"
      description="Conecta tu cuenta de Cal.com con una API key para que el agente consulte horarios y agende, cancele o mueva citas. Las herramientas se activan en Configuración → Herramientas."
    >
      <div className="grid gap-4">
        <div className="space-y-2">
          <Label htmlFor="calcom-api-key">API Key</Label>
          <Input
            id="calcom-api-key"
            type="password"
            placeholder="cal_..."
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            autoComplete="off"
            disabled={!canEdit}
          />
          <p className="text-xs text-muted-foreground">
            Cal.com → Settings → Security → API Keys.
          </p>
        </div>

        <p className="text-xs text-muted-foreground">
          Las citas se ofrecen y se agendan en la zona horaria del negocio
          (Configuración → Negocio), la misma que usa el agente para hablar de
          fechas.
        </p>

        <div className="flex items-center gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleTest}
            disabled={testing || !connected}
            aria-busy={testing}
          >
            {testing && (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
            )}
            Probar conexión
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => save(true)}
            disabled={!canEdit || saving || !apiKey}
            aria-busy={saving}
            aria-describedby={!canEdit ? "calcom-admin-only" : undefined}
          >
            {saving && (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden />
            )}
            Guardar
          </Button>
          {connected && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => save(false)}
              disabled={!canEdit || saving}
            >
              Desactivar
            </Button>
          )}
        </div>
        {!canEdit && <AdminOnlyNote id="calcom-admin-only" />}
      </div>
    </Section>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

interface Props {
  workspaceId: string;
  /** The viewer's role in this workspace. */
  role: string;
  initialIntegrations: unknown[];
  /** The server can send the team's handoff emails (Resend configured). */
  teamEmailReady?: boolean;
  /** Provider whose form opens first: the one the user just connected (Zernio/Conecta). */
  initialProvider?: WhatsAppProviderId;
}

export function IntegrationsTab({
  workspaceId,
  role,
  initialIntegrations,
  teamEmailReady = false,
  initialProvider,
}: Props) {
  const [integrations, setIntegrations] = useState<IntegrationData[]>(
    initialIntegrations as IntegrationData[],
  );
  // Same split as the RLS policies: admins and managers read, admins write.
  const canRead = role === "admin" || role === "manager";
  const canEdit = role === "admin";

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/workspace/${workspaceId}/integrations`);
      const json = (await res.json()) as { integrations?: IntegrationData[] };
      if (json.integrations) setIntegrations(json.integrations);
    } catch {
      // Non-critical — stale data is fine after save
    }
  }, [workspaceId]);

  // The provider just connected opens its form once. The first save ends
  // that: the section remounts when the active provider changes, and from
  // then on it has to follow the active one, not the one connected earlier.
  const [firstProvider, setFirstProvider] = useState(initialProvider);
  const onWhatsAppSaved = useCallback(() => {
    setFirstProvider(undefined);
    void refresh();
  }, [refresh]);

  // Conecta's link is authorized in another tab: when the merchant comes
  // back, reload the saved rows (the callback has usually stored the account).
  const onReturn = useCallback(() => {
    void refresh();
  }, [refresh]);

  const ycloud = findIntegration(integrations, "ycloud");
  const kapso = findIntegration(integrations, "kapso");
  const conecta = findIntegration(integrations, "conecta");
  const zernio = findIntegration(integrations, "zernio");
  const openrouter = findIntegration(integrations, "openrouter");
  const highlevel = findIntegration(integrations, "highlevel");
  const hubspot = findIntegration(integrations, "hubspot");
  const caldotcom = findIntegration(integrations, "caldotcom");

  if (!canRead) {
    return (
      <p className="text-sm text-muted-foreground">
        Solo los administradores y managers del workspace pueden ver las
        integraciones.
      </p>
    );
  }

  return (
    <div className="space-y-6">
      <WhatsAppSection
        // Remount when the active provider changes so the form reloads it.
        key={`${ycloud?.enabled ?? "-"}:${kapso?.enabled ?? "-"}:${conecta?.enabled ?? "-"}:${zernio?.enabled ?? "-"}`}
        workspaceId={workspaceId}
        ycloud={ycloud}
        kapso={kapso}
        conecta={conecta}
        zernio={zernio}
        canEdit={canEdit}
        onSaved={onWhatsAppSaved}
        onReturn={onReturn}
        teamEmailReady={teamEmailReady}
        initialProvider={firstProvider}
      />
      <Separator />
      <OpenRouterSection
        workspaceId={workspaceId}
        initial={openrouter}
        canEdit={canEdit}
        onSaved={refresh}
      />
      <Separator />
      <HighLevelSection
        workspaceId={workspaceId}
        initial={highlevel}
        canEdit={canEdit}
        blockedBy={crmBlockedBy(integrations, "highlevel")}
        onSaved={refresh}
      />
      <Separator />
      <HubSpotSection
        workspaceId={workspaceId}
        initial={hubspot}
        blockedBy={crmBlockedBy(integrations, "hubspot")}
        canEdit={canEdit}
        onSaved={refresh}
      />
      <Separator />
      <CalDotComSection
        workspaceId={workspaceId}
        initial={caldotcom}
        canEdit={canEdit}
        onSaved={refresh}
      />
    </div>
  );
}
