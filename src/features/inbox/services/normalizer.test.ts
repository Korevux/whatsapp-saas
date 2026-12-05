import assert from "node:assert/strict";
import { test, mock } from "node:test";

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";

type Row = Record<string, unknown>;
const upserts: Array<{ table: string; row: Row }> = [];
const updates: Array<{ table: string; row: Row; filters: Array<[string, unknown]> }> = [];
let updateError: string | null = null;
/** The message insert hits the wamid dedupe: a redelivery. */
let duplicateMessage = false;

const fakeSvc = {
  from: (table: string) => ({
    select: () => {
      const q: any = { eq: () => q, maybeSingle: async () => ({ data: null, error: null }) };
      return q;
    },
    update: (row: Row) => {
      const call = { table, row, filters: [] as Array<[string, unknown]> };
      updates.push(call);
      const q: any = {
        eq: (c: string, v: unknown) => {
          call.filters.push([c, v]);
          return q;
        },
        select: () => q,
        maybeSingle: async () =>
          updateError
            ? { data: null, error: { message: updateError } }
            : { data: { id: `${table}_1`, ...row }, error: null },
      };
      return q;
    },
    upsert: (row: Row) => {
      upserts.push({ table, row });
      return {
        select: () => ({
          single: async () =>
            table === "messages" && duplicateMessage
              ? { data: null, error: { code: "PGRST116", message: "no rows" } }
              : { data: { id: `${table}_1`, ...row }, error: null },
        }),
      };
    },
  }),
};
mock.module("@supabase/supabase-js", { exports: { createClient: () => fakeSvc } });

// Handing a conversation over goes through the state machine's choke point;
// both modules are replaced so the call itself can be asserted.
type Transition = { conversationId: string; to: string; trigger?: string; workspaceId?: string };
const transitions: Transition[] = [];
let transitionFails = false;
let transitionAllowed = true;
mock.module("./decision-engine.ts", {
  exports: {
    applyTransition: async (conversationId: string, to: string, opts: Transition) => {
      transitions.push({ conversationId, to, trigger: opts.trigger, workspaceId: opts.workspaceId });
      if (transitionFails) throw new Error("db down");
    },
  },
});
mock.module("./state-machine.ts", {
  exports: { canTransition: () => transitionAllowed },
});

const { handOverToHuman, processInbound } = await import("./normalizer.ts");

const inbound = (rawType: string) => ({
  from: "+5215512345678",
  type: rawType === "reaction" ? "text" : rawType,
  text: rawType === "reaction" ? "[Reacción: 👍]" : "hola",
  wamid: `wamid.${rawType}`,
  customerName: "Ana",
  rawType,
});

test("a reaction is stored marked no_reply, so nothing ever answers it", async () => {
  upserts.length = 0;
  await processInbound("ws_1", inbound("reaction"));
  const message = upserts.find((u) => u.table === "messages")!.row;
  assert.deepEqual(message.meta, { from_name: "Ana", no_reply: true });
});

test("any other message is stored for answering", async () => {
  upserts.length = 0;
  await processInbound("ws_1", inbound("text"));
  const message = upserts.find((u) => u.table === "messages")!.row;
  assert.deepEqual(message.meta, { from_name: "Ana" });
});

const textInbound = (text: string) => ({
  from: "+5215512345678",
  type: "text",
  text,
  wamid: `wamid.${text}`,
  customerName: "Ana",
  rawType: "text",
});

function reset() {
  upserts.length = 0;
  updates.length = 0;
  updateError = null;
  duplicateMessage = false;
}

test("STOP is left to the database: the app writes no opt-out of its own", async () => {
  reset();
  await processInbound("ws_1", textInbound("STOP"));
  assert.equal(updates.filter((u) => u.table === "contacts").length, 0);
  assert.ok(upserts.some((u) => u.table === "messages"), "the STOP message is stored, and its trigger applies it");
});

test("the provider's send time is kept on the message: STOP and START are settled by it", async () => {
  reset();
  await processInbound("ws_1", { ...textInbound("hola"), createTime: "2026-10-01T10:00:00+00:00" });
  const message = upserts.find((u) => u.table === "messages")!.row;
  assert.equal((message.meta as Record<string, unknown>).sent_at, "2026-10-01T10:00:00.000Z");

  reset();
  await processInbound("ws_1", { ...textInbound("hola"), createTime: "not a time" });
  const other = upserts.find((u) => u.table === "messages")!.row;
  assert.equal("sent_at" in (other.meta as Record<string, unknown>), false);
});

test("the provider's thread is kept with the message: Zernio answers inside the one the contact opened", async () => {
  reset();
  await processInbound("ws_1", {
    ...textInbound("hola"),
    providerConversationId: "66c3d2ae7b4f6c8d0e1f2a3b",
  });
  const message = upserts.find((u) => u.table === "messages")!.row;
  assert.equal(
    (message.meta as Record<string, unknown>).provider_conversation_id,
    "66c3d2ae7b4f6c8d0e1f2a3b",
  );
});

test("handOverToHuman moves the conversation to human_active through the state machine", async () => {
  transitions.length = 0;
  transitionAllowed = true;
  transitionFails = false;
  const moved = await handOverToHuman({
    workspaceId: "ws_1",
    conversationId: "conv_1",
    state: "ai_active",
    trigger: "provider_standby",
  });
  assert.equal(moved, true);
  assert.deepEqual(transitions, [
    { conversationId: "conv_1", to: "human_active", trigger: "provider_standby", workspaceId: "ws_1" },
  ]);
});

test("handOverToHuman does nothing when a human already has it or the move is not allowed", async () => {
  transitions.length = 0;
  assert.equal(
    await handOverToHuman({ workspaceId: "ws_1", conversationId: "conv_1", state: "human_active", trigger: "t" }),
    false,
  );
  transitionAllowed = false;
  assert.equal(
    await handOverToHuman({ workspaceId: "ws_1", conversationId: "conv_1", state: "closed", trigger: "t" }),
    false,
  );
  assert.equal(transitions.length, 0);
});

test("a failed handover is logged, never thrown: a committed message beats a failed transition", async () => {
  transitions.length = 0;
  transitionAllowed = true;
  transitionFails = true;
  const original = console.error;
  console.error = () => {};
  try {
    assert.equal(
      await handOverToHuman({ workspaceId: "ws_1", conversationId: "conv_1", state: "ai_active", trigger: "t" }),
      false,
    );
  } finally {
    console.error = original;
    transitionFails = false;
  }
});
