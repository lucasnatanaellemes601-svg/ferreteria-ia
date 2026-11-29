-- Piloto voluntario de identificación de vendedores por voz.
-- El audio se procesa en el navegador. La base recibe únicamente embeddings 192D.
-- Una coincidencia solo se activa tras confirmación humana y no autentica usuarios.

CREATE TABLE IF NOT EXISTS public.plantillas_voz_vendedores (
  usuario_id UUID PRIMARY KEY REFERENCES public.usuarios(id) ON DELETE CASCADE,
  embedding DOUBLE PRECISION[],
  version_consentimiento TEXT NOT NULL,
  consentimiento_at TIMESTAMPTZ NOT NULL,
  enrolado_at TIMESTAMPTZ,
  revocado_at TIMESTAMPTZ,
  muestras SMALLINT NOT NULL DEFAULT 0 CHECK (muestras BETWEEN 0 AND 3),
  CONSTRAINT plantilla_voz_192d CHECK (embedding IS NULL OR cardinality(embedding) = 192)
);

CREATE TABLE IF NOT EXISTS public.tickets_identificacion_voz (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id UUID NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  candidato_id UUID NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  similitud REAL NOT NULL CHECK (similitud BETWEEN -1 AND 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  vence_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS public.sesiones_identificacion_voz (
  actor_id UUID PRIMARY KEY REFERENCES public.usuarios(id) ON DELETE CASCADE,
  vendedor_id UUID NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  similitud REAL NOT NULL CHECK (similitud BETWEEN -1 AND 1),
  confirmada_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  vence_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS public.intentos_identificacion_voz (
  actor_id UUID NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_intentos_identificacion_voz_actor_fecha
  ON public.intentos_identificacion_voz(actor_id, created_at DESC);

ALTER TABLE public.actividades_mostrador
  ADD COLUMN IF NOT EXISTS vendedor_voz_id UUID REFERENCES public.usuarios(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS vendedor_voz_nombre TEXT,
  ADD COLUMN IF NOT EXISTS vendedor_voz_score REAL;

ALTER TABLE public.plantillas_voz_vendedores ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tickets_identificacion_voz ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sesiones_identificacion_voz ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.intentos_identificacion_voz ENABLE ROW LEVEL SECURITY;

-- Ningún cliente puede leer embeddings, tickets, sesiones ni contadores por REST.
REVOKE ALL ON public.plantillas_voz_vendedores, public.tickets_identificacion_voz,
  public.sesiones_identificacion_voz, public.intentos_identificacion_voz
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.guardar_plantilla_voz(
  p_embedding DOUBLE PRECISION[],
  p_version TEXT,
  p_muestras SMALLINT,
  p_consentimiento BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_norm DOUBLE PRECISION;
  v_embedding DOUBLE PRECISION[];
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Iniciá sesión para enrolar tu voz'; END IF;
  IF p_consentimiento IS DISTINCT FROM TRUE OR p_version IS DISTINCT FROM 'ferrmel-voz-v1' THEN
    RAISE EXCEPTION 'Se necesita aceptar el consentimiento vigente';
  END IF;
  IF p_muestras <> 3 OR p_embedding IS NULL OR cardinality(p_embedding) <> 192 THEN
    RAISE EXCEPTION 'La plantilla debe combinar tres muestras válidas';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(p_embedding) AS v(x)
    WHERE x IS NULL OR x::TEXT IN ('NaN', 'Infinity', '-Infinity') OR abs(x) > 1.01
  ) THEN RAISE EXCEPTION 'La plantilla contiene valores inválidos'; END IF;
  SELECT sqrt(sum(x * x)) INTO v_norm FROM unnest(p_embedding) AS v(x);
  IF v_norm IS NULL OR v_norm < 1e-8 THEN RAISE EXCEPTION 'La plantilla está vacía'; END IF;
  SELECT array_agg(x / v_norm ORDER BY ord) INTO v_embedding
    FROM unnest(p_embedding) WITH ORDINALITY AS v(x, ord);

  INSERT INTO public.plantillas_voz_vendedores (
    usuario_id, embedding, version_consentimiento, consentimiento_at, enrolado_at, revocado_at, muestras
  ) VALUES (
    auth.uid(), v_embedding, p_version, NOW(), NOW(), NULL, p_muestras
  )
  ON CONFLICT (usuario_id) DO UPDATE SET
    embedding = EXCLUDED.embedding,
    version_consentimiento = EXCLUDED.version_consentimiento,
    consentimiento_at = EXCLUDED.consentimiento_at,
    enrolado_at = EXCLUDED.enrolado_at,
    revocado_at = NULL,
    muestras = EXCLUDED.muestras;

  RETURN jsonb_build_object('guardada', TRUE, 'muestras', p_muestras, 'enrolado_at', NOW());
END;
$$;

CREATE OR REPLACE FUNCTION public.estado_biometria_voz()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_enrolado_at TIMESTAMPTZ;
  v_vendedor TEXT;
  v_vence TIMESTAMPTZ;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Iniciá sesión'; END IF;
  SELECT p.enrolado_at INTO v_enrolado_at
    FROM public.plantillas_voz_vendedores p
   WHERE p.usuario_id = auth.uid() AND p.embedding IS NOT NULL AND p.revocado_at IS NULL;
  SELECT COALESCE(NULLIF(BTRIM(u.nombre), ''), u.email), s.vence_at
    INTO v_vendedor, v_vence
    FROM public.sesiones_identificacion_voz s
    JOIN public.usuarios u ON u.id = s.vendedor_id
   WHERE s.actor_id = auth.uid() AND s.vence_at > NOW();
  RETURN jsonb_build_object(
    'plantilla_activa', v_enrolado_at IS NOT NULL,
    'enrolado_at', v_enrolado_at,
    'vendedor_activo_nombre', v_vendedor,
    'vence_at', v_vence
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.identificar_vendedor_voz(p_embedding DOUBLE PRECISION[])
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_norm DOUBLE PRECISION;
  v_embedding DOUBLE PRECISION[];
  v_attempts INT;
  v_candidate RECORD;
  v_best_id UUID;
  v_best_name TEXT;
  v_best_score REAL;
  v_second_score REAL := -1;
  v_seen INT := 0;
  v_ticket UUID;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Iniciá sesión para identificar'; END IF;
  IF p_embedding IS NULL OR cardinality(p_embedding) <> 192 THEN RAISE EXCEPTION 'La muestra no tiene el formato esperado'; END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(p_embedding) AS v(x)
    WHERE x IS NULL OR x::TEXT IN ('NaN', 'Infinity', '-Infinity') OR abs(x) > 1.01
  ) THEN RAISE EXCEPTION 'La muestra contiene valores inválidos'; END IF;

  DELETE FROM public.intentos_identificacion_voz WHERE created_at < NOW() - INTERVAL '1 day';
  SELECT count(*) INTO v_attempts FROM public.intentos_identificacion_voz
   WHERE actor_id = auth.uid() AND created_at > NOW() - INTERVAL '1 minute';
  IF v_attempts >= 8 THEN RAISE EXCEPTION 'Esperá un minuto antes de volver a probar'; END IF;
  INSERT INTO public.intentos_identificacion_voz(actor_id) VALUES (auth.uid());

  SELECT sqrt(sum(x * x)) INTO v_norm FROM unnest(p_embedding) AS v(x);
  IF v_norm IS NULL OR v_norm < 1e-8 THEN RAISE EXCEPTION 'La muestra está vacía'; END IF;
  SELECT array_agg(x / v_norm ORDER BY ord) INTO v_embedding
    FROM unnest(p_embedding) WITH ORDINALITY AS v(x, ord);

  FOR v_candidate IN
    SELECT p.usuario_id,
           COALESCE(NULLIF(BTRIM(u.nombre), ''), u.email, 'Vendedor') AS nombre,
           sum(p.embedding[g.i] * v_embedding[g.i])::REAL AS score
      FROM public.plantillas_voz_vendedores p
      JOIN public.usuarios u ON u.id = p.usuario_id
      CROSS JOIN LATERAL generate_subscripts(p.embedding, 1) AS g(i)
     WHERE p.embedding IS NOT NULL AND p.revocado_at IS NULL
     GROUP BY p.usuario_id, u.nombre, u.email
     ORDER BY score DESC
     LIMIT 2
  LOOP
    v_seen := v_seen + 1;
    IF v_seen = 1 THEN
      v_best_id := v_candidate.usuario_id;
      v_best_name := v_candidate.nombre;
      v_best_score := v_candidate.score;
    ELSE
      v_second_score := v_candidate.score;
    END IF;
  END LOOP;

  -- Umbral inicial conservador del piloto; calibrar con el equipo y los micrófonos reales.
  IF v_best_id IS NULL OR v_best_score < 0.78 OR (v_seen > 1 AND v_best_score - v_second_score < 0.10) THEN
    DELETE FROM public.sesiones_identificacion_voz WHERE actor_id = auth.uid();
    DELETE FROM public.tickets_identificacion_voz WHERE actor_id = auth.uid();
    RETURN jsonb_build_object('match', FALSE);
  END IF;

  DELETE FROM public.sesiones_identificacion_voz WHERE actor_id = auth.uid();
  DELETE FROM public.tickets_identificacion_voz WHERE actor_id = auth.uid();
  INSERT INTO public.tickets_identificacion_voz(actor_id, candidato_id, similitud, vence_at)
  VALUES (auth.uid(), v_best_id, v_best_score, NOW() + INTERVAL '2 minutes')
  RETURNING id INTO v_ticket;
  RETURN jsonb_build_object('match', TRUE, 'ticket', v_ticket, 'nombre', v_best_name, 'similitud', v_best_score);
END;
$$;

CREATE OR REPLACE FUNCTION public.confirmar_identificacion_voz(p_ticket UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_candidato UUID;
  v_similitud REAL;
  v_nombre TEXT;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Iniciá sesión'; END IF;
  SELECT t.candidato_id, t.similitud, COALESCE(NULLIF(BTRIM(u.nombre), ''), u.email, 'Vendedor')
    INTO v_candidato, v_similitud, v_nombre
    FROM public.tickets_identificacion_voz t
    JOIN public.usuarios u ON u.id = t.candidato_id
   WHERE t.id = p_ticket AND t.actor_id = auth.uid() AND t.vence_at > NOW()
   FOR UPDATE OF t;
  IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta venció; repetí la identificación'; END IF;

  INSERT INTO public.sesiones_identificacion_voz(actor_id, vendedor_id, similitud, confirmada_at, vence_at)
  VALUES (auth.uid(), v_candidato, v_similitud, NOW(), NOW() + INTERVAL '4 hours')
  ON CONFLICT (actor_id) DO UPDATE SET
    vendedor_id = EXCLUDED.vendedor_id,
    similitud = EXCLUDED.similitud,
    confirmada_at = EXCLUDED.confirmada_at,
    vence_at = EXCLUDED.vence_at;
  DELETE FROM public.tickets_identificacion_voz WHERE actor_id = auth.uid();
  RETURN jsonb_build_object('confirmada', TRUE, 'nombre', v_nombre, 'vence_at', NOW() + INTERVAL '4 hours');
END;
$$;

CREATE OR REPLACE FUNCTION public.quitar_vendedor_voz_activo()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Iniciá sesión'; END IF;
  DELETE FROM public.sesiones_identificacion_voz WHERE actor_id = auth.uid();
  DELETE FROM public.tickets_identificacion_voz WHERE actor_id = auth.uid();
  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.revocar_plantilla_voz()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Iniciá sesión'; END IF;
  UPDATE public.plantillas_voz_vendedores
     SET embedding = NULL, muestras = 0, revocado_at = NOW()
   WHERE usuario_id = auth.uid();
  DELETE FROM public.sesiones_identificacion_voz WHERE vendedor_id = auth.uid();
  DELETE FROM public.tickets_identificacion_voz WHERE candidato_id = auth.uid();
  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.adjuntar_vendedor_voz_actividad()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  SELECT s.vendedor_id, COALESCE(NULLIF(BTRIM(u.nombre), ''), u.email, 'Vendedor'), s.similitud
    INTO NEW.vendedor_voz_id, NEW.vendedor_voz_nombre, NEW.vendedor_voz_score
    FROM public.sesiones_identificacion_voz s
    JOIN public.usuarios u ON u.id = s.vendedor_id
   WHERE s.actor_id = auth.uid() AND s.vence_at > NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS actividades_mostrador_atribucion_voz ON public.actividades_mostrador;
CREATE TRIGGER actividades_mostrador_atribucion_voz
  BEFORE INSERT ON public.actividades_mostrador
  FOR EACH ROW EXECUTE FUNCTION public.adjuntar_vendedor_voz_actividad();

REVOKE ALL ON FUNCTION public.guardar_plantilla_voz(DOUBLE PRECISION[], TEXT, SMALLINT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.estado_biometria_voz() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.identificar_vendedor_voz(DOUBLE PRECISION[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirmar_identificacion_voz(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.quitar_vendedor_voz_activo() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.revocar_plantilla_voz() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.adjuntar_vendedor_voz_actividad() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guardar_plantilla_voz(DOUBLE PRECISION[], TEXT, SMALLINT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.estado_biometria_voz() TO authenticated;
GRANT EXECUTE ON FUNCTION public.identificar_vendedor_voz(DOUBLE PRECISION[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.confirmar_identificacion_voz(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.quitar_vendedor_voz_activo() TO authenticated;
GRANT EXECUTE ON FUNCTION public.revocar_plantilla_voz() TO authenticated;
