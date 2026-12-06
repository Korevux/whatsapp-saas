-- ============================================================
-- Migration: 20261205000001_integrations_two_slots
-- Fase 4: dos puestos independientes por negocio.
--
--   Puesto WhatsApp → máximo 1 activo entre ycloud | kapso | conecta
--   Puesto social   → máximo 1 activo: zernio (Instagram/Facebook)
--
-- Los dos puestos pueden estar activos a la vez. El índice viejo mezclaba los
-- cuatro proveedores, así que activar Zernio apagaba el WhatsApp del negocio.
--
-- No hay pérdida de datos: el índice viejo ya garantizaba como máximo una fila
-- activa entre los cuatro, y esa fila cumple el índice nuevo de su puesto.
-- El índice del CRM (uq_integrations_one_active_crm) no se toca.
-- ============================================================

DROP INDEX IF EXISTS public.uq_integrations_one_active_whatsapp;

-- Un solo WhatsApp activo por negocio.
CREATE UNIQUE INDEX uq_integrations_one_active_whatsapp
  ON public.integrations (workspace_id)
  WHERE enabled AND provider IN ('ycloud', 'kapso', 'conecta');

-- Un solo Zernio activo por negocio.
CREATE UNIQUE INDEX uq_integrations_one_active_social
  ON public.integrations (workspace_id)
  WHERE enabled AND provider = 'zernio';

-- ============================================================
-- End of migration: 20261205000001_integrations_two_slots
-- ============================================================
