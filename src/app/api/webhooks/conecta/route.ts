import { type NextRequest, NextResponse, after } from "next/server";
import { createClient as createSbClient } from "@supabase/supabase-js";
import {
  verifyConectaSignature,
  resolveEventName,
  parseInbound,
  parseStatusUpdate,
  parseOutboundEcho,
  parseAccountHealth,
  isStatusEvent,
} from "@/features/inbox/services/conecta-webhook-handler";
import {
  processInbound,
  processOutboundEcho,
} from "@/features/inbox/services/normalizer";
import { checkRateLimits } from "@/features/inbox/services/cost-tracker";
import {
  hasTimeToClaim,
  upsertBatch,
  processNextBatch,
} from "@/features/inbox/services/buffer";
import {
  downloadAndStoreMedia,
  patchMessageMedia,
} from "@/features/inbox/services/media-handler";
import {
  transcribeAudio,
  describeImage,
} from "@/features/inbox/services/media-understanding";
import { decryptCredentials } from "@/shared/lib/integration-secrets";
import { applyMessageStatus } from "@/features/inbox/services/message-status";

// Same budget as the Kapso route: fast path sleeps the silence window and
// only claims a batch with time left (hasTimeToClaim). 300 s = Hobby max.
export const maxDuration = 300;

function svc() {
  return createSbClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const startedAt = Date.now();
  try {
    const rawBody = await request.text();
    // Conecta signs "<t>.<rawBody>" with HMAC-SHA256, several v1 values
    // possible (rotation), tolerance ±5 min. Replay protection = timestamp
    // window + the messages.wamid unique index.
    const sigHeader = request.headers.get("Conecta-Signature");

    // E3: per-tenant webhook routing via ?wsid (same pattern as Kapso).
    const wsidParam = request.nextUrl.searchParams.get("wsid");

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const eventName = resolveEventName(
      request.headers.get("Conecta-Event"),
      body,
    );

    const isStatusUpdate = isStatusEvent(eventName);

    // Account health events carry no message but DO matter (reconnect alerts,
    // T-5.1.2): they must be verified too, not dropped as unknown noise.
    const accountHealth = parseAccountHealth(body, eventName);

    // The connected account id inside the payload — the fallback route in
    // when ?wsid is absent (config.conecta_account_id lookup).
    const event = (typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {}) as { account?: { id?: unknown }; account_id?: unknown };
    const eventAccountId =
      typeof event.account?.id === "string" && event.account.id
        ? event.account.id
        : (typeof event.account_id === "string" && event.account_id
            ? event.account_id
            : null);

    // No actionable data AND no way to resolve a workspace → harmless 200.
    if (!isStatusUpdate && !accountHealth && !eventAccountId && !wsidParam) {
      return NextResponse.json({ received: true });
    }

    const supabase = svc();

    type IntegrationRow = {
      workspace_id: string;
      credentials: Record<string, unknown>;
      config: Record<string, unknown>;
    };

    let candidates: IntegrationRow[] = [];

    if (wsidParam) {
      const { data } = await supabase
        .from("integrations")
        .select("workspace_id, credentials, config")
        .eq("workspace_id", wsidParam)
        .eq("provider", "conecta")
        .eq("enabled", true)
        .maybeSingle();
      if (data) candidates = [data as IntegrationRow];
    } else if (eventAccountId) {
      const { data } = await supabase
        .from("integrations")
        .select("workspace_id, credentials, config")
        .eq("provider", "conecta")
        .eq("enabled", true)
        .eq("config->>conecta_account_id", eventAccountId)
        .limit(5);
      candidates = (data ?? []) as IntegrationRow[];
    }

    // Verify the signature BEFORE acting on ANY event. A candidate is only
    // accepted if the signature verifies with ITS decrypted secret.
    let ws: IntegrationRow | null = null;
    for (const candidate of candidates) {
      const creds = (await decryptCredentials(
        candidate.credentials,
        candidate.workspace_id,
        "conecta",
      )) as { webhook_signing_secret?: string };
      const secret = creds.webhook_signing_secret;
      if (secret && verifyConectaSignature(rawBody, sigHeader, secret)) {
        ws = candidate;
        break;
      }
    }
    if (!ws) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Account health: log for now; the reconnect alert panel lands in Fase 5.
    if (accountHealth) {
      console.warn(
        `[webhook] conecta ${accountHealth.event} for workspace account ${accountHealth.accountId ?? "?"}`,
      );
      return NextResponse.json({ received: true, account: accountHealth.event });
    }

    // Coexistence: a message.echo is a HUMAN answering from the WhatsApp
    // Business App on their phone. Record it and hand the conversation to
    // them, before anything else swallows it.
    const echo = parseOutboundEcho(body, eventName);
    if (echo) {
      const result = await processOutboundEcho(ws.workspace_id, echo);
      return NextResponse.json({
        received: true,
        echo: true,
        recorded: result.inserted,
        aiDisabled: result.aiDisabled,
      });
    }

    // Monotonic status updates — only after signature verification.
    if (isStatusUpdate) {
      const statusData = parseStatusUpdate(body, eventName);
      if (statusData) {
        await applyMessageStatus(supabase, ws.workspace_id, statusData);
      }
      return NextResponse.json({ received: true });
    }

    const normalized = parseInbound(body, eventName);
    if (!normalized) {
      return NextResponse.json({ received: true });
    }

    // Defence in depth: when routed by ?wsid, the event must belong to this
    // workspace's connected account (mirrors Kapso's phone_number_id check).
    const configuredAccountId = (ws.config as { conecta_account_id?: string })
      .conecta_account_id;
    if (
      configuredAccountId &&
      normalized.accountId &&
      configuredAccountId !== normalized.accountId
    ) {
      console.warn(
        "[webhook] conecta_account_id mismatch for workspace — check the webhook URL's ?wsid",
      );
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const workspaceId = ws.workspace_id as string;
    const { contact, conversation, message } = await processInbound(
      workspaceId,
      normalized,
    );

    // Duplicate wamid — already processed (absorbs Conecta's redeliveries).
    if (!message) {
      return NextResponse.json({ received: true, dedup: true });
    }

    // Media handling AFTER the response (same reasoning as Kapso).
    const mediaLink = normalized.type !== "text" ? normalized.mediaLink : null;
    const messageId = message.id;
    const conversationId = conversation.id;
    const mediaJob = mediaLink
      ? async () => {
          try {
            const mediaMeta = await downloadAndStoreMedia({
              provider: "conecta",
              link: mediaLink,
              workspaceId,
              conversationId,
              mimeType: normalized.mediaMime ?? undefined,
              filename: normalized.mediaFilename ?? undefined,
              caption:
                normalized.text && normalized.text !== "[Multimedia]"
                  ? normalized.text
                  : undefined,
              mediaId: normalized.mediaId ?? undefined,
            });
            if (!mediaMeta) return;

            if (normalized.type === "audio" || normalized.type === "voice") {
              const transcript =
                normalized.transcript ??
                (await transcribeAudio({
                  storagePath: mediaMeta.storage_path,
                  mimeType: mediaMeta.mime_type,
                  workspaceId,
                }));
              if (transcript) mediaMeta.transcript = transcript;
            } else if (normalized.type === "image") {
              const description = await describeImage({
                storagePath: mediaMeta.storage_path,
                mimeType: mediaMeta.mime_type,
                caption: mediaMeta.caption,
                workspaceId,
              });
              if (description) mediaMeta.description = description;
            }

            await patchMessageMedia(workspaceId, messageId, mediaMeta);
          } catch (mediaErr) {
            console.error(
              "[webhook] media handling failed:",
              mediaErr instanceof Error ? mediaErr.message : "unknown",
            );
          }
        }
      : null;

    if (normalized.rawType === "reaction") {
      return NextResponse.json({ received: true, reaction: true });
    }

    // AI off — still fetch media so the human agent sees it.
    if (!conversation.ai_enabled) {
      if (mediaJob) after(mediaJob);
      return NextResponse.json({ received: true, ai: false });
    }

    const { allowed, reason } = await checkRateLimits(workspaceId, contact.id);
    if (!allowed) {
      console.warn("[webhook] rate limited:", reason ?? "unknown reason");
      if (mediaJob) after(mediaJob);
      return NextResponse.json({ received: true, rateLimited: true });
    }

    const bufferSeconds = Number(
      (ws.config as { buffer_silence_seconds?: number }).buffer_silence_seconds,
    );
    const silenceMs =
      Number.isFinite(bufferSeconds) && bufferSeconds >= 3
        ? Math.min(bufferSeconds, 120) * 1000
        : undefined;

    await upsertBatch({
      workspaceId,
      conversationId: conversation.id,
      messageId: message.id,
      silenceMs,
    });

    // Best-effort fast path — identical reasoning to the Kapso route.
    const effectiveSilenceMs = silenceMs ?? 30_000;
    after(async () => {
      if (mediaJob) await mediaJob();
      await new Promise((resolve) =>
        setTimeout(resolve, effectiveSilenceMs + 500),
      );
      if (!hasTimeToClaim(startedAt, maxDuration)) return;
      try {
        await processNextBatch();
      } catch (e) {
        console.error(
          "[webhook] fast-path process error:",
          e instanceof Error ? e.message : "unknown",
        );
      }
    });

    return NextResponse.json({ received: true, buffered: true });
  } catch (err) {
    console.error(
      "[webhook] unhandled error:",
      err instanceof Error ? err.message : "unknown error",
    );
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
