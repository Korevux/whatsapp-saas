import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

/**
 * Mientras HubSpot no tenga agenda propia, desactivar HighLevel también apaga el agendamiento de citas. No es obvio del botón
 * "Desactivar", así que se avisa ANTES de ejecutarlo.
 *
 * El proyecto no tiene runner de componentes (node --test, sin jsdom), así que igual que
 * crm-panel.test.ts el contrato se afirma sobre el fuente: es lo único que se pone rojo si
 * alguien saca el aviso o lo mueve después del PUT.
 */
const source = readFileSync(new URL("./integrations-tab.tsx", import.meta.url), "utf8");

// La lógica vive en ../lib/channel-setup.ts (con sus pruebas); estos afirman
// que la pantalla la usa de verdad y que los textos falsos no vuelven.

test("ya no está la nota falsa «se guardan pero aún no envían», y la sección explica que solo un canal está activo", () => {
  assert.doesNotMatch(source, /aún no envían|en construcción/);
  assert.match(source, /Solo un canal puede estar activo a la vez/);
});

test("bajo el selector se dice qué conversaciones conecta la opción elegida: Zernio no es WhatsApp", () => {
  // El texto viene de la lógica compartida (con sus pruebas) y se pinta justo
  // después del selector, antes del aviso de cambio de canal.
  assert.match(source, /\{CHANNEL_PURPOSE\[selected\]\}/);
  const selector = source.indexOf("<WhatsAppProviderPicker");
  const proposito = source.indexOf("{CHANNEL_PURPOSE[selected]}");
  const aviso = source.indexOf("switchNote(form, label");
  assert.ok(selector !== -1 && proposito > selector, "va después del selector");
  assert.ok(proposito < aviso, "va antes del aviso de cambio de canal");
});

test("los botones de Enlace y Conectar se habilitan con la regla compartida, con «cargando» y solo para administradores", () => {
  for (const fragment of [
    "disabled={!canEdit || connectingConecta || !canStartConnect(form)}",
    "disabled={!canEdit || connecting !== null || !canStartConnect(form)}",
    "aria-busy={connectingConecta}",
    "aria-busy={connecting === \"instagram\"}",
    "aria-busy={connecting === \"facebook\"}",
  ]) {
    const count = source.split(fragment).length - 1;
    assert.ok(count > 0, `falta en la pantalla: ${fragment}`);
  }
  // Zernio tiene dos botones de conectar.
  assert.equal(source.split("disabled={!canEdit || connecting !== null || !canStartConnect(form)}").length - 1, 2);
});

test("«Probar conexión» también sigue la regla, y guardar desactivado manda el enabled que toca", () => {
  assert.match(source, /disabled=\{testing \|\| !canTestChannel\(form\)\}/);
  assert.equal(source.split("enabled: willActivate,").length - 1, 2, "Conecta y Zernio");
});

test("el enlace de Conecta se muestra en pantalla con Abrir y Copiar, no en una ventana que el navegador bloquea", () => {
  const start = source.indexOf("async function handleConnectConecta()");
  const end = source.indexOf("async function handleConnect(", start);
  const handler = source.slice(start, end);
  assert.ok(start !== -1 && end !== -1, "no encontré handleConnectConecta");
  assert.doesNotMatch(handler, /window\.open\(/);
  assert.match(handler, /safeLinkUrl\(json\.url\)/, "el enlace se valida antes de mostrarse");

  assert.match(source, /<a href=\{cnLink\.url\} target="_blank" rel="noopener noreferrer">/);
  assert.match(source, /aria-label="Copiar enlace de conexión"/);
  assert.match(source, /Ábrelo con la cuenta de WhatsApp Business del negocio/);
});

test("al volver del enlace de Conecta se recargan las filas guardadas", () => {
  assert.match(source, /addEventListener\("visibilitychange", onVisible\)/);
  assert.match(source, /onReturn=\{onReturn\}/);
});

test("las cuentas se nombran con @usuario o el número, nunca con el id crudo", () => {
  assert.match(source, /describeConnectedAccount\(json\.accounts\[0\]\)/);
  assert.match(source, /describeConnectedAccount\(account\)/);
  assert.doesNotMatch(source, /json\.accounts\[0\]\.accountId/);
});

test("los avisos de las integraciones ya no usan el ámbar de bajo contraste", () => {
  assert.doesNotMatch(source, /text-amber-500/);
});

test("Zernio: el secreto del webhook sale solo al activar, y la Webhook URL que se muestra es la que registra el servidor", () => {
  assert.match(source, /\(opcional\) se consigue sola al activar/);
  // (CRLF o LF entre el «?» y la dirección.)
  assert.match(source, /\?\s+"\/api\/webhooks\/zernio"/);
});

test("desactivar HighLevel avisa del impacto en el agendamiento ANTES de mandar el PUT", () => {
  const start = source.indexOf("async function handleDisable()");
  assert.notEqual(start, -1, "no encontré handleDisable en integrations-tab.tsx");
  const putCall = source.indexOf("crmDisableBody(\"highlevel\")", start);
  assert.notEqual(putCall, -1, "no encontré el PUT de desactivar HighLevel");
  const before = source.slice(start, putCall);

  assert.ok(before.includes("window.confirm("), "falta el confirm antes del PUT");
  assert.match(before, /agend/i, "el aviso tiene que mencionar el agendamiento");
  assert.ok(before.includes("return;"), "sin confirmar, no debe seguir hacia el PUT");
});
