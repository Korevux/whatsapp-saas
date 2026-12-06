-- ============================================================
-- Migration: 20261205000002_workspace_settings
-- Fase 4: la configuración del negocio deja de vivir dentro de la fila del
-- canal activo y pasa a una tabla propia.
--
-- Las 10 claves (silencio, historial, traspaso, Jev…) hoy están en
-- integrations.config del canal activo. Con dos canales a la vez, leerlas de
-- "la fila activa" dejaría de tener sentido (¿cuál de las dos?). Así funcionan
-- igual con uno o con dos canales.
--
-- Se hace una copia única desde el canal activo actual. Durante una versión el
-- código lee primero esta tabla y, si no hay fila, cae a la fila del canal
-- (compatibilidad). La copia vieja dentro de integrations.config se limpia en
-- la migración final, cuando todo esté verificado.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.workspace_settings (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  settings     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.workspace_settings ENABLE ROW LEVEL SECURITY;

CREATE POLICY "workspace_settings_select_members"
  ON public.workspace_settings FOR SELECT
  USING (workspace_id IN (SELECT auth_workspace_ids()));

CREATE POLICY "workspace_settings_write_admins"
  ON public.workspace_settings FOR ALL
  USING (
    workspace_id IN (SELECT auth_workspace_ids())
    AND auth_has_role(workspace_id, ARRAY['admin']::workspace_role[])
  )
  WITH CHECK (
    workspace_id IN (SELECT auth_workspace_ids())
    AND auth_has_role(workspace_id, ARRAY['admin']::workspace_role[])
  );

DROP TRIGGER IF EXISTS trg_workspace_settings_updated_at ON public.workspace_settings;
CREATE TRIGGER trg_workspace_settings_updated_at
  BEFORE UPDATE ON public.workspace_settings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- Grants explícitos: anon no entra (la RLS ya lo dejaría sin filas, pero no
-- necesita ni la tabla); las sesiones leen todo su negocio y solo un admin
-- escribe (la policy lo impone por encima del grant).
REVOKE ALL ON public.workspace_settings FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_settings TO authenticated;
GRANT ALL ON public.workspace_settings TO service_role;

-- Copia única e idempotente de las 10 claves desde el canal activo actual.
-- Es una función para poder volver a ejecutarla (ON CONFLICT DO NOTHING) y
-- para que las pruebas pgTAP la verifiquen con datos reales.
CREATE OR REPLACE FUNCTION public.backfill_workspace_settings()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_rows integer;
BEGIN
  INSERT INTO public.workspace_settings (workspace_id, settings)
  SELECT i.workspace_id,
         COALESCE(
           jsonb_object_agg(e.key, e.value) FILTER (WHERE e.key = ANY (ARRAY[
             'buffer_silence_seconds', 'message_history_window',
             'handoff_ack_enabled', 'handoff_ack_message', 'cost_cut_handoff',
             'handoff_team_email', 'jev_enabled', 'jev_stage',
             'jev_reply', 'jev_opt_out'
           ])),
           '{}'::jsonb
         )
    FROM public.integrations i
    CROSS JOIN LATERAL jsonb_each(i.config) e
   WHERE i.enabled
     AND i.provider IN ('ycloud', 'kapso', 'conecta', 'zernio')
   GROUP BY i.workspace_id
  ON CONFLICT (workspace_id) DO NOTHING;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.backfill_workspace_settings() FROM PUBLIC, anon, authenticated;

-- La copia se hace ahora, al aplicar la migración.
SELECT public.backfill_workspace_settings();

-- ============================================================
-- End of migration: 20261205000002_workspace_settings
-- ============================================================
