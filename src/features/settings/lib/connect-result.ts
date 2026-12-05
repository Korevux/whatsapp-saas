// El resultado de "conectar mi cuenta" con Zernio o Conecta llega en la
// dirección de vuelta: /settings?zernio=connected (o error, no_row, expired),
// y lo mismo con ?conecta=. Hasta ahora nadie lo leía: se caía en la pestaña
// «Agentes» y un error pasaba en silencio (hallazgo U4 de la auditoría).

export const CONNECT_PROVIDERS = ["zernio", "conecta"] as const;
export type ConnectProvider = (typeof CONNECT_PROVIDERS)[number];

export const CONNECT_STATUSES = ["connected", "error", "no_row", "expired"] as const;
export type ConnectStatus = (typeof CONNECT_STATUSES)[number];

export interface ConnectResult {
  provider: ConnectProvider;
  status: ConnectStatus;
}

type Query = Record<string, string | string[] | undefined>;

const PROVIDER_LABEL: Record<ConnectProvider, string> = {
  zernio: "Zernio",
  conecta: "Conecta",
};

/** Cómo se vuelve a empezar en cada proveedor (el botón que lanza el flujo). */
const RETRY_HINT: Record<ConnectProvider, string> = {
  zernio: "Vuelve a pulsar «Conectar Instagram» o «Conectar Facebook».",
  conecta: "Vuelve a pulsar «Generar enlace de conexión».",
};

/** Lo que ya quedó guardado cuando la conexión termina bien. */
const CONNECTED: Record<ConnectProvider, string> = {
  zernio: "La cuenta de Instagram o Facebook quedó conectada y rellené el Account ID.",
  conecta: "El número de WhatsApp quedó conectado y rellené el Account ID.",
};

/**
 * Lee el `?zernio=` / `?conecta=` de la dirección. Cualquier otro valor (o
 * uno repetido) se ignora: es `null` y Configuración se abre como siempre.
 */
export function parseConnectResult(query: Query): ConnectResult | null {
  for (const provider of CONNECT_PROVIDERS) {
    const raw = query[provider];
    if (typeof raw !== "string") continue;
    if ((CONNECT_STATUSES as readonly string[]).includes(raw)) {
      return { provider, status: raw as ConnectStatus };
    }
  }
  return null;
}

export type ConnectTone = "success" | "warning" | "error";

/**
 * El aviso que ve el usuario en Configuración → Integraciones, en español
 * simple y sin tecnicismos: qué pasó y qué tiene que hacer ahora.
 */
export function connectResultMessage(result: ConnectResult): {
  tone: ConnectTone;
  text: string;
} {
  const name = PROVIDER_LABEL[result.provider];
  switch (result.status) {
    case "connected":
      return {
        tone: "success",
        text: `${CONNECTED[result.provider]} Revisa los datos y pulsa «Guardar».`,
      };
    case "no_row":
      return {
        tone: "warning",
        text: `Todavía no hay nada guardado de ${name}. Escribe sus llaves y pulsa «Guardar» primero; después ya puedes conectar la cuenta.`,
      };
    case "expired":
      return {
        tone: "error",
        text: `${name} no terminó la conexión: pasaron más de 10 minutos o se abrió desde otro navegador o cuenta. ${RETRY_HINT[result.provider]}`,
      };
    case "error":
      return {
        tone: "error",
        text: `${name} no terminó la conexión. Revisa las llaves de ${name} y vuelve a intentarlo. ${RETRY_HINT[result.provider]}`,
      };
  }
}
