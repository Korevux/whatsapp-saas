import assert from "node:assert/strict";
import { test } from "node:test";
import { joinSpanish, singularOrPlural } from "./spanish-list.ts";

test("joinSpanish: uno sin nada, dos con «y», tres con coma y «y»", () => {
  assert.equal(joinSpanish([]), "");
  assert.equal(joinSpanish(["la API Key"]), "la API Key");
  assert.equal(joinSpanish(["la Organization Key", "el Client ID"]), "la Organization Key y el Client ID");
  assert.equal(
    joinSpanish(["el Webhook Signing Secret", "el Account ID", "la API Key"]),
    "el Webhook Signing Secret, el Account ID y la API Key",
  );
});

test("joinSpanish ignora vacíos", () => {
  assert.equal(joinSpanish(["", "el Account ID", "  "]), "el Account ID");
});

test("singularOrPlural concuerda con la cantidad", () => {
  assert.equal(singularOrPlural(1, "falta", "faltan"), "falta");
  assert.equal(singularOrPlural(2, "falta", "faltan"), "faltan");
  assert.equal(singularOrPlural(0, "falta", "faltan"), "faltan");
  assert.equal(singularOrPlural(3, "cuenta", "cuentas"), "cuentas");
});
