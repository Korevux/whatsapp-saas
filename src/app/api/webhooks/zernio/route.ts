import { type NextRequest, NextResponse, after } from "next/server";
import { createClient as createSbClient } from "@supabase/supabase-js";
import {
  verifyZernioSignature,
  resolveEventName,
  parseInbound,
  parseOutboundEcho,
  parseStatusUpdate,
  isStatusEvent,
  eventAccountId,
} from "@/features/inbox/services/zernio-webhook-handler";
import {
  processInbound,
  processOutboundEcho,
  handOverToHuman,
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
    // Zernio signs the RAW body: X-Zernio-Signature = hex HMAC-SHA256,
    // no timestamp (replay absorbed by the messages.wamid unique index).
    const sigHeader = request.headers.get("X-Zernio-Signature");

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const eventName = resolveEventName(
      request.headers.get("X-Zernio-Event"),
      body,
    );

    const isStatusUpdate = isStatusEvent(eventName);

    const profiles = Array.isArray(
      (body as { profiles?: unknown })?.profiles,
    )
      ? ((body as { profiles: unknown[] }).profiles as Record<
          string,
          unknown
        >[])
      : [];
    const externalId =
      typeof profiles[0]?.externalId === "string"
        ? profiles[0].externalId
        : null;

    // Zernio test events (POST /v1/webhooks/test) carry test: true and no
    // actionable payload — acknowledge without touching the database.
    if ((body as { test?: unknown })?.test === true) {
      return NextResponse.json({ received: true, test: true });
    }

    // No actionable data AND no way to resolve a workspace → harmless 200.
    if (!isStatusUpdate && !externalId) {
      return NextResponse.json({ received: true });
    }

    const supabase = svc();

    type IntegrationRow = {
      workspace_id: string;
      credentials: Record<string, unknown>;
      config: Record<string, unknown>;
    };

    // Which workspace: the event names its profile, and the profile's
    // externalId IS the workspace id we set on it (ensureProfile in the
    // connect flow). It is the source of truth — the webhook this app
    // registers carries no ?wsid — and the signature below has to verify
    // with THAT workspace's own secret.
    let candidates: IntegrationRow[] = [];
    if (externalId) {
      const { data } = await supabase
        .from("integrations")
        .select("workspace_id, credentials, config")
        .eq("workspace_id", externalId)
        .eq("provider", "zernio")
        .eq("enabled", true)
        .maybeSingle();
      if (data) candidates = [data as IntegrationRow];
    }

    // Verify the signature BEFORE acting on any event. A candidate is only
    // accepted if the signature verifies with ITS decrypted secret.
    let ws: IntegrationRow | null = null;
    for (const candidate of candidates) {
      const creds = (await decryptCredentials(
        candidate.credentials,
        candidate.workspace_id,
        "zernio",
      )) as { webhook_signing_secret?: string };
      const secret = creds.webhook_signing_secret;
      if (secret && verifyZernioSignature(rawBody, sigHeader, secret)) {
        ws = candidate;
        break;
      }
    }
    if (!ws) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // A message the business sent from somewhere else — the Instagram or
    // Facebook app on their phone, the Zernio inbox, a Zernio automation.
    // Record it and hand the conversation over, BEFORE the status branch
    // swallows it as an unknown wamid: without this the inbox shows an
    // unanswered conversation and the agent answers on top of the person
    // already handling it.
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

    // Monotonic status updates for our own sends (message.sent with
    // sentVia "api", delivered, read, failed), keyed by platformMessageId.
    if (isStatusUpdate) {
      const statusData = parseStatusUpdate(body, eventName);
      if (statusData) {
        await applyMessageStatus(supabase, ws.workspace_id, statusData);
      }
      return NextResponse.json({ received: true });
    }

    const normalized = parseInbound(body, eventName);
    if (!normalized) {
      // Other inbox events (conversation.started, comment.*, review.* …) are
      // acknowledged but out of scope until Fase 4.
      return NextResponse.json({ received: true, ignored: eventName });
    }

    // The event was signed by this workspace, so the account is theirs; but
    // the workspace answers from ONE account. A message that arrived on
    // another of its accounts is acknowledged, not refused: a 4xx would
    // dead-letter it at Zernio and count towards the endpoint being disabled.
    const configuredAccountId = (ws.config as { zernio_account_id?: string })
      .zernio_account_id;
    const eventAccount = eventAccountId(body);
    if (
      configuredAccountId &&
      eventAccount &&
      configuredAccountId !== eventAccount
    ) {
      console.warn(
        "[webhook] zernio message for an account this workspace does not answer from",
      );
      return NextResponse.json({ received: true, ignored: "account" });
    }

    const workspaceId = ws.workspace_id as string;
    const { contact, conversation, message } = await processInbound(
      workspaceId,
      normalized,
    );

    // Duplicate wamid — already processed (also absorbs Zernio's
    // at-least-once redeliveries).
    if (!message) {
      return NextResponse.json({ received: true, dedup: true });
    }

    // Media: IG/FB attachments arrive as direct CDN links that expire, so the
    // download is as urgent as Kapso's signed URLs. Runs AFTER the response.
    const mediaLink = normalized.type !== "text" ? normalized.mediaLink : null;
    const messageId = message.id;
    const conversationId = conversation.id;
    const mediaJob = mediaLink
      ? async () => {
          try {
            const mediaMeta = await downloadAndStoreMedia({
              provider: "zernio",
              link: mediaLink,
              workspaceId,
              conversationId,
              mimeType: normalized.mediaMime ?? undefined,
              caption:
                normalized.text && normalized.text !== "[Multimedia]"
                  ? normalized.text
                  : undefined,
            });
            if (!mediaMeta) return;

            if (normalized.type === "audio") {
              const transcript = await transcribeAudio({
                storagePath: mediaMeta.storage_path,
                mimeType: mediaMeta.mime_type,
                workspaceId,
              });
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

    // Another app owns the conversation (Meta's handover: Zernio marks the
    // message metadata.standby). Keep the message, never answer it, and
    // leave the conversation with a human — on WhatsApp answering would
    // take it from the other agent, and nowhere is talking over it right.
    if (normalized.standby) {
      if (mediaJob) after(mediaJob);
      await handOverToHuman({
        workspaceId,
        conversationId: conversation.id,
        state: conversation.state,
        trigger: "provider_standby",
      });
      return NextResponse.json({ received: true, standby: true });
    }

    // AI toggled off — still fetch the media so the human agent sees it.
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
