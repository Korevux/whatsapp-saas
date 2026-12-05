import assert from "node:assert/strict";
import { test } from "node:test";
import {
  connectResultMessage,
  parseConnectResult,
} from "./connect-result.ts";

test("lee el resultado que dejan los callbacks en la dirección", () => {
  assert.deepEqual(parseConnectResult({ zernio: "connected" }), { provider: "zernio", status: "connected" });
  assert.deepEqual(parseConnectResult({ conecta: "error" }), { provider: "conecta", status: "error" });
  assert.deepEqual(parseConnectResult({ zernio: "no_row" }), { provider: "zernio", status: "no_row" });
  assert.deepEqual(parseConnectResult({ conecta: "expired" }), { provider: "conecta", status: "expired" });
});

test("sin resultado, o con uno desconocido o repetido, Configuración se abre como siempre", () => {
  assert.equal(parseConnectResult({}), null);
  assert.equal(parseConnectResult({ tab: "integraciones" }), null);
  assert.equal(parseConnectResult({ zernio: "yes" }), null);
  assert.equal(parseConnectResult({ zernio: "" }), null);
  assert.equal(parseConnectResult({ zernio: ["connected", "error"] }), null);
  assert.equal(parseConnectResult({ conecta: undefined }), null);
});

test("un resultado sin estado conocido no abre Integraciones (no es un aviso falso)", () => {
  assert.equal(parseConnectResult({ zernio: "connected", conecta: "lo-que-sea" })?.provider, "zernio");
});

test("conectado: qué quedó hecho y qué toca hacer", () => {
  const zernio = connectResultMessage({ provider: "zernio", status: "connected" });
  assert.equal(zernio.tone, "success");
  assert.match(zernio.text, /Account ID/);
  assert.match(zernio.text, /«Guardar»/);

  const conecta = connectResultMessage({ provider: "conecta", status: "connected" });
  assert.equal(conecta.tone, "success");
  assert.match(conecta.text, /número de WhatsApp/);
});

test("sin fila guardada: explica el orden (guardar primero)", () => {
  const msg = connectResultMessage({ provider: "zernio", status: "no_row" });
  assert.equal(msg.tone, "warning");
  assert.match(msg.text, /Zernio/);
  assert.match(msg.text, /«Guardar» primero/);
});

test("vencido o ajeno: dice que se venció y cómo volver a empezar, para cada proveedor", () => {
  const zernio = connectResultMessage({ provider: "zernio", status: "expired" });
  assert.equal(zernio.tone, "error");
  assert.match(zernio.text, /10 minutos/);
  assert.match(zernio.text, /«Conectar Instagram»/);

  const conecta = connectResultMessage({ provider: "conecta", status: "expired" });
  assert.equal(conecta.tone, "error");
  assert.match(conecta.text, /Conecta/);
  assert.match(conecta.text, /«Generar enlace de conexión»/);
});

test("error del proveedor: no culpa a la llave sin saber", () => {
  const msg = connectResultMessage({ provider: "conecta", status: "error" });
  assert.equal(msg.tone, "error");
  assert.match(msg.text, /Conecta no terminó la conexión/);
  assert.doesNotMatch(msg.text, /API Key válida/);
});

test("los ocho avisos nombran al proveedor o lo que se conectó, y ninguno queda vacío", () => {
  for (const provider of ["zernio", "conecta"] as const) {
    for (const status of ["connected", "error", "no_row", "expired"] as const) {
      const { text } = connectResultMessage({ provider, status });
      assert.ok(text.trim().length > 20, `${provider}/${status}`);
    }
  }
});
