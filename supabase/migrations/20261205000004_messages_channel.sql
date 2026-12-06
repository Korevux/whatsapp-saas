-- ============================================================
-- Migration: 20261205000004_messages_channel
-- Fase 4: cada mensaje guarda su canal real, y el candado del wamid deja de
-- mezclar canales.
--
-- Hasta hoy todo mensaje era de WhatsApp; los de Zernio se guardaban como
-- 'whatsapp'. Aquí se agrega la columna, se corrige lo viejo en la medida de lo
-- posible y el índice único pasa a ser por (workspace, canal, wamid): el mismo
-- id de plataforma puede repetirse entre WhatsApp e Instagram sin chocar.
-- ============================================================

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS channel public.conversation_channel NOT NULL DEFAULT 'whatsapp';

-- Mejor esfuerzo: las conversaciones viejas de Zernio quedaron como 'whatsapp'.
-- Se reconocen porque sus mensajes traen el id de conversación de Zernio.
UPDATE public.conversations c
   SET channel = 'instagram'
 WHERE c.channel = 'whatsapp'
   AND EXISTS (
     SELECT 1 FROM public.messages m
      WHERE m.conversation_id = c.id
        AND m.meta ? 'provider_conversation_id'
   );

-- Copia el canal de la conversación a sus mensajes.
UPDATE public.messages m
   SET channel = c.channel
  FROM public.conversations c
 WHERE c.id = m.conversation_id;

-- El candado viejo (workspace_id, wamid) SE QUEDA a propósito hasta la
-- migración de limpieza posterior al despliegue: el código de producción
-- actual todavía hace ON CONFLICT (workspace_id, wamid) y sin ese índice sus
-- guardados fallan. Los dos índices conviven sin problema porque un wamid de
-- WhatsApp nunca coincide con un id de Zernio.


-- Índice COMPLETO (sin WHERE a propósito): PostgREST hace
--   ON CONFLICT (workspace_id, channel, wamid)
-- y PostgreSQL solo infiere índices parciales si se le pasa su predicado, cosa
-- que PostgREST no hace. Un índice completo sirve igual porque wamid puede ser
-- NULL (varios NULL no chocan entre sí).
CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_workspace_channel_wamid
  ON public.messages (workspace_id, channel, wamid);

CREATE INDEX IF NOT EXISTS idx_messages_workspace_channel
  ON public.messages (workspace_id, channel, created_at DESC);

-- ============================================================
-- End of migration: 20261205000004_messages_channel
-- ============================================================
