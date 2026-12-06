-- Fase 4 (dos canales): pruebas pgTAP de la base de datos.
-- Corre con `supabase test db` contra el stack local.
--
-- Verifica lo que la Fase 4 necesita del esquema:
--   - WhatsApp y Zernio activos a la vez (dos puestos).
--   - Dos WhatsApp o dos Zernio activos, rechazados.
--   - save_channel_integration(): solo apaga dentro del mismo puesto.
--   - La copia de las 10 claves del negocio a workspace_settings.
--   - RLS de workspace_settings: miembros leen, solo admin escribe.
--   - La ventana de 24 h es solo de WhatsApp.
--   - El wamid único es por (workspace, canal): los canales no chocan.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET search_path = public, extensions;

SELECT plan(21);

-- ── fixtures: dos negocios ──────────────────────────────────────────────────
INSERT INTO public.workspaces (id, name, slug) VALUES
  ('c0000000-0000-4000-8000-000000000001', 'C', 'two-channels-c'),
  ('d0000000-0000-4000-8000-000000000001', 'D', 'two-channels-d');

-- Negocio C: un WhatsApp activo con las 10 claves del negocio en su config
-- (como quedó en producción antes de la Fase 4).
INSERT INTO public.integrations (workspace_id, provider, enabled, credentials, config) VALUES
  ('c0000000-0000-4000-8000-000000000001', 'kapso', true, '{"kapso_api_key": "kp"}',
   '{"phone_number_id": "pn_c",
     "buffer_silence_seconds": 12, "message_history_window": 20,
     "handoff_ack_enabled": true, "handoff_ack_message": "Ya te atendemos",
     "cost_cut_handoff": false, "handoff_team_email": "dueno@test.local",
     "jev_enabled": true, "jev_stage": "nuevo", "jev_reply": "ok",
     "jev_opt_out": false}');

-- La copia de la migración, ejecutada con datos reales delante.
SELECT is(public.backfill_workspace_settings(), 1,
  'la copia crea una fila de configuración para el negocio con canal activo');

SELECT is(
  (SELECT settings FROM public.workspace_settings
    WHERE workspace_id = 'c0000000-0000-4000-8000-000000000001'),
  '{"buffer_silence_seconds": 12, "message_history_window": 20,
    "handoff_ack_enabled": true, "handoff_ack_message": "Ya te atendemos",
    "cost_cut_handoff": false, "handoff_team_email": "dueno@test.local",
    "jev_enabled": true, "jev_stage": "nuevo", "jev_reply": "ok",
    "jev_opt_out": false}'::jsonb,
  'las 10 claves del negocio quedan copiadas, sin las claves del proveedor');

-- ── dos puestos: WhatsApp + Zernio a la vez ─────────────────────────────────
SELECT lives_ok(
  $$INSERT INTO public.integrations (workspace_id, provider, enabled, credentials, config)
    VALUES ('c0000000-0000-4000-8000-000000000001', 'zernio', true, '{}', '{}')$$,
  'Kapso y Zernio pueden estar activos al mismo tiempo');

SELECT is(
  (SELECT count(*)::int FROM public.integrations
    WHERE workspace_id = 'c0000000-0000-4000-8000-000000000001' AND enabled),
  2,
  'el negocio queda con dos canales activos');

SELECT throws_ok(
  $$INSERT INTO public.integrations (workspace_id, provider, enabled, credentials, config)
    VALUES ('c0000000-0000-4000-8000-000000000001', 'ycloud', true, '{}', '{}')$$,
  '23505', NULL,
  'dos WhatsApp activos siguen rechazados');

SELECT throws_ok(
  $$INSERT INTO public.integrations (workspace_id, provider, enabled, credentials, config)
    VALUES ('c0000000-0000-4000-8000-000000000001', 'zernio', false, '{}', '{}')$$,
  '23505', NULL,
  'un segundo Zernio en la misma fila tampoco existe: una fila por proveedor');

-- ── save_channel_integration(): apaga solo dentro del puesto ─────────────────
SELECT is(
  public.save_channel_integration(
    'c0000000-0000-4000-8000-000000000001', 'zernio', true, '{"zernio_api_key": "zn"}',
    '{"zernio_account_id": "acc_1"}'),
  NULL,
  'guardar Zernio no reemplaza a nadie: devuelve NULL');

SELECT is(
  (SELECT enabled FROM public.integrations
    WHERE workspace_id = 'c0000000-0000-4000-8000-000000000001' AND provider = 'kapso'),
  true,
  'guardar Zernio deja Kapso encendido');

SELECT is(
  public.save_channel_integration(
    'c0000000-0000-4000-8000-000000000001', 'conecta', true, '{"conecta_org_key": "ck"}',
    '{"conecta_account_id": "acc_c"}'),
  'kapso',
  'cambiar de Kapso a Conecta devuelve el proveedor reemplazado');

SELECT is(
  (SELECT enabled FROM public.integrations
    WHERE workspace_id = 'c0000000-0000-4000-8000-000000000001' AND provider = 'kapso'),
  false,
  'el Kapso reemplazado queda apagado (no borrado)');

SELECT is(
  (SELECT enabled FROM public.integrations
    WHERE workspace_id = 'c0000000-0000-4000-8000-000000000001' AND provider = 'zernio'),
  true,
  'cambiar el WhatsApp no toca el Zernio del otro puesto');

SELECT throws_ok(
  $$SELECT public.save_channel_integration(
      'c0000000-0000-4000-8000-000000000001', 'openrouter', true, '{}', '{}')$$,
  '22023', NULL,
  'save_channel_integration() solo acepta proveedores de canal');

-- ── RLS de workspace_settings ────────────────────────────────────────────────
INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES
  ('c0000000-0000-4000-8000-0000000000e1', 'two-c-viewer@test.local', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated'),
  ('c0000000-0000-4000-8000-0000000000e2', 'two-c-manager@test.local', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated'),
  ('c0000000-0000-4000-8000-0000000000e3', 'two-c-admin@test.local', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated'),
  ('d0000000-0000-4000-8000-0000000000e1', 'two-d@test.local', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated');
INSERT INTO public.users (id, full_name, email) VALUES
  ('c0000000-0000-4000-8000-0000000000e1', 'C viewer', 'two-c-viewer@test.local'),
  ('c0000000-0000-4000-8000-0000000000e2', 'C manager', 'two-c-manager@test.local'),
  ('c0000000-0000-4000-8000-0000000000e3', 'C admin', 'two-c-admin@test.local'),
  ('d0000000-0000-4000-8000-0000000000e1', 'D outsider', 'two-d@test.local');
INSERT INTO public.memberships (workspace_id, user_id, role, is_active) VALUES
  ('c0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-0000000000e1', 'viewer', true),
  ('c0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-0000000000e2', 'manager', true),
  ('c0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-0000000000e3', 'admin', true),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-0000000000e1', 'admin', true);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-0000000000e1","role":"authenticated"}', true);
SELECT isnt_empty(
  $$SELECT 1 FROM public.workspace_settings
    WHERE workspace_id = 'c0000000-0000-4000-8000-000000000001'$$,
  'un miembro del negocio lee su configuración');

SELECT set_config('request.jwt.claims',
  '{"sub":"d0000000-0000-4000-8000-0000000000e1","role":"authenticated"}', true);
SELECT is_empty(
  $$SELECT 1 FROM public.workspace_settings
    WHERE workspace_id = 'c0000000-0000-4000-8000-000000000001'$$,
  'un usuario de otro negocio no la ve');
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-0000000000e2","role":"authenticated"}', true);
SELECT is_empty(
  $$UPDATE public.workspace_settings SET settings = settings
     WHERE workspace_id = 'c0000000-0000-4000-8000-000000000001'
     RETURNING workspace_id$$,
  'un gerente no escribe la configuración');
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"c0000000-0000-4000-8000-0000000000e3","role":"authenticated"}', true);
SELECT isnt_empty(
  $$UPDATE public.workspace_settings SET settings = settings
     WHERE workspace_id = 'c0000000-0000-4000-8000-000000000001'
     RETURNING workspace_id$$,
  'un admin sí escribe la configuración');
RESET ROLE;

-- ── ventana de 24 h: solo WhatsApp ──────────────────────────────────────────
INSERT INTO public.contacts (id, workspace_id, phone) VALUES
  ('d0000000-0000-4000-8000-0000000000c1', 'd0000000-0000-4000-8000-000000000001', '+15550003333');
INSERT INTO public.conversations (id, workspace_id, contact_id, channel, window_expires_at) VALUES
  ('d0000000-0000-4000-8000-0000000000d1', 'd0000000-0000-4000-8000-000000000001',
   'd0000000-0000-4000-8000-0000000000c1', 'whatsapp', now() - interval '1 day'),
  ('d0000000-0000-4000-8000-0000000000d2', 'd0000000-0000-4000-8000-000000000001',
   'd0000000-0000-4000-8000-0000000000c1', 'instagram', now() - interval '1 day');

SELECT lives_ok(
  $$INSERT INTO public.messages (workspace_id, conversation_id, direction, type, body, channel)
    VALUES ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-0000000000d2',
            'out', 'text', 'respuesta por Instagram', 'instagram')$$,
  'un mensaje de Instagram sale aunque la ventana de WhatsApp esté vencida');

SELECT throws_like(
  $$INSERT INTO public.messages (workspace_id, conversation_id, direction, type, body)
    VALUES ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-0000000000d1',
            'out', 'text', 'texto libre por WhatsApp')$$,
  '%WINDOW_EXPIRED%',
  'WhatsApp sigue exigiendo plantilla pasada la ventana');

-- ── wamid único por canal ───────────────────────────────────────────────────
SELECT lives_ok(
  $$INSERT INTO public.messages (workspace_id, conversation_id, direction, type, body, wamid)
    VALUES ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-0000000000d1',
            'in', 'text', 'hola por WhatsApp', 'wm-shared-1');
    INSERT INTO public.messages (workspace_id, conversation_id, direction, type, body, channel, wamid)
    VALUES ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-0000000000d2',
            'in', 'text', 'hola por Instagram', 'instagram', 'wm-shared-1')$$,
  'el mismo id de plataforma convive en WhatsApp y en Instagram');

SELECT throws_ok(
  $$INSERT INTO public.messages (workspace_id, conversation_id, direction, type, body, wamid)
    VALUES ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-0000000000d1',
            'in', 'text', 'repetido', 'wm-shared-1')$$,
  '23505', NULL,
  'dentro del mismo canal el id sigue siendo único');

SELECT is(
  (SELECT channel FROM public.messages
    WHERE workspace_id = 'd0000000-0000-4000-8000-000000000001' AND wamid = 'wm-shared-1'
      AND conversation_id = 'd0000000-0000-4000-8000-0000000000d1'),
  'whatsapp'::public.conversation_channel,
  'un insert viejo sin canal sigue guardándose como WhatsApp');

SELECT * FROM finish();
ROLLBACK;
