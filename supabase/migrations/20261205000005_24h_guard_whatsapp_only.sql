-- ============================================================
-- Migration: 20261205000005_24h_guard_whatsapp_only
-- Fase 4: la ventana de 24 horas es una regla de WhatsApp, no de Instagram ni
-- de Facebook.
--
-- El candado sigue igual en todo lo demás: ecos de la app de WhatsApp
-- (origin = 'business_app') y notas internas se registran sin enviar; un texto
-- libre con la ventana vencida se bloquea y pide plantilla. Lo único nuevo es
-- que los mensajes salientes de un canal distinto de 'whatsapp' pasan de largo.
-- ============================================================

CREATE OR REPLACE FUNCTION public.check_outbound_24h_window()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  conv_window_expires_at TIMESTAMPTZ;
  conv_workspace_id UUID;
BEGIN
  -- Only enforce on outbound non-template messages
  IF NEW.direction <> 'out' OR NEW.type = 'template' THEN
    RETURN NEW;
  END IF;

  -- Instagram/Facebook no usan la ventana de 24 h de WhatsApp.
  IF NEW.channel <> 'whatsapp' THEN
    RETURN NEW;
  END IF;

  -- Echo of a message sent from the WhatsApp Business App (coexistence):
  -- already delivered by WhatsApp, so this is bookkeeping, not a send.
  IF NEW.meta ->> 'origin' = 'business_app' THEN
    RETURN NEW;
  END IF;

  -- Internal notes are never sent to the contact.
  IF NEW.type = 'system' AND (NEW.meta ->> 'internal')::boolean IS TRUE THEN
    RETURN NEW;
  END IF;

  SELECT window_expires_at, workspace_id
    INTO conv_window_expires_at, conv_workspace_id
    FROM public.conversations
   WHERE id = NEW.conversation_id;

  -- No window set (null) → allow (first interaction)
  IF conv_window_expires_at IS NULL THEN
    RETURN NEW;
  END IF;

  -- Window open → allow
  IF NOW() <= conv_window_expires_at THEN
    RETURN NEW;
  END IF;

  -- Window expired: check for admin override flag
  IF (NEW.meta ->> 'override_admin')::boolean IS TRUE THEN
    -- Log the override event
    INSERT INTO public.events (workspace_id, conversation_id, type, level, payload)
    VALUES (
      conv_workspace_id,
      NEW.conversation_id,
      'WINDOW_OVERRIDE',
      'warn',
      jsonb_build_object('sender_user_id', NEW.sender_user_id, 'body_preview', left(COALESCE(NEW.body,''), 40))
    );
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'WINDOW_EXPIRED: free text outside 24h window. Use an approved template.';
END;
$$;

-- CREATE OR REPLACE keeps the grants 20260926000001 left (none for PUBLIC,
-- anon or authenticated); restate them so this file stands on its own.
REVOKE ALL ON FUNCTION public.check_outbound_24h_window() FROM PUBLIC, anon, authenticated;

-- ============================================================
-- End of migration: 20261205000005_24h_guard_whatsapp_only
-- ============================================================
