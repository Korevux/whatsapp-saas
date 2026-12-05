// Provider-neutral send surface. dispatch.ts (the SEC-04 single exit point)
// asks for a sender for the workspace's active WhatsApp integration and never
// names a provider: YCloud addresses the sender by its E.164 number, Kapso by
// Meta's phone_number_id in the request path.

import * as ycloud from "./ycloud-client";
import * as kapso from "./kapso-client";
import * as zernio from "./zernio-client";
import * as conecta from "./conecta-client";
import {
  WHATSAPP_PROVIDER_LABELS,
  whatsappApiKey,
  type WhatsAppProvider,
} from "./whatsapp-provider";

/** FLAT parameters per component (both providers take Meta's shape). */
export type TemplateComponents = NonNullable<ycloud.TemplateParams["components"]>;

export interface SendResult {
  /** WhatsApp message id — synchronous on Kapso, may arrive later on YCloud */
  wamid?: string;
  /** The provider's own message id (YCloud only), for status reconciliation */
  providerMessageId?: string;
  /** The provider's own thread id, when it has one and echoes it back (Zernio). */
  providerConversationId?: string | null;
}

export interface SendContext {
  /**
   * The provider's own thread id for this conversation (Zernio's
   * conversationId). On Instagram and Facebook the contact opens the
   * conversation and the answer goes inside it, so a provider like Zernio
   * cannot address a recipient by id the way WhatsApp does.
   */
  providerConversationId?: string | null;
}

export interface WhatsAppSender {
  provider: WhatsAppProvider;
  label: string;
  /** False for a missing/"placeholder" key: dev mode, nothing is sent. */
  live: boolean;
  /**
   * True for a provider that answers inside the provider's own thread: it
   * needs `context.providerConversationId` to send.
   */
  needsProviderThread?: boolean;
  sendText(to: string, body: string, context?: SendContext): Promise<SendResult>;
  sendTemplate(params: {
    to: string;
    templateName: string;
    language?: string;
    components?: TemplateComponents;
  }): Promise<SendResult>;
}

/**
 * A setting the workspace is missing, named in Spanish for the team. dispatch
 * shows this message as is: unlike a provider error, it carries no remote text.
 */
export class WhatsAppConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WhatsAppConfigError";
  }
}

/**
 * Without the id it sends from, the provider API answers with an opaque error
 * (Kapso even gets an empty path segment). Name the missing setting instead:
 * dispatch stores this message on the failed outbound, where the team sees it.
 */
function requireSenderId(value: string, what: string, label: string): string {
  if (!value.trim()) {
    throw new WhatsAppConfigError(
      `Falta ${what} de ${label}: complétalo en Configuración → Integraciones → WhatsApp`,
    );
  }
  return value;
}

export function whatsappSender(
  provider: WhatsAppProvider,
  credentials: Record<string, unknown>,
  config: Record<string, unknown>,
): WhatsAppSender {
  const apiKey = whatsappApiKey(provider, credentials);
  const live = Boolean(apiKey && apiKey !== "placeholder");
  const label = WHATSAPP_PROVIDER_LABELS[provider];

  // Conecta (Fase 3): sends WhatsApp through Tecnolink's API — Meta-shaped
  // messages, mandatory Idempotency-Key per send, account id in the path.
  if (provider === "conecta") {
    const orgKey = (credentials.conecta_org_key as string) ?? "";
    const clientId = (credentials.conecta_client_id as string) ?? "";
    const auth = () => {
      if (!orgKey.trim() || !clientId.trim()) {
        throw new WhatsAppConfigError(
          `Faltan la Organization Key o el Client ID de ${label}: complétalos en Configuración → Integraciones → WhatsApp`,
        );
      }
      return { orgKey, clientId };
    };
    const configuredAccount = (config.conecta_account_id as string) ?? "";
    const accountId = () =>
      requireSenderId(configuredAccount, "el Account ID", label);
    return {
      provider,
      label,
      live,
      async sendText(to, body) {
        const sent = await conecta.sendText({
          auth: auth(),
          accountId: accountId(),
          to,
          body,
        });
        // Conecta's message id is what message.status comes back keyed by.
        return { wamid: sent.messageId };
      },
      async sendTemplate({ to, templateName, language, components }) {
        const sent = await conecta.sendTemplate({
          auth: auth(),
          accountId: accountId(),
          to,
          templateName,
          language,
          components,
        });
        return { wamid: sent.messageId };
      },
    };
  }

  if (provider === "zernio") {
    const configuredAccount = (config.zernio_account_id as string) ?? "";
    const accountId = () =>
      requireSenderId(configuredAccount, "el Account ID", label);
    return {
      provider,
      label,
      live,
      needsProviderThread: true,
      async sendText(_to, body, context) {
        // Zernio answers inside the conversation the contact opened
        // (POST /v1/inbox/conversations/{id}/messages). Opening one by
        // recipient is not offered on Instagram/Facebook, so without the
        // thread there is nowhere to send — and the contact has to write first.
        const conversationId = context?.providerConversationId?.trim();
        if (!conversationId) {
          throw new WhatsAppConfigError(
            `${label} responde dentro de la conversación que abre el contacto, y este contacto todavía no tiene ninguna: en Instagram y Facebook el cliente escribe primero.`,
          );
        }
        const sent = await zernio.sendText({
          apiKey,
          accountId: accountId(),
          conversationId,
          body,
        });
        // Zernio's messageId is the platform id that message.sent/delivered/
        // read come back keyed by (message.platformMessageId) — store it
        // where Kapso would store the wamid.
        return {
          wamid: sent.messageId,
          providerConversationId: sent.conversationId,
        };
      },
      async sendTemplate() {
        // Instagram/Facebook DMs have no template system — Meta's 24 h
        // window applies instead (the contact must have written first).
        throw new WhatsAppConfigError(
          `${label} no usa plantillas: en Instagram/Facebook solo se puede escribir dentro de la ventana de 24 h después de que el contacto escribió. Responde desde el inbox.`,
        );
      },
    };
  }

  if (provider === "kapso") {
    const configured = (config.phone_number_id as string | undefined) ?? "";
    const phoneNumberId = () =>
      requireSenderId(configured, "el Phone Number ID", label);
    return {
      provider,
      label,
      live,
      async sendText(to, body) {
        const sent = await kapso.sendText({
          apiKey,
          phoneNumberId: phoneNumberId(),
          to,
          body,
        });
        return { wamid: sent.wamid || undefined };
      },
      async sendTemplate({ to, templateName, language, components }) {
        const sent = await kapso.sendTemplate({
          apiKey,
          phoneNumberId: phoneNumberId(),
          to,
          templateName,
          language,
          components,
        });
        return { wamid: sent.wamid || undefined };
      },
    };
  }

  const configured = (config.phone_number as string | undefined) ?? "";
  const from = () => requireSenderId(configured, "el número de WhatsApp", label);
  return {
    provider,
    label,
    live,
    async sendText(to, body) {
      const sent = await ycloud.sendText({ apiKey, from: from(), to, body });
      return {
        wamid: sent.wamid || undefined,
        providerMessageId: sent.id || undefined,
      };
    },
    async sendTemplate({ to, templateName, language, components }) {
      const sent = await ycloud.sendTemplate({
        apiKey,
        from: from(),
        to,
        templateName,
        language,
        components,
      });
      return {
        wamid: sent.wamid || undefined,
        providerMessageId: sent.id || undefined,
      };
    },
  };
}
