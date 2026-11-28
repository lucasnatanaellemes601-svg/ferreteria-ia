-- Búsqueda de artículos para el asistente de mostrador.
-- Devuelve datos del catálogo para completar precios/stock con coincidencias
-- claras y mostrar opciones para revisión cuando hay ambigüedad.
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
  WITH busqueda AS (
    SELECT LOWER(BTRIM(COALESCE(texto_busqueda, ''))) AS texto
  ), puntajes AS (
    SELECT
      p.id AS producto_id,
      p.codigo,
      p.nombre,
      p.unidad,
      p.precio_lista1_con_iva,
      p.codigo_iva,
      p.stock_gestion,
      p.estado_stock_gestion,
      p.deposito_gestion,
      p.corte_stock_gestion,
      GREATEST(
        CASE WHEN LOWER(BTRIM(p.codigo)) = b.texto THEN 1.0::REAL ELSE 0.0::REAL END,
        extensions.similarity(LOWER(p.nombre), b.texto),
        extensions.word_similarity(b.texto, LOWER(p.nombre)),
        COALESCE(MAX(GREATEST(
          extensions.similarity(LOWER(a.alias), b.texto),
          extensions.word_similarity(b.texto, LOWER(a.alias))
        )), 0)
      )::REAL AS similitud
    FROM public.productos p
    CROSS JOIN busqueda b
    LEFT JOIN public.alias_productos a ON a.producto_id = p.id
    WHERE p.activo = TRUE AND b.texto <> ''
    GROUP BY p.id, b.texto
  )
  SELECT
    p.producto_id,
    p.codigo,
    p.nombre,
    p.unidad,
    p.precio_lista1_con_iva,
    p.codigo_iva,
    p.stock_gestion,
    p.estado_stock_gestion,
    p.deposito_gestion,
    p.corte_stock_gestion,
    p.similitud
  FROM puntajes p
  WHERE p.similitud >= 0.15
  ORDER BY p.similitud DESC, p.codigo
  LIMIT LEAST(GREATEST(COALESCE(max_resultados, 5), 1), 10);
$$;

REVOKE ALL ON FUNCTION public.buscar_catalogo_mostrador(TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_catalogo_mostrador(TEXT, INT) TO authenticated;

NOTIFY pgrst, 'reload schema';
