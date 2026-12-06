import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { NextRequest } from "next/server";

// PATCH /api/contacts/[id] — la validación del cuerpo. Las etiquetas tienen
// tope (50 etiquetas, de 100 caracteres cada una): una lista sin límite deja
// que un cuerpo enorme sature la validación.

let authUser: unknown = { id: "user_1" };
mock.module("@/lib/supabase/server.ts", {
  exports: {
    createClient: async () => ({
      auth: { getUser: async () => ({ data: { user: authUser }, error: null }) },
    }),
  },
});

/** Cada actualización que llega a la base: sirve para afirmar que NO se aplicó. */
const applied: unknown[][] = [];
let applyResult: unknown = { ok: true, contact: { id: "contact_1" } };
mock.module("@/features/inbox/services/contact-update.ts", {
  exports: {
    applyContactUpdate: async (...args: unknown[]) => {
      applied.push(args);
      return applyResult;
    },
  },
});

const { PATCH } = await import("./route.ts");
const params = { params: Promise.resolve({ id: "contact_1" }) };

/** El handler se llama directo: NextRequest no acepta cuerpo con PATCH en este runtime. */
const patch = (body: unknown) =>
  PATCH(
    new NextRequest("http://localhost/api/contacts/contact_1", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    params,
  );

function reset() {
  authUser = { id: "user_1" };
  applied.length = 0;
}

test("sin sesión responde 401 y no aplica nada", async () => {
  reset();
  authUser = null;
  assert.equal((await patch({ name: "Ana" })).status, 401);
  assert.equal(applied.length, 0);
});

test("50 etiquetas pasan y llegan tal cual a la base", async () => {
  reset();
  const tags = Array.from({ length: 50 }, (_, i) => `etiqueta-${i}`);
  const res = await patch({ tags });
  assert.equal(res.status, 200);
  assert.equal(applied.length, 1);
  assert.deepEqual(applied[0][2], { tags });
});

test("51 etiquetas, o una de más de 100 caracteres: 422 y no se aplica", async () => {
  reset();
  const tooMany = await patch({ tags: Array.from({ length: 51 }, (_, i) => `etiqueta-${i}`) });
  assert.equal(tooMany.status, 422);

  const tooLong = await patch({ tags: ["x".repeat(101)] });
  assert.equal(tooLong.status, 422);

  assert.equal(applied.length, 0);
});

test("un cuerpo sin campos responde 400", async () => {
  reset();
  assert.equal((await patch({})).status, 400);
  assert.equal(applied.length, 0);
});
