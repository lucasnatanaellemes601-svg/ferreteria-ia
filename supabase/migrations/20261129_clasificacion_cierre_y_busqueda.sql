-- Clasificacion segura, jornada operativa y cierre automatico de mostrador.
-- No ajusta inventario ni confirma ventas automaticamente.

BEGIN;

-- La jornada empieza a las 21:00 de Obera. Una atencion posterior a las 21:00
-- pertenece al nuevo dia operativo.
ALTER TABLE public.actividades_mostrador
  ADD COLUMN IF NOT EXISTS dia_operativo DATE;

UPDATE public.actividades_mostrador
   SET dia_operativo = CASE
     WHEN EXTRACT(HOUR FROM created_at AT TIME ZONE 'America/Argentina/Buenos_Aires') >= 21
       THEN (created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::DATE + 1
     ELSE (created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::DATE
   END
 WHERE dia_operativo IS NULL;

ALTER TABLE public.actividades_mostrador
  ALTER COLUMN dia_operativo SET DEFAULT (
    CASE
      WHEN EXTRACT(HOUR FROM NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires') >= 21
        THEN (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::DATE + 1
      ELSE (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::DATE
    END
  ),
  ALTER COLUMN dia_operativo SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_actividades_mostrador_dia_operativo
  ON public.actividades_mostrador (dia_operativo, created_at DESC);

-- Nuevas atenciones sin compra quedan diferenciadas de consultas y faltantes.
ALTER TABLE public.detalle_actividades_mostrador
  DROP CONSTRAINT IF EXISTS detalle_actividades_mostrador_intencion_ia_check,
  DROP CONSTRAINT IF EXISTS detalle_actividades_mostrador_estado_check;

ALTER TABLE public.detalle_actividades_mostrador
  ADD CONSTRAINT detalle_actividades_mostrador_intencion_ia_check
    CHECK (intencion_ia IN ('CONSULTA', 'VENTA', 'FALTANTE', 'NO_VENTA')),
  ADD CONSTRAINT detalle_actividades_mostrador_estado_check
    CHECK (estado IN (
      'consulta', 'presupuesto', 'disponible_confirmado', 'venta_pendiente', 'venta_confirmada',
      'faltante_pendiente', 'faltante_confirmado', 'no_venta_pendiente', 'no_venta_confirmada', 'descartado'
    ));

CREATE OR REPLACE FUNCTION public.registrar_actividad_mostrador(p_evento JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actividad_id UUID;
  v_item JSONB;
  v_orden INT;
  v_items JSONB;
  v_intencion TEXT;
  v_estado TEXT;
  v_descripcion TEXT;
  v_producto_id UUID;
  v_codigo TEXT;
  v_unidad TEXT;
  v_stock NUMERIC(12,2);
  v_stock_estado TEXT;
  v_precio NUMERIC(12,2);
  v_cantidad NUMERIC(12,2);
  v_similitud REAL;
  v_presupuesto BOOLEAN;
  v_origen TEXT;
  v_texto TEXT;
  v_nombre TEXT;
  v_ids JSONB;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Se necesita iniciar sesion';
  END IF;
  IF jsonb_typeof(p_evento) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'La actividad no tiene un formato valido';
  END IF;

  v_items := COALESCE(p_evento->'items', '[]'::JSONB);
  IF jsonb_typeof(v_items) IS DISTINCT FROM 'array' OR jsonb_array_length(v_items) > 20 THEN
    RAISE EXCEPTION 'La lista de articulos no es valida';
  END IF;

  v_origen := COALESCE(p_evento->>'origen', 'texto');
  IF v_origen NOT IN ('audio', 'texto', 'manual') THEN
    RAISE EXCEPTION 'El origen de la actividad no es valido';
  END IF;
  v_texto := LEFT(COALESCE(p_evento->>'texto', ''), 1000);
  v_presupuesto := COALESCE((p_evento->>'solicita_presupuesto')::BOOLEAN, FALSE);

  SELECT COALESCE(NULLIF(BTRIM(u.nombre), ''), NULLIF(u.email, ''), 'Vendedor')
    INTO v_nombre
    FROM public.usuarios u
   WHERE u.id = auth.uid();
  IF v_nombre IS NULL THEN
    RAISE EXCEPTION 'No existe el perfil del usuario';
  END IF;

  INSERT INTO public.actividades_mostrador (
    vendedor_id, vendedor_nombre, origen, texto_original, solicita_presupuesto
  ) VALUES (
    auth.uid(), LEFT(v_nombre, 120), v_origen, v_texto, v_presupuesto
  ) RETURNING id INTO v_actividad_id;

  FOR v_item, v_orden IN
    SELECT e.value, e.ordinality::INT
      FROM jsonb_array_elements(v_items) WITH ORDINALITY AS e(value, ordinality)
  LOOP
    v_intencion := COALESCE(v_item->>'intencion_ia', 'CONSULTA');
    IF v_intencion NOT IN ('CONSULTA', 'VENTA', 'FALTANTE', 'NO_VENTA') THEN
      RAISE EXCEPTION 'La intencion de un articulo no es valida';
    END IF;
    v_descripcion := LEFT(BTRIM(COALESCE(v_item->>'descripcion', '')), 200);
    IF v_descripcion = '' THEN
      RAISE EXCEPTION 'Cada articulo necesita una descripcion';
    END IF;
    v_cantidad := COALESCE(NULLIF(v_item->>'cantidad', '')::NUMERIC, 1);
    IF v_cantidad <= 0 OR v_cantidad > 1000000 THEN
      RAISE EXCEPTION 'La cantidad de un articulo no es valida';
    END IF;
    v_similitud := NULLIF(v_item->>'similitud', '')::REAL;
    v_producto_id := NULLIF(v_item->>'producto_id', '')::UUID;
    v_codigo := '';
    v_unidad := LEFT(COALESCE(v_item->>'unidad', ''), 50);
    v_stock := NULL;
    v_stock_estado := NULL;
    v_precio := NULL;

    IF v_producto_id IS NOT NULL THEN
      SELECT p.codigo, p.unidad, p.stock_gestion, p.estado_stock_gestion, p.precio_lista1_con_iva
        INTO v_codigo, v_unidad, v_stock, v_stock_estado, v_precio
        FROM public.productos p
       WHERE p.id = v_producto_id AND p.activo = TRUE;
      IF NOT FOUND THEN
        v_producto_id := NULL;
        v_codigo := '';
        v_stock := NULL;
        v_stock_estado := NULL;
        v_precio := NULL;
      END IF;
    END IF;

    IF v_presupuesto THEN
      v_estado := 'presupuesto';
    ELSIF v_intencion = 'VENTA' THEN
      v_estado := 'venta_pendiente';
    ELSIF v_intencion = 'FALTANTE' THEN
      v_estado := 'faltante_pendiente';
    ELSIF v_intencion = 'NO_VENTA' THEN
      v_estado := 'no_venta_pendiente';
    ELSE
      v_estado := 'consulta';
    END IF;

    INSERT INTO public.detalle_actividades_mostrador (
      actividad_id, orden, producto_id, codigo_snapshot, descripcion_snapshot,
      cantidad, unidad, intencion_ia, estado, similitud_match,
      stock_gestion_snapshot, stock_estado_snapshot, precio_snapshot
    ) VALUES (
      v_actividad_id, v_orden, v_producto_id, COALESCE(v_codigo, ''), v_descripcion,
      v_cantidad, COALESCE(v_unidad, ''), v_intencion, v_estado, v_similitud,
      v_stock, v_stock_estado, v_precio
    );
  END LOOP;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', d.id) ORDER BY d.orden), '[]'::JSONB)
    INTO v_ids
    FROM public.detalle_actividades_mostrador d
   WHERE d.actividad_id = v_actividad_id;

  RETURN jsonb_build_object('actividad_id', v_actividad_id, 'items', v_ids);
END;
$$;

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
    RAISE EXCEPTION 'Se necesita iniciar sesion';
  END IF;
  IF p_estado IS NULL OR p_estado NOT IN (
    'consulta', 'disponible_confirmado', 'faltante_confirmado', 'no_venta_confirmada', 'descartado'
  ) THEN
    RAISE EXCEPTION 'El estado solicitado no es valido';
  END IF;

  SELECT d.actividad_id, a.vendedor_id, d.estado, d.precio_venta_confirmado, d.total_venta_confirmado
    INTO v_actividad_id, v_owner_id, v_estado_anterior, v_precio_anterior, v_total_anterior
    FROM public.detalle_actividades_mostrador d
    JOIN public.actividades_mostrador a ON a.id = d.actividad_id
   WHERE d.id = p_item_id AND d.estado <> 'presupuesto'
   FOR UPDATE OF d;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No se encontro el articulo o es parte de un presupuesto';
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
    RAISE EXCEPTION 'Se necesita iniciar sesion';
  END IF;

  SELECT d.actividad_id, a.vendedor_id, d.estado, d.cantidad, d.total_venta_confirmado
    INTO v_actividad_id, v_owner_id, v_estado, v_cantidad, v_total
    FROM public.detalle_actividades_mostrador d
    JOIN public.actividades_mostrador a ON a.id = d.actividad_id
   WHERE d.id = p_item_id
   FOR UPDATE OF d;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No se encontro el articulo';
  END IF;
  IF v_owner_id <> auth.uid() AND NOT public.es_admin() THEN
    RAISE EXCEPTION 'Solo el vendedor responsable o un administrador puede confirmar esta venta';
  END IF;

  IF v_estado = 'venta_confirmada' THEN
    IF v_total IS NULL AND public.es_admin() THEN
      IF p_precio_unitario IS NULL OR p_precio_unitario <= 0 OR p_precio_unitario > 1000000000 THEN
        RAISE EXCEPTION 'Ingresa el precio final cobrado por unidad';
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

  IF v_estado IN ('presupuesto', 'descartado', 'faltante_pendiente', 'faltante_confirmado', 'no_venta_pendiente', 'no_venta_confirmada') THEN
    RAISE EXCEPTION 'Este articulo esta marcado como presupuesto, descartado, faltante o no concretado';
  END IF;
  IF p_precio_unitario IS NULL OR p_precio_unitario <= 0 OR p_precio_unitario > 1000000000 THEN
    RAISE EXCEPTION 'Ingresa el precio final cobrado por unidad';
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

REVOKE ALL ON FUNCTION public.registrar_actividad_mostrador(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.actualizar_estado_actividad_item(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirmar_venta_actividad_item(UUID, NUMERIC) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.registrar_actividad_mostrador(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.actualizar_estado_actividad_item(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.confirmar_venta_actividad_item(UUID, NUMERIC) TO authenticated;

-- Normaliza milimetros y rangos escritos en voz: "9 milimetros, 16 a 27"
-- coincide con el nombre de catalogo "9MM 16-27" sin borrar las medidas.
CREATE OR REPLACE FUNCTION public.normalizar_texto_catalogo(p_texto TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT BTRIM(regexp_replace(
    regexp_replace(
      translate(lower(COALESCE(p_texto, '')), 'áéíóúüñ', 'aeiouun'),
      '[^[:alnum:]-]+', ' ', 'g'
    ),
    '[[:space:]]+', ' ', 'g'
  ));
$$;

REVOKE ALL ON FUNCTION public.normalizar_texto_catalogo(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.normalizar_texto_catalogo(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.buscar_catalogo_mostrador(
  texto_busqueda TEXT,
  max_resultados INT DEFAULT 5
)
RETURNS TABLE (
    producto_id UUID,
    codigo TEXT,
    nombre TEXT,
    unidad TEXT,
    precio_lista1_con_iva NUMERIC,
    codigo_iva TEXT,
    stock_gestion NUMERIC,
    estado_stock_gestion TEXT,
    deposito_gestion TEXT,
    corte_stock_gestion TEXT,
    similitud REAL
)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH raw AS (
    SELECT public.normalizar_texto_catalogo(COALESCE(texto_busqueda, '')) AS original,
           public.normalizar_texto_catalogo(COALESCE(texto_busqueda, '')) AS texto
  ), busqueda AS (
    SELECT original,
           BTRIM(regexp_replace(
             regexp_replace(
               regexp_replace(texto, '([0-9]+)[[:space:]]*(milimetros?|mm)', '\1mm', 'g'),
               '([0-9]+)[[:space:]]*(a|al|hasta)[[:space:]]*([0-9]+)', '\1-\3', 'g'
             ),
             '[^[:alnum:]-]+', ' ', 'g'
           )) AS texto
      FROM raw
  ), token_busqueda AS (
    SELECT DISTINCT token
      FROM busqueda b
      CROSS JOIN LATERAL regexp_split_to_table(b.texto, '[[:space:]]+') AS t(token)
     WHERE length(token) > 1 AND token NOT IN ('de', 'del', 'la', 'el', 'un', 'una', 'por', 'para', 'con')
  ), consulta AS (
    SELECT b.original, b.texto,
           COALESCE((SELECT count(*) FROM token_busqueda), 0) AS token_count
      FROM busqueda b
  ), alias_puntajes AS (
    SELECT a.producto_id,
           max(GREATEST(
             extensions.similarity(n.alias_norm, q.texto),
             extensions.word_similarity(q.texto, n.alias_norm),
             CASE WHEN q.token_count > 0 THEN (
               SELECT count(*)::REAL / q.token_count
                 FROM token_busqueda t
                WHERE position(' ' || t.token || ' ' IN ' ' || n.alias_norm || ' ') > 0
             ) ELSE 0.0::REAL END
           ))::REAL AS score_alias
      FROM public.alias_productos a
      CROSS JOIN consulta q
      CROSS JOIN LATERAL (
        SELECT BTRIM(regexp_replace(
          regexp_replace(
            regexp_replace(public.normalizar_texto_catalogo(a.alias), '([0-9]+)[[:space:]]*(milimetros?|mm)', '\1mm', 'g'),
            '([0-9]+)[[:space:]]*(a|al|hasta)[[:space:]]*([0-9]+)', '\1-\3', 'g'
          ),
          '[^[:alnum:]-]+', ' ', 'g'
        )) AS alias_norm
      ) n
     GROUP BY a.producto_id
  ), nombres AS (
    SELECT p.id AS producto_id,
           p.codigo,
           p.nombre,
           p.unidad,
           p.precio_lista1_con_iva,
           p.codigo_iva,
           p.stock_gestion,
           p.estado_stock_gestion,
           p.deposito_gestion,
           p.corte_stock_gestion,
           BTRIM(regexp_replace(
             regexp_replace(
               regexp_replace(public.normalizar_texto_catalogo(p.nombre), '([0-9]+)[[:space:]]*(milimetros?|mm)', '\1mm', 'g'),
               '([0-9]+)[[:space:]]*(a|al|hasta)[[:space:]]*([0-9]+)', '\1-\3', 'g'
             ),
             '[^[:alnum:]-]+', ' ', 'g'
           )) AS nombre_norm,
           q.texto AS consulta_norm,
           q.token_count,
           ap.score_alias
      FROM public.productos p
      CROSS JOIN consulta q
      LEFT JOIN alias_puntajes ap ON ap.producto_id = p.id
     WHERE p.activo = TRUE AND q.texto <> ''
  ), puntajes AS (
    SELECT n.*,
      GREATEST(
        CASE WHEN public.normalizar_texto_catalogo(n.codigo) = q.original THEN 1.0::REAL ELSE 0.0::REAL END,
        extensions.similarity(n.nombre_norm, n.consulta_norm),
        extensions.word_similarity(n.consulta_norm, n.nombre_norm),
        CASE WHEN n.token_count > 0 THEN (
          SELECT count(*)::REAL / n.token_count
            FROM token_busqueda t
           WHERE position(' ' || t.token || ' ' IN ' ' || n.nombre_norm || ' ') > 0
        ) ELSE 0.0::REAL END,
        COALESCE(n.score_alias, 0.0::REAL)
      )::REAL AS score
    FROM nombres n
    CROSS JOIN consulta q
  )
  SELECT p.producto_id, p.codigo, p.nombre, p.unidad,
         p.precio_lista1_con_iva, p.codigo_iva, p.stock_gestion,
         p.estado_stock_gestion, p.deposito_gestion, p.corte_stock_gestion,
         p.score
    FROM puntajes p
   WHERE p.score >= 0.15
   ORDER BY p.score DESC, p.codigo
   LIMIT LEAST(GREATEST(COALESCE(max_resultados, 5), 1), 10);
$$;

REVOKE ALL ON FUNCTION public.buscar_catalogo_mostrador(TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_catalogo_mostrador(TEXT, INT) TO authenticated;

-- Cierres idempotentes, con filas ya consolidadas para que el informe no
-- dependa de cálculos del navegador al abrir la aplicación.
CREATE TABLE IF NOT EXISTS public.cierres_diarios_mostrador (
  fecha_operativa DATE PRIMARY KEY,
  cerrado_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resumen JSONB NOT NULL DEFAULT '{}'::JSONB
);

ALTER TABLE public.cierres_diarios_mostrador ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cierres_diarios_mostrador FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.cierres_diarios_mostrador TO authenticated;
DROP POLICY IF EXISTS cierres_diarios_mostrador_read_admin ON public.cierres_diarios_mostrador;
CREATE POLICY cierres_diarios_mostrador_read_admin
  ON public.cierres_diarios_mostrador
  FOR SELECT TO authenticated
  USING (public.es_admin());

CREATE OR REPLACE FUNCTION public.cerrar_jornada_mostrador(p_dia DATE DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_dia DATE := COALESCE(p_dia, (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::DATE);
  v_resumen JSONB;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.es_admin() THEN
    RAISE EXCEPTION 'Solo el administrador puede solicitar un cierre manual';
  END IF;
  -- El job se ejecuta cada hora, pero hace trabajo solo a las 21:00 locales.
  IF auth.uid() IS NULL AND EXTRACT(HOUR FROM NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires') <> 21 THEN
    RETURN jsonb_build_object('cerrado', FALSE, 'motivo', 'fuera_del_horario_de_cierre');
  END IF;

  SELECT jsonb_build_object(
    'fecha_operativa', v_dia,
    'atenciones', COALESCE((SELECT count(*) FROM public.actividades_mostrador a WHERE a.dia_operativo = v_dia), 0),
    'presupuestos_solicitados', COALESCE((SELECT count(*) FROM public.actividades_mostrador a WHERE a.dia_operativo = v_dia AND a.solicita_presupuesto), 0),
    'presupuestos_guardados', COALESCE((
      SELECT count(*) FROM public.presupuestos p
       WHERE CASE
         WHEN EXTRACT(HOUR FROM p.updated_at AT TIME ZONE 'America/Argentina/Buenos_Aires') >= 21
           THEN (p.updated_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::DATE + 1
         ELSE (p.updated_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::DATE
       END = v_dia
    ), 0),
    'lista_presupuestos', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'numero', p.numero, 'cliente', p.cliente,
        'vendedor', COALESCE(NULLIF(BTRIM(p.vendedor), ''), NULLIF(BTRIM(u.nombre), ''), u.email, 'Vendedor'),
        'estado', p.estado, 'total', p.total, 'actualizado_at', p.updated_at,
        'items', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'codigo', d.codigo_snapshot, 'descripcion', d.descripcion_snapshot,
            'cantidad', d.cantidad, 'unidad', d.unidad, 'subtotal', d.subtotal
          ) ORDER BY d.created_at, d.id)
            FROM public.detalle_presupuestos d
           WHERE d.presupuesto_id = p.id
        ), '[]'::JSONB)
      ) ORDER BY p.updated_at DESC)
        FROM public.presupuestos p
        LEFT JOIN public.usuarios u ON u.id = p.creado_por
       WHERE CASE
         WHEN EXTRACT(HOUR FROM p.updated_at AT TIME ZONE 'America/Argentina/Buenos_Aires') >= 21
           THEN (p.updated_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::DATE + 1
         ELSE (p.updated_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::DATE
       END = v_dia
    ), '[]'::JSONB),
    'consultas', COALESCE((SELECT count(*) FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id WHERE a.dia_operativo = v_dia AND d.estado = 'consulta'), 0),
    'disponibilidad_confirmada', COALESCE((SELECT count(*) FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id WHERE a.dia_operativo = v_dia AND d.estado = 'disponible_confirmado'), 0),
    'ventas_confirmadas', COALESCE((SELECT count(DISTINCT d.actividad_id) FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id WHERE a.dia_operativo = v_dia AND d.estado = 'venta_confirmada'), 0),
    'renglones_vendidos', COALESCE((SELECT count(*) FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id WHERE a.dia_operativo = v_dia AND d.estado = 'venta_confirmada'), 0),
    'importe_confirmado', COALESCE((SELECT sum(d.total_venta_confirmado) FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id WHERE a.dia_operativo = v_dia AND d.estado = 'venta_confirmada'), 0),
    'faltantes_confirmados', COALESCE((SELECT count(*) FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id WHERE a.dia_operativo = v_dia AND d.estado = 'faltante_confirmado'), 0),
    'no_ventas_confirmadas', COALESCE((SELECT count(*) FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id WHERE a.dia_operativo = v_dia AND d.estado = 'no_venta_confirmada'), 0),
    'pendientes_revision', COALESCE((SELECT count(*) FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id WHERE a.dia_operativo = v_dia AND d.estado IN ('venta_pendiente', 'faltante_pendiente', 'no_venta_pendiente')), 0),
    'por_vendedor', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', t.vendedor_id, 'nombre', t.nombre, 'atenciones', t.atenciones,
        'presupuestos', t.presupuestos, 'consultas', t.consultas,
        'atenciones_con_venta', t.atenciones_con_venta, 'ventas', t.ventas,
        'importe', t.importe, 'faltantes', t.faltantes, 'no_concretadas', t.no_concretadas
      ) ORDER BY t.importe DESC, t.nombre)
      FROM (
        SELECT COALESCE(a.vendedor_voz_id, a.vendedor_id)::TEXT AS vendedor_id,
               COALESCE(NULLIF(BTRIM(a.vendedor_voz_nombre), ''), NULLIF(BTRIM(a.vendedor_nombre), ''), 'Vendedor') AS nombre,
               count(DISTINCT a.id) AS atenciones,
               count(DISTINCT a.id) FILTER (WHERE a.solicita_presupuesto) AS presupuestos,
               count(d.id) FILTER (WHERE d.estado = 'consulta') AS consultas,
               count(DISTINCT a.id) FILTER (WHERE d.estado = 'venta_confirmada') AS atenciones_con_venta,
               count(d.id) FILTER (WHERE d.estado = 'venta_confirmada') AS ventas,
               COALESCE(sum(d.total_venta_confirmado) FILTER (WHERE d.estado = 'venta_confirmada'), 0) AS importe,
               count(d.id) FILTER (WHERE d.estado = 'faltante_confirmado') AS faltantes,
               count(d.id) FILTER (WHERE d.estado = 'no_venta_confirmada') AS no_concretadas
          FROM public.actividades_mostrador a
          LEFT JOIN public.detalle_actividades_mostrador d ON d.actividad_id = a.id
         WHERE a.dia_operativo = v_dia
         GROUP BY COALESCE(a.vendedor_voz_id, a.vendedor_id),
                  COALESCE(NULLIF(BTRIM(a.vendedor_voz_nombre), ''), NULLIF(BTRIM(a.vendedor_nombre), ''), 'Vendedor')
      ) t
    ), '[]'::JSONB),
    'productos_vendidos', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('codigo', t.codigo, 'descripcion', t.descripcion, 'cantidad', t.cantidad, 'unidad', t.unidad, 'importe', t.importe) ORDER BY t.descripcion)
        FROM (SELECT d.codigo_snapshot AS codigo, d.descripcion_snapshot AS descripcion, sum(d.cantidad) AS cantidad, max(d.unidad) AS unidad, sum(d.total_venta_confirmado) AS importe
                FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id
               WHERE a.dia_operativo = v_dia AND d.estado = 'venta_confirmada'
               GROUP BY d.codigo_snapshot, d.descripcion_snapshot) t
    ), '[]'::JSONB),
    'productos_faltantes', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('codigo', t.codigo, 'descripcion', t.descripcion, 'cantidad', t.cantidad, 'unidad', t.unidad, 'importe', 0) ORDER BY t.descripcion)
        FROM (SELECT d.codigo_snapshot AS codigo, d.descripcion_snapshot AS descripcion, sum(d.cantidad) AS cantidad, max(d.unidad) AS unidad
                FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id
               WHERE a.dia_operativo = v_dia AND d.estado = 'faltante_confirmado'
               GROUP BY d.codigo_snapshot, d.descripcion_snapshot) t
    ), '[]'::JSONB),
    'productos_no_concretados', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('codigo', t.codigo, 'descripcion', t.descripcion, 'cantidad', t.cantidad, 'unidad', t.unidad, 'importe', 0) ORDER BY t.descripcion)
        FROM (SELECT d.codigo_snapshot AS codigo, d.descripcion_snapshot AS descripcion, sum(d.cantidad) AS cantidad, max(d.unidad) AS unidad
                FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id
               WHERE a.dia_operativo = v_dia AND d.estado = 'no_venta_confirmada'
               GROUP BY d.codigo_snapshot, d.descripcion_snapshot) t
    ), '[]'::JSONB),
    'productos_disponibles', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('codigo', t.codigo, 'descripcion', t.descripcion, 'cantidad', t.cantidad, 'unidad', t.unidad, 'importe', 0) ORDER BY t.descripcion)
        FROM (SELECT d.codigo_snapshot AS codigo, d.descripcion_snapshot AS descripcion, sum(d.cantidad) AS cantidad, max(d.unidad) AS unidad
                FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id
               WHERE a.dia_operativo = v_dia AND d.estado = 'disponible_confirmado'
               GROUP BY d.codigo_snapshot, d.descripcion_snapshot) t
    ), '[]'::JSONB),
    'productos_consultados', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('codigo', t.codigo, 'descripcion', t.descripcion, 'cantidad', t.cantidad, 'unidad', t.unidad, 'importe', 0) ORDER BY t.descripcion)
        FROM (SELECT d.codigo_snapshot AS codigo, d.descripcion_snapshot AS descripcion, sum(d.cantidad) AS cantidad, max(d.unidad) AS unidad
                FROM public.detalle_actividades_mostrador d JOIN public.actividades_mostrador a ON a.id = d.actividad_id
               WHERE a.dia_operativo = v_dia AND d.estado = 'consulta'
               GROUP BY d.codigo_snapshot, d.descripcion_snapshot) t
    ), '[]'::JSONB)
  ) INTO v_resumen;

  INSERT INTO public.cierres_diarios_mostrador (fecha_operativa, cerrado_at, resumen)
  VALUES (v_dia, NOW(), v_resumen)
  ON CONFLICT (fecha_operativa) DO UPDATE
    SET cerrado_at = EXCLUDED.cerrado_at,
        resumen = EXCLUDED.resumen;

  RETURN jsonb_build_object('cerrado', TRUE, 'fecha_operativa', v_dia, 'resumen', v_resumen);
END;
$$;

REVOKE ALL ON FUNCTION public.cerrar_jornada_mostrador(DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cerrar_jornada_mostrador(DATE) TO authenticated;

-- pg_cron corre cada hora y la funcion solo genera cierre a las 21:00 locales.
CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ferremel-cierre-diario-21h') THEN
    PERFORM cron.unschedule('ferremel-cierre-diario-21h');
  END IF;
  PERFORM cron.schedule('ferremel-cierre-diario-21h', '0 * * * *', 'SELECT public.cerrar_jornada_mostrador();');
END;
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
