-- ============================================================
-- Migration: 20261205000000_conversation_channel_add_instagram_facebook
-- Fase 4: un negocio puede tener, a la vez, WhatsApp y un canal social.
--
-- Agrega 'instagram' y 'facebook' al enum conversation_channel. DEBE quedar
-- sola en su archivo (misma regla que 20261204000000): ALTER TYPE ... ADD VALUE
-- no puede ir seguido de un uso del valor nuevo en la misma transacción.
-- ============================================================

ALTER TYPE public.conversation_channel ADD VALUE IF NOT EXISTS 'instagram';
ALTER TYPE public.conversation_channel ADD VALUE IF NOT EXISTS 'facebook';

-- ============================================================
-- End of migration: 20261205000000_conversation_channel_add_instagram_facebook
-- ============================================================
