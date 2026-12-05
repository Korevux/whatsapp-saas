import assert from "node:assert/strict";
import { test } from "node:test";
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
} from "./channel-setup.ts";

// El formulario lleno por completo; cada test vacía lo que le interesa.
const full = (provider: ChannelForm["provider"]): ChannelForm => ({
  provider,
  saved: true,
  active: false,
  apiKey: "sk_llave",
  orgKey: "ck_org_llave",
  clientId: "cli_llave",
  secret: "whsec_llave",
  accountId: "acc_1",
  phone: "+584120000000",
  phoneNumberId: "1234567890",
});

test("Conecta: para guardar solo hacen falta las dos llaves (ni el secreto ni el Account ID)", () => {
  const form = { ...full("conecta"), secret: "", accountId: "" };
  assert.deepEqual(missingToSave(form), []);
  assert.deepEqual(missingToActivate(form), ["el Account ID"]);

  assert.deepEqual(missingToSave({ ...form, orgKey: "", clientId: "" }), [
    "la Organization Key",
    "el Client ID",
  ]);
});

test("Zernio: para guardar solo hace falta la API Key; para activar, el secreto y el Account ID", () => {
  const form = { ...full("zernio"), secret: "", accountId: "" };
  assert.deepEqual(missingToSave(form), []);
  assert.deepEqual(missingToActivate(form), ["el Webhook Signing Secret", "el Account ID"]);

  assert.deepEqual(missingToSave({ ...form, apiKey: "  " }), ["la API Key"]);
});

test("YCloud y Kapso no cambian: sin todo no se guarda", () => {
  const yc = { ...full("ycloud"), secret: "", phone: "" };
  assert.deepEqual(missingToSave(yc), ["el Webhook Signing Secret", "el número de WhatsApp"]);
  assert.deepEqual(missingToActivate(yc), missingToSave(yc));

  const kp = { ...full("kapso"), apiKey: "", phoneNumberId: "" };
  assert.deepEqual(missingToSave(kp), ["la API Key", "el Phone Number ID"]);
  assert.equal(savesEnabled(kp), true, "estos dos siempre se guardan activos: los valida el servidor");
});

test("la máscara «••••••» cuenta como valor guardado", () => {
  const form = { ...full("conecta"), orgKey: "••••••", clientId: "••••••" };
  assert.deepEqual(missingToSave(form), []);
});

test("Conecta y Zernio: el primer guardado (sin Account ID) va desactivado; con todo, activo", () => {
  assert.equal(savesEnabled(full("conecta")), true);
  assert.equal(savesEnabled(full("zernio")), true);

  const firstConecta = { ...full("conecta"), accountId: "" };
  assert.equal(savesEnabled(firstConecta), false);
  assert.equal(savesEnabled({ ...full("zernio"), accountId: "" }), false);
  assert.equal(savesEnabled({ ...full("zernio"), secret: "" }), false, "sin secreto Zernio no puede activarse");
});

test("si ya es el canal activo, se mantiene activo aunque el formulario haya perdido un dato", () => {
  // El servidor responde con un error claro: nunca se apaga el canal sin avisar.
  const active = { ...full("conecta"), active: true, accountId: "" };
  assert.equal(savesEnabled(active), true);
});

test("enlace y conectar solo con la integración guardada; Probar también en Conecta y Zernio", () => {
  const conecta = full("conecta");
  assert.equal(canStartConnect({ ...conecta, saved: false }), false);
  assert.equal(canStartConnect(conecta), true);
  assert.equal(canTestChannel({ ...conecta, saved: false }), false);
  assert.equal(canTestChannel(conecta), true);

  const zernio = full("zernio");
  assert.equal(canStartConnect({ ...zernio, saved: false }), false);
  assert.equal(canTestChannel({ ...zernio, saved: false }), false);

  // YCloud y Kapso se prueban con lo escrito, guardado o no (como hasta ahora).
  assert.equal(canTestChannel({ ...full("kapso"), saved: false }), true);
  assert.equal(canStartConnect({ ...full("kapso"), saved: true }), false, "no tienen botón de conectar");
});

test("los mensajes concuerdan: «falta» con uno y «faltan» con varios, y unen con «y»", () => {
  assert.equal(missingMessage("guardar", "Conecta", []), null);
  assert.equal(
    missingMessage("guardar", "Conecta", ["la Organization Key"]),
    "Para guardar Conecta falta la Organization Key.",
  );
  assert.equal(
    missingMessage("guardar", "Conecta", ["la Organization Key", "el Client ID"]),
    "Para guardar Conecta faltan la Organization Key y el Client ID.",
  );
  assert.equal(
    missingMessage("activar", "Zernio", ["el Webhook Signing Secret", "el Account ID"]),
    "Para activar Zernio faltan el Webhook Signing Secret y el Account ID.",
  );
});

test("al guardar desactivado, el aviso lo dice y nombra el botón que sigue", () => {
  const conecta = { ...full("conecta"), accountId: "" };
  const msg = savedMessage(conecta, "Conecta");
  assert.match(msg, /guardada \(desactivada\)/);
  assert.match(msg, /Genera el enlace de conexión/);

  const zernio = { ...full("zernio"), accountId: "" };
  assert.match(savedMessage(zernio, "Zernio"), /Conecta Instagram o Facebook/);

  assert.equal(savedMessage(full("zernio"), "Zernio"), "Configuración de Zernio guardada");
  assert.equal(savedMessage(full("ycloud"), "YCloud"), "Configuración de YCloud guardada");
});

test("la nota de activación: en Conecta/Zernio aclara que se puede guardar igual", () => {
  const first = { ...full("zernio"), secret: "", accountId: "" };
  assert.equal(
    activationNote(first, "Zernio"),
    "Para activar Zernio faltan el Webhook Signing Secret y el Account ID. Puedes guardar ya: se queda desactivado hasta que lo tengas.",
  );
  assert.equal(activationNote(full("zernio"), "Zernio"), null);

  // Ya activo y con un dato vacío: no promete que se puede guardar.
  const broken = { ...full("conecta"), active: true, accountId: "" };
  assert.equal(activationNote(broken, "Conecta"), "Para activar Conecta falta el Account ID.");
});

test("solo un canal activo: guardar desactivado no apaga el otro; activar sí", () => {
  const first = { ...full("conecta"), accountId: "" };
  const soft = switchNote(first, "Conecta", "Kapso");
  assert.match(soft ?? "", /Solo un canal puede estar activo a la vez/);
  assert.match(soft ?? "", /no apaga Kapso/);

  const hard = switchNote(full("conecta"), "Conecta", "Kapso");
  assert.match(hard ?? "", /deja de usar Kapso y pasa a Conecta/);
  assert.match(hard ?? "", /Prueba la conexión antes de guardar/);
});

test("la ayuda bajo el botón sigue el orden real: guardar primero, conectar después", () => {
  const conecta = full("conecta");
  assert.match(connectHint({ ...conecta, saved: false }), /Guarda primero/);
  assert.match(connectHint(conecta), /el Account ID se rellena solo/);

  const zernio = full("zernio");
  assert.match(connectHint({ ...zernio, saved: false }), /guarda primero/i);
  assert.match(connectHint(zernio), /Instagram o Facebook/);
});

test("las cuentas se nombran como las reconoce una persona: @usuario, número o nombre, nunca el id", () => {
  assert.equal(describeConnectedAccount({ accountId: "acc_9", username: "tienda.oficial" }), "@tienda.oficial");
  assert.equal(describeConnectedAccount({ accountId: "acc_9", username: "@tienda" }), "@tienda");
  assert.equal(describeConnectedAccount({ accountId: "acc_9", username: "", phoneNumber: "+584120000000" }), "+584120000000");
  assert.equal(describeConnectedAccount({ accountId: "acc_9", displayName: "Mi negocio" }), "Mi negocio");
  assert.equal(describeConnectedAccount({ accountId: "acc_9" }), "la cuenta conectada");
});

test("la Webhook URL: con Conecta se registra sola; con los demás se pega a mano", () => {
  assert.match(webhookHint("conecta", "Conecta"), /no hace falta pegarla/);
  assert.equal(webhookHint("zernio", "Zernio"), "Pega esta URL en la configuración de webhooks de Zernio.");
  assert.equal(webhookHint("kapso", "Kapso"), "Pega esta URL en la configuración de webhooks de Kapso.");
  assert.equal(webhookHint("ycloud", "YCloud"), "Pega esta URL en la configuración de webhooks de YCloud.");
});

test("el enlace de conexión solo se abre si es una dirección web normal", () => {
  assert.equal(safeLinkUrl("https://conecta.tecnolink.net/link/abc"), "https://conecta.tecnolink.net/link/abc");
  assert.equal(safeLinkUrl("http://localhost:3000/link/abc"), "http://localhost:3000/link/abc");
  assert.equal(safeLinkUrl("javascript:alert(1)"), null);
  assert.equal(safeLinkUrl("data:text/html,hola"), null);
  assert.equal(safeLinkUrl("no es una dirección"), null);
  assert.equal(safeLinkUrl(undefined), null);
});

test("cada proveedor dice qué conversaciones conecta: Zernio es Instagram y Facebook, el resto WhatsApp", () => {
  for (const provider of ["ycloud", "kapso", "conecta"] as const) {
    assert.match(CHANNEL_PURPOSE[provider], /WhatsApp/);
    assert.doesNotMatch(CHANNEL_PURPOSE[provider], /Instagram|Facebook/);
  }
  assert.match(CHANNEL_PURPOSE.zernio, /Instagram y Facebook/);
  assert.match(CHANNEL_PURPOSE.zernio, /no es para WhatsApp/);

  // Empieza con el nombre que se ve en el selector, para unir la frase con la opción tocada.
  const etiqueta: Record<ChannelForm["provider"], string> = {
    ycloud: "YCloud",
    kapso: "Kapso",
    conecta: "Conecta",
    zernio: "Zernio",
  };
  for (const provider of Object.keys(etiqueta) as Array<ChannelForm["provider"]>) {
    assert.ok(CHANNEL_PURPOSE[provider].startsWith(`${etiqueta[provider]}: `), provider);
  }
});
