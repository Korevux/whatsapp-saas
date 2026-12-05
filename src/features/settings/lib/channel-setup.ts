// Reglas del formulario de Configuración → Integraciones para conectar un
// canal (YCloud, Kapso, Conecta, Zernio). Lógica pura: la pantalla pinta lo
// que estas funciones deciden, y las pruebas lo fijan sin navegador.
//
// El orden real de la primera conexión de Conecta y Zernio es:
// llaves → Guardar → Enlace / Conectar → Probar. Antes la pantalla prometía
// lo contrario (hallazgos U2 y U3 de la auditoría del 2026-12-04):
//   - «Generar enlace» y «Conectar» se habilitaban sin guardar, pero el
//     retorno del proveedor necesita la fila ya guardada;
//   - Conecta pedía a mano el Webhook Signing Secret para poder guardar,
//     cuando el servidor lo consigue solo al activar;
//   - Guardar exigía el Account ID, que justamente se consigue después.

import { joinSpanish, singularOrPlural } from "@/shared/lib/spanish-list";

export type ChannelProviderId = "ycloud" | "kapso" | "conecta" | "zernio";

/** Los proveedores que se conectan en dos pasos (guardar, luego conectar). */
export type TwoStepProvider = "conecta" | "zernio";

function isTwoStep(provider: ChannelProviderId): provider is TwoStepProvider {
  return provider === "conecta" || provider === "zernio";
}

/**
 * Qué conversaciones conecta cada proveedor, en una línea bajo el selector.
 * El selector vive en la sección «WhatsApp», así que sin esta línea Zernio
 * parece una opción más de WhatsApp cuando es la única que no lo es.
 */
export const CHANNEL_PURPOSE: Record<ChannelProviderId, string> = {
  ycloud: "YCloud: tu WhatsApp.",
  kapso: "Kapso: tu WhatsApp.",
  conecta: "Conecta: tu WhatsApp con factura en Bs.",
  zernio:
    "Zernio: mensajes privados de Instagram y Facebook (no es para WhatsApp).",
};

export interface ChannelForm {
  provider: ChannelProviderId;
  /** Ya hay una fila guardada de este proveedor (con sus llaves). */
  saved: boolean;
  /** La fila guardada es hoy el canal activo del workspace. */
  active: boolean;
  apiKey: string;
  orgKey: string;
  clientId: string;
  secret: string;
  accountId: string;
  phone: string;
  phoneNumberId: string;
}

const present = (value: string) => value.trim() !== "";

function lacking(...pairs: Array<[string, string]>): string[] {
  return pairs.filter(([value]) => !present(value)).map(([, what]) => what);
}

/** Lo que falta para poder GUARDAR: bloquea el botón «Guardar». */
export function missingToSave(form: ChannelForm): string[] {
  switch (form.provider) {
    case "ycloud":
      return lacking(
        [form.apiKey, "la API Key"],
        [form.secret, "el Webhook Signing Secret"],
        [form.phone, "el número de WhatsApp"],
      );
    case "kapso":
      return lacking(
        [form.apiKey, "la API Key"],
        [form.secret, "el Webhook Signing Secret"],
        [form.phoneNumberId, "el Phone Number ID"],
      );
    // Conecta: el Webhook Signing Secret no hace falta escribirlo (lo
    // consigue el servidor al activar) ni el Account ID (viene de la conexión).
    case "conecta":
      return lacking([form.orgKey, "la Organization Key"], [form.clientId, "el Client ID"]);
    case "zernio":
      return lacking([form.apiKey, "la API Key"]);
  }
}

/**
 * Lo que falta para que el canal quede ACTIVO al guardar. En Conecta y
 * Zernio no bloquea el guardado: se guardan desactivados hasta tenerlo.
 *
 * El Webhook Signing Secret no cuenta: el servidor lo consigue solo al
 * activar (registra el webhook en Conecta o en Zernio). Solo hace falta si
 * alguien prefiere pegarlo a mano.
 */
export function missingToActivate(form: ChannelForm): string[] {
  switch (form.provider) {
    case "conecta":
    case "zernio":
      return lacking([form.accountId, "el Account ID"]);
    default:
      return missingToSave(form);
  }
}

/**
 * El `enabled` que va en el guardado. YCloud y Kapso siempre se guardan
 * activos (como hasta ahora). Conecta y Zernio se guardan desactivados
 * mientras falte algo para activarlos —así la llave queda guardada y se
 * puede conectar la cuenta—; si ya eran el canal activo se mantienen activos
 * (el servidor responde con un error claro si falta algo, en vez de apagar
 * el canal sin avisar).
 */
export function savesEnabled(form: ChannelForm): boolean {
  if (!isTwoStep(form.provider)) return true;
  return form.active || missingToActivate(form).length === 0;
}

/** Conecta / Zernio: el enlace o la conexión solo se empiezan con la integración ya guardada. */
export function canStartConnect(form: ChannelForm): boolean {
  return isTwoStep(form.provider) ? form.saved : false;
}

/** «Probar conexión»: Conecta y Zernio prueban contra lo guardado; los demás, con lo escrito. */
export function canTestChannel(form: ChannelForm): boolean {
  return isTwoStep(form.provider) ? form.saved : true;
}

/** «Para guardar Conecta falta la Organization Key.» / «… faltan A y B.» */
export function missingMessage(
  action: "guardar" | "activar",
  label: string,
  missing: readonly string[],
): string | null {
  if (missing.length === 0) return null;
  const verb = singularOrPlural(missing.length, "falta", "faltan");
  return `Para ${action} ${label} ${verb} ${joinSpanish(missing)}.`;
}

/** Lo que queda por hacer después de guardar desactivado, dicho con el nombre del botón real. */
const NEXT_STEP: Record<TwoStepProvider, string> = {
  conecta: "Genera el enlace de conexión y vuelve a guardar para activarlo.",
  zernio: "Conecta Instagram o Facebook y vuelve a guardar para activarlo.",
};

/** El aviso al guardar: dice si quedó activo o desactivado, y qué sigue. */
export function savedMessage(form: ChannelForm, label: string): string {
  if (savesEnabled(form)) return `Configuración de ${label} guardada`;
  const next = form.provider === "conecta" ? NEXT_STEP.conecta : NEXT_STEP.zernio;
  return `Configuración de ${label} guardada (desactivada). ${next}`;
}

/**
 * La nota bajo el formulario cuando falta algo para activar. En Conecta y
 * Zernio aclara que se puede guardar igual (queda desactivado).
 */
export function activationNote(form: ChannelForm, label: string): string | null {
  const what = missingMessage("activar", label, missingToActivate(form));
  if (!what) return null;
  if (savesEnabled(form)) return what;
  return `${what} Puedes guardar ya: se queda desactivado hasta que lo tengas.`;
}

/**
 * Solo un canal puede estar activo a la vez (WhatsApp con YCloud, Kapso o
 * Conecta, o Instagram/Facebook con Zernio). Al activar uno, el otro se
 * apaga. Este guardado en cambio no apaga nada cuando guarda desactivado.
 */
export function switchNote(
  form: ChannelForm,
  label: string,
  activeLabel: string,
): string | null {
  if (!savesEnabled(form)) {
    return `Solo un canal puede estar activo a la vez. Este guardado no apaga ${activeLabel}: ${label} queda guardado desactivado hasta que lo actives.`;
  }
  return (
    `Al guardar, este workspace deja de usar ${activeLabel} y pasa a ${label}. ` +
    `La configuración de ${activeLabel} queda guardada por si vuelves, y sus webhooks dejan de aceptarse: ` +
    `los mensajes que ya envió dejan de actualizar su estado (entregado, leído), ` +
    `y una respuesta que la IA esté preparando en ese momento sale por ${label}. ` +
    `Prueba la conexión antes de guardar.`
  );
}

/** El paso que sigue debajo del botón de conectar. */
export function connectHint(form: ChannelForm): string {
  if (!form.saved) {
    return form.provider === "conecta"
      ? "Guarda primero la Organization Key y el Client ID; después generas el enlace."
      : "Escribe la API Key y guarda primero; después conectas la cuenta.";
  }
  return form.provider === "conecta"
    ? "El dueño del negocio abre el enlace con su WhatsApp Business y autoriza el número. Al volver aquí, el Account ID se rellena solo."
    : "El dueño del negocio autoriza en la pantalla de Instagram o Facebook y la cuenta queda conectada.";
}

/**
 * Qué hacer con la Webhook URL. Con Conecta y Zernio no hay que pegarla a
 * mano: el servidor la registra solo (al guardar el número conectado en
 * Conecta, al activar la cuenta en Zernio).
 */
export function webhookHint(provider: ChannelProviderId, label: string): string {
  switch (provider) {
    case "conecta":
      return "Con Conecta no hace falta pegarla: la registramos sola al guardar el número ya conectado.";
    case "zernio":
      return "Con Zernio no hace falta pegarla: la registramos sola al activar la cuenta conectada.";
    default:
      return `Pega esta URL en la configuración de webhooks de ${label}.`;
  }
}

export interface ConnectedAccount {
  accountId: string;
  username?: string | null;
  phoneNumber?: string | null;
  displayName?: string | null;
}

/** Lo que una persona reconoce —«@tienda», el número o el nombre—; nunca el id interno. */
export function describeConnectedAccount(account: ConnectedAccount): string {
  const username = (account.username ?? "").trim().replace(/^@/, "");
  if (username) return `@${username}`;
  const phone = (account.phoneNumber ?? "").trim();
  if (phone) return phone;
  const name = (account.displayName ?? "").trim();
  if (name) return name;
  return "la cuenta conectada";
}

/**
 * Un enlace que viene del servidor (a su vez del proveedor) solo se muestra
 * como botón «Abrir» si es una dirección web normal: nunca `javascript:`.
 */
export function safeLinkUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}
