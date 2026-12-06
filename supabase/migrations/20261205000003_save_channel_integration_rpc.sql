-- ============================================================
-- Migration: 20261205000003_save_channel_integration_rpc
-- Fase 4: RPC nuevo para guardar un canal, con dos puestos.
--
-- Reglas:
--   - 'zernio' ocupa su propio puesto (social). Guardarlo NO apaga el WhatsApp.
--   - 'ycloud' | 'kapso' | 'conecta' comparten el puesto WhatsApp: activar uno
--     apaga al otro (un cambio de proveedor, no un canal nuevo).
--   - Devuelve SOLO el proveedor reemplazado dentro de su puesto, o NULL. Por
--     eso guardar Zernio con Kapso activo devuelve null y deja Kapso encendido.
--
-- No recibe p_workspace_keys: la configuración del negocio ya vive en
-- workspace_settings (migración 20261205000002). El RPC viejo
-- save_whatsapp_integration se queda hasta la migración final, para poder
-- volver atrás.
-- ============================================================

CREATE OR REPLACE FUNCTION public.save_channel_integration(
  p_workspace_id uuid,
  p_provider     public.integration_provider,
  p_enabled      boolean,
  p_credentials  jsonb,
  p_config       jsonb
)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_slot            text[];
  v_active_id       uuid;
  v_active_provider text;
BEGIN
  IF p_provider::text NOT IN ('ycloud', 'kapso', 'conecta', 'zernio') THEN
    RAISE EXCEPTION 'not a channel provider: %', p_provider USING ERRCODE = '22023';
  END IF;

  -- Zernio es su propio puesto; los otros tres comparten el puesto WhatsApp.
  v_slot := CASE WHEN p_provider::text = 'zernio'
                 THEN ARRAY['zernio']
                 ELSE ARRAY['ycloud', 'kapso', 'conecta']
            END;

  -- Lock de las filas del puesto en orden fijo, para que dos guardados
  -- concurrentes hagan cola en vez de bloquearse entre sí.
  PERFORM 1
     FROM public.integrations
    WHERE workspace_id = p_workspace_id
      AND provider::text = ANY (v_slot)
    ORDER BY provider
      FOR UPDATE;

  IF p_enabled THEN
    SELECT id, provider::text
      INTO v_active_id, v_active_provider
      FROM public.integrations
     WHERE workspace_id = p_workspace_id
       AND provider::text = ANY (v_slot)
       AND provider <> p_provider
       AND enabled;

    IF v_active_id IS NOT NULL THEN
      UPDATE public.integrations
         SET enabled = false, updated_at = now()
       WHERE id = v_active_id;
    END IF;
  END IF;

  INSERT INTO public.integrations
    (workspace_id, provider, enabled, credentials, config, updated_at)
  VALUES
    (p_workspace_id, p_provider, p_enabled,
     COALESCE(p_credentials, '{}'::jsonb), COALESCE(p_config, '{}'::jsonb), now())
  ON CONFLICT (workspace_id, provider) DO UPDATE
    SET enabled     = EXCLUDED.enabled,
        credentials = EXCLUDED.credentials,
        config      = EXCLUDED.config,
        updated_at  = EXCLUDED.updated_at;

  -- Solo el proveedor reemplazado EN SU PUESTO, o NULL.
  RETURN v_active_provider;
END;
$$;

REVOKE ALL ON FUNCTION public.save_channel_integration(uuid, public.integration_provider, boolean, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_channel_integration(uuid, public.integration_provider, boolean, jsonb, jsonb)
  TO service_role;

-- ============================================================
-- End of migration: 20261205000003_save_channel_integration_rpc
-- ============================================================
