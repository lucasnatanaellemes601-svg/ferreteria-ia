-- Confirmaciones trazables de ventas originadas en la actividad del mostrador.
-- No modifica el inventario de Gestión ni el stock del catálogo.

ALTER TABLE public.detalle_actividades_mostrador
  ADD COLUMN IF NOT EXISTS precio_venta_confirmado NUMERIC(12,2)
    CHECK (precio_venta_confirmado IS NULL OR precio_venta_confirmado > 0),
  ADD COLUMN IF NOT EXISTS total_venta_confirmado NUMERIC(14,2)
    CHECK (total_venta_confirmado IS NULL OR total_venta_confirmado > 0),
  ADD COLUMN IF NOT EXISTS venta_confirmada_por UUID REFERENCES public.usuarios(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS venta_confirmada_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS estado_actualizado_por UUID REFERENCES public.usuarios(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS estado_actualizado_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.actividad_item_eventos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id UUID NOT NULL REFERENCES public.detalle_actividades_mostrador(id) ON DELETE CASCADE,
  actividad_id UUID NOT NULL REFERENCES public.actividades_mostrador(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL REFERENCES public.usuarios(id),
  tipo TEXT NOT NULL CHECK (tipo IN ('estado_actualizado', 'venta_confirmada', 'importe_completado')),
  estado_anterior TEXT,
  estado_nuevo TEXT NOT NULL,
  precio_unitario NUMERIC(12,2),
  total NUMERIC(14,2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_actividad_item_eventos_fecha
  ON public.actividad_item_eventos (actividad_id, created_at DESC);

ALTER TABLE public.actividad_item_eventos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.actividad_item_eventos FROM anon, authenticated;
GRANT SELECT ON public.actividad_item_eventos TO authenticated;

DROP POLICY IF EXISTS actividades_mostrador_read ON public.actividades_mostrador;
CREATE POLICY actividades_mostrador_read ON public.actividades_mostrador
  FOR SELECT TO authenticated
  USING (vendedor_id = (SELECT auth.uid()) OR public.es_admin());

DROP POLICY IF EXISTS detalle_actividades_mostrador_read ON public.detalle_actividades_mostrador;
CREATE POLICY detalle_actividades_mostrador_read ON public.detalle_actividades_mostrador
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.actividades_mostrador a
      WHERE a.id = actividad_id
        AND (a.vendedor_id = (SELECT auth.uid()) OR public.es_admin())
    )
  );

DROP POLICY IF EXISTS actividad_item_eventos_read ON public.actividad_item_eventos;
CREATE POLICY actividad_item_eventos_read ON public.actividad_item_eventos
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.actividades_mostrador a
      WHERE a.id = actividad_id
        AND (a.vendedor_id = (SELECT auth.uid()) OR public.es_admin())
    )
  );

CREATE OR REPLACE FUNCTION public.actualizar_estado_actividad_item(p_item_id UUID, p_estado TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actividad_id UUID;
  v_owner_id UUID;
  v_estado_anterior TEXT;
  v_precio_anterior NUMERIC(12,2);
  v_total_anterior NUMERIC(14,2);
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Se necesita iniciar sesión';
  END IF;
  IF p_estado IS NULL OR p_estado NOT IN ('consulta', 'disponible_confirmado', 'faltante_confirmado', 'descartado') THEN
    RAISE EXCEPTION 'El estado solicitado no es válido';
  END IF;

  SELECT d.actividad_id, a.vendedor_id, d.estado, d.precio_venta_confirmado, d.total_venta_confirmado
    INTO v_actividad_id, v_owner_id, v_estado_anterior, v_precio_anterior, v_total_anterior
    FROM public.detalle_actividades_mostrador d
    JOIN public.actividades_mostrador a ON a.id = d.actividad_id
   WHERE d.id = p_item_id AND d.estado <> 'presupuesto'
   FOR UPDATE OF d;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No se encontró el artículo o es parte de un presupuesto';
  END IF;
  IF v_owner_id <> auth.uid() AND NOT public.es_admin() THEN
    RAISE EXCEPTION 'Solo el vendedor responsable o un administrador puede actualizar este registro';
  END IF;
  IF v_estado_anterior = 'venta_confirmada' AND NOT public.es_admin() THEN
    RAISE EXCEPTION 'Solo un administrador puede corregir una venta confirmada';
  END IF;

  UPDATE public.detalle_actividades_mostrador
     SET estado = p_estado,
         estado_actualizado_por = auth.uid(),
         estado_actualizado_at = NOW(),
         precio_venta_confirmado = NULL,
         total_venta_confirmado = NULL,
         venta_confirmada_por = NULL,
         venta_confirmada_at = NULL
   WHERE id = p_item_id;

  INSERT INTO public.actividad_item_eventos (
    item_id, actividad_id, actor_id, tipo, estado_anterior, estado_nuevo, precio_unitario, total
  ) VALUES (
    p_item_id, v_actividad_id, auth.uid(), 'estado_actualizado', v_estado_anterior, p_estado,
    v_precio_anterior, v_total_anterior
  );

  RETURN p_estado;
END;
$$;

CREATE OR REPLACE FUNCTION public.confirmar_venta_actividad_item(p_item_id UUID, p_precio_unitario NUMERIC)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actividad_id UUID;
  v_owner_id UUID;
  v_estado TEXT;
  v_cantidad NUMERIC(12,2);
  v_precio NUMERIC(12,2);
  v_total NUMERIC(14,2);
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Se necesita iniciar sesión';
  END IF;

  SELECT d.actividad_id, a.vendedor_id, d.estado, d.cantidad, d.total_venta_confirmado
    INTO v_actividad_id, v_owner_id, v_estado, v_cantidad, v_total
    FROM public.detalle_actividades_mostrador d
    JOIN public.actividades_mostrador a ON a.id = d.actividad_id
   WHERE d.id = p_item_id
   FOR UPDATE OF d;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No se encontró el artículo';
  END IF;
  IF v_owner_id <> auth.uid() AND NOT public.es_admin() THEN
    RAISE EXCEPTION 'Solo el vendedor responsable o un administrador puede confirmar esta venta';
  END IF;

  -- Reintentos de red no duplican la venta ni permiten alterar el importe ya cerrado.
  IF v_estado = 'venta_confirmada' THEN
    IF v_total IS NULL AND public.es_admin() THEN
      IF p_precio_unitario IS NULL OR p_precio_unitario <= 0 OR p_precio_unitario > 1000000000 THEN
        RAISE EXCEPTION 'Ingresá el precio final cobrado por unidad';
      END IF;
      v_precio := ROUND(p_precio_unitario, 2);
      v_total := ROUND(v_precio * v_cantidad, 2);
      UPDATE public.detalle_actividades_mostrador
         SET precio_venta_confirmado = v_precio,
             total_venta_confirmado = v_total,
             venta_confirmada_por = auth.uid(),
             venta_confirmada_at = NOW(),
             estado_actualizado_por = auth.uid(),
             estado_actualizado_at = NOW()
       WHERE id = p_item_id;
      INSERT INTO public.actividad_item_eventos (
        item_id, actividad_id, actor_id, tipo, estado_anterior, estado_nuevo, precio_unitario, total
      ) VALUES (
        p_item_id, v_actividad_id, auth.uid(), 'importe_completado', v_estado, v_estado, v_precio, v_total
      );
      RETURN jsonb_build_object('estado', v_estado, 'total', v_total, 'repetida', TRUE, 'corregida', TRUE);
    END IF;
    RETURN jsonb_build_object('estado', v_estado, 'total', v_total, 'repetida', TRUE);
  END IF;
  IF v_estado IN ('presupuesto', 'descartado', 'faltante_pendiente', 'faltante_confirmado') THEN
    RAISE EXCEPTION 'Este artículo está marcado como presupuesto, descartado o faltante; revisá la alternativa vendida';
  END IF;
  IF p_precio_unitario IS NULL OR p_precio_unitario <= 0 OR p_precio_unitario > 1000000000 THEN
    RAISE EXCEPTION 'Ingresá el precio final cobrado por unidad';
  END IF;

  v_precio := ROUND(p_precio_unitario, 2);
  v_total := ROUND(v_precio * v_cantidad, 2);

  UPDATE public.detalle_actividades_mostrador
     SET estado = 'venta_confirmada',
         precio_venta_confirmado = v_precio,
         total_venta_confirmado = v_total,
         venta_confirmada_por = auth.uid(),
         venta_confirmada_at = NOW(),
         estado_actualizado_por = auth.uid(),
         estado_actualizado_at = NOW()
   WHERE id = p_item_id;

  INSERT INTO public.actividad_item_eventos (
    item_id, actividad_id, actor_id, tipo, estado_anterior, estado_nuevo, precio_unitario, total
  ) VALUES (
    p_item_id, v_actividad_id, auth.uid(), 'venta_confirmada', v_estado, 'venta_confirmada', v_precio, v_total
  );

  RETURN jsonb_build_object('estado', 'venta_confirmada', 'total', v_total, 'repetida', FALSE);
END;
$$;

REVOKE ALL ON FUNCTION public.actualizar_estado_actividad_item(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirmar_venta_actividad_item(UUID, NUMERIC) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.actualizar_estado_actividad_item(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.confirmar_venta_actividad_item(UUID, NUMERIC) TO authenticated;
