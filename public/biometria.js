// Identificación voluntaria de vendedores. El audio se captura y procesa en el navegador;
// Supabase recibe únicamente el embedding del modelo y el texto explícito de consentimiento.
import { supabase } from "./supabase.js";

const VERSION_CONSENTIMIENTO = "ferrmel-voz-v1";
const SAMPLE_COUNT = 3;
const RECORD_MS = 6000;
const SAMPLE_MIN_SECONDS = 2.7;
const SAMPLE_RATE = 16000;
const MODEL_URL = "https://huggingface.co/kenrunio/transcriber-speaker-onnx/resolve/4467ef1f92829ca0ff4bbdaa70d31f7d7d25c12c/ecapa-any-length.onnx";
const ORT_URL = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.min.js";
const PHRASES = [
  "En FERRMEL te ayudamos con materiales para la casa y la obra.",
  "Voy a revisar el producto, el precio y la disponibilidad.",
  "Hoy atendemos consultas, ventas y pedidos de presupuesto.",
];

let ortPromise;
let modelPromise;
let modelSession;
let pendingMatch = null;
let recording = false;

const $ = (id) => document.getElementById(id);

function mostrarEstado(texto) {
  const estado = $("voice-status");
  if (estado) estado.textContent = texto;
}

function bloquearControles(bloquear) {
  for (const id of ["voice-enroll", "voice-identify", "voice-revoke", "voice-clear", "voice-match-confirm", "voice-match-reject"]) {
    const boton = $(id);
    if (boton) boton.disabled = bloquear;
  }
}

function cargarRuntime() {
  if (window.ort) return Promise.resolve(window.ort);
  if (ortPromise) return ortPromise;
  ortPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = ORT_URL;
    script.crossOrigin = "anonymous";
    script.integrity = "sha384-Gcu8U60SCeoyIiwfPwFy+eRexUuRRE9UYEXcm6vLDFVkGxcB1kk/gTv9FKTgoA6h";
    script.onload = () => window.ort ? resolve(window.ort) : reject(new Error("No se inició ONNX Runtime."));
    script.onerror = () => reject(new Error("No pude cargar el motor de voz. Revisá la conexión y probá de nuevo."));
    document.head.append(script);
  });
  return ortPromise;
}

async function cargarModelo() {
  if (modelSession) return modelSession;
  if (modelPromise) return modelPromise;
  modelPromise = (async () => {
    const ort = await cargarRuntime();
    ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";
    // Una sola hebra funciona sin SharedArrayBuffer/COOP-COEP en Vercel.
    ort.env.wasm.numThreads = 1;
    const session = await ort.InferenceSession.create(MODEL_URL, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    });
    modelSession = session;
    return session;
  })().catch((error) => {
    modelPromise = null;
    throw error;
  });
  return modelPromise;
}

function mimeGrabacion() {
  if (typeof MediaRecorder === "undefined") return "";
  for (const mime of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"]) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return "";
}

async function grabarFrase(frase, duracionMs = RECORD_MS) {
  if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
    throw new Error("El micrófono necesita permiso y una página HTTPS en Chrome o Edge.");
  }
  if (typeof MediaRecorder === "undefined") throw new Error("Este navegador no permite grabar el micrófono.");
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  let chunks = [];
  try {
    const mime = mimeGrabacion();
    const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    const finished = new Promise((resolve, reject) => {
      recorder.ondataavailable = (event) => { if (event.data?.size) chunks.push(event.data); };
      recorder.onerror = () => reject(new Error("Falló la captura de voz. Reintentá la frase."));
      recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || mime || "audio/webm" }));
    });
    recorder.start(250);
    await new Promise((resolve) => setTimeout(resolve, duracionMs));
    if (recorder.state !== "inactive") recorder.stop();
    const blob = await finished;
    if (!blob.size) throw new Error("No se capturó audio. Revisá el micrófono e intentá de nuevo.");
    return blob;
  } finally {
    for (const track of stream.getTracks()) track.stop();
    chunks = [];
  }
}

async function blobAEmbedding(blob) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass || typeof OfflineAudioContext === "undefined") {
    throw new Error("Este navegador no ofrece procesamiento local de audio compatible.");
  }
  const decoder = new AudioContextClass();
  let audioBuffer;
  try {
    audioBuffer = await decoder.decodeAudioData(await blob.arrayBuffer());
  } finally {
    await decoder.close().catch(() => {});
  }
  if (!audioBuffer || audioBuffer.duration < SAMPLE_MIN_SECONDS || audioBuffer.duration > 12) {
    throw new Error("La muestra debe tener entre 3 y 12 segundos. Repetí la frase con voz clara.");
  }

  // Remuestreo mono a 16 kHz en memoria. La grabación original no se guarda ni se sube.
  const outputLength = Math.ceil(audioBuffer.duration * SAMPLE_RATE);
  const offline = new OfflineAudioContext(1, outputLength, SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(offline.destination);
  source.start(0);
  const resampled = await offline.startRendering();
  const wav = resampled.getChannelData(0);
  let power = 0;
  for (const value of wav) power += value * value;
  if (Math.sqrt(power / Math.max(1, wav.length)) < 0.003) {
    throw new Error("La muestra quedó muy baja o en silencio. Acercate al micrófono y repetí.");
  }

  const session = await cargarModelo();
  const ort = await cargarRuntime();
  const inputs = {
    wav: new ort.Tensor("float32", wav, [1, wav.length]),
    lens: new ort.Tensor("float32", Float32Array.of(1), [1]),
  };
  const result = await session.run(inputs);
  const output = result.emb || result[session.outputNames[0]];
  if (!output?.data || output.data.length < 192) throw new Error("El modelo devolvió una plantilla inválida.");
  const vector = Array.from(output.data.slice(0, 192), Number);
  const norm = Math.sqrt(vector.reduce((sum, item) => sum + item * item, 0));
  if (!Number.isFinite(norm) || norm < 1e-8) throw new Error("No pude calcular una plantilla de voz válida.");
  return vector.map((item) => item / norm);
}

function promedioUnitario(vectores) {
  if (vectores.length !== SAMPLE_COUNT) throw new Error("Completá las tres muestras de voz.");
  const promedio = Array.from({ length: 192 }, (_, index) =>
    vectores.reduce((sum, vector) => sum + vector[index], 0) / vectores.length,
  );
  const norma = Math.sqrt(promedio.reduce((sum, valor) => sum + valor * valor, 0));
  if (!Number.isFinite(norma) || norma < 1e-8) throw new Error("No pude combinar las muestras de voz.");
  return promedio.map((valor) => valor / norma);
}

function requiereConsentimiento() {
  if (!$("voice-consent")?.checked) {
    mostrarEstado("Marcá el consentimiento voluntario para continuar. La app también funciona sin enrolamiento.");
    return false;
  }
  return true;
}

async function conControlesBloqueados(tarea) {
  if (recording) return;
  recording = true;
  bloquearControles(true);
  try { await tarea(); }
  catch (error) { mostrarEstado(error?.message || "No pude completar la operación de voz."); }
  finally { recording = false; bloquearControles(false); }
}

async function actualizarEstado() {
  const panel = $("voice-biometrics");
  if (!panel) return;
  panel.hidden = !supabase.enabled() || !supabase.hasSession();
  if (panel.hidden) return;
  try {
    const data = await supabase.getVoiceBiometricStatus();
    const partes = [];
    if (data?.plantilla_activa) partes.push(`Tu plantilla está enrolada desde ${new Date(data.enrolado_at).toLocaleDateString("es-AR")}.`);
    else partes.push("Tu voz todavía no está enrolada.");
    if (data?.vendedor_activo_nombre) partes.push(`Identidad activa: ${data.vendedor_activo_nombre}; vence ${new Date(data.vence_at).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" })}. Las nuevas atenciones quedarán marcadas como atribución por voz confirmada.`);
    mostrarEstado(partes.join(" "));
  } catch (error) {
    mostrarEstado(`No pude leer el estado de voz: ${error?.message || "error de conexión"}`);
  }
}

async function enrolar() {
  if (!requiereConsentimiento()) return;
  await conControlesBloqueados(async () => {
    const vectores = [];
    mostrarEstado("Cargando el modelo en este dispositivo (84 MB, solo la primera vez)…");
    await cargarModelo();
    for (let i = 0; i < SAMPLE_COUNT; i++) {
      mostrarEstado(`Muestra ${i + 1} de ${SAMPLE_COUNT}: decí en voz normal “${PHRASES[i]}”. Grabando 6 segundos. El modelo puede tardar en descargarse la primera vez.`);
      let blob = await grabarFrase(PHRASES[i]);
      try { vectores.push(await blobAEmbedding(blob)); }
      finally { blob = null; }
    }
    const embedding = promedioUnitario(vectores);
    vectores.fill(null);
    mostrarEstado("Guardando solo la plantilla matemática en Supabase…");
    await supabase.saveVoiceEmbedding(embedding, VERSION_CONSENTIMIENTO, SAMPLE_COUNT);
    embedding.fill(0);
    $("voice-consent").checked = false;
    mostrarEstado("Enrolamiento guardado. El audio se procesó en este dispositivo y se descartó.");
    await actualizarEstado();
  });
}

function mostrarCoincidencia(data) {
  pendingMatch = data?.match && data.ticket ? data : null;
  const texto = $("voice-match");
  const acciones = $("voice-match-actions");
  if (!pendingMatch) {
    texto.hidden = true;
    acciones.hidden = true;
    mostrarEstado("No encontré una coincidencia suficientemente clara. Probá otra vez con menos ruido o usá la atribución manual.");
    return;
  }
  texto.textContent = `Posible coincidencia: ${data.nombre} (${Math.round(Number(data.similitud) * 100)}%). Revisá que sea quien atenderá antes de confirmar.`;
  texto.hidden = false;
  acciones.hidden = false;
  mostrarEstado("La propuesta no atribuye nada hasta que pulses “Confirmar a este vendedor”.");
}

async function identificar() {
  if (!requiereConsentimiento()) return;
  await conControlesBloqueados(async () => {
    pendingMatch = null;
    $("voice-match").hidden = true;
    $("voice-match-actions").hidden = true;
    mostrarEstado("Cargando el modelo en este dispositivo (84 MB, solo la primera vez)…");
    await cargarModelo();
    mostrarEstado("Decí con voz normal: “Soy vendedor de FERRMEL y estoy listo para atender”. Grabando 6 segundos.");
    let blob = await grabarFrase("Soy vendedor de FERRMEL y estoy listo para atender.");
    let embedding;
    try { embedding = await blobAEmbedding(blob); }
    finally { blob = null; }
    mostrarEstado("Comparando localmente la voz y enviando a Supabase solo el embedding…");
    const resultado = await supabase.identifyVoice(embedding);
    embedding.fill(0);
    mostrarCoincidencia(resultado);
  });
}

async function confirmarCoincidencia() {
  if (!pendingMatch?.ticket) return;
  await conControlesBloqueados(async () => {
    const data = await supabase.confirmVoiceIdentity(pendingMatch.ticket);
    pendingMatch = null;
    $("voice-match").hidden = true;
    $("voice-match-actions").hidden = true;
    mostrarEstado(`Identidad confirmada manualmente: ${data.nombre}. Se usará para nuevas atenciones durante hasta 4 horas; podés quitarla antes.`);
    await actualizarEstado();
  });
}

async function rechazarCoincidencia() {
  pendingMatch = null;
  $("voice-match").hidden = true;
  $("voice-match-actions").hidden = true;
  try { await supabase.clearVoiceIdentity(); } catch { /* rechazo: no se activa identidad */ }
  mostrarEstado("Coincidencia descartada. No se atribuyeron nuevas atenciones.");
}

async function revocar() {
  if (!confirm("¿Revocar el consentimiento y borrar tu plantilla de voz? No podrás usar la identificación por voz hasta enrolarte de nuevo. El inicio de sesión y los registros históricos no se modifican.")) return;
  await conControlesBloqueados(async () => {
    await supabase.revokeVoiceTemplate();
    $("voice-consent").checked = false;
    pendingMatch = null;
    $("voice-match").hidden = true;
    $("voice-match-actions").hidden = true;
    mostrarEstado("Plantilla revocada y borrada. El uso manual de la app sigue disponible.");
    await actualizarEstado();
  });
}

async function quitarVendedorActivo() {
  await conControlesBloqueados(async () => {
    await supabase.clearVoiceIdentity();
    pendingMatch = null;
    $("voice-match").hidden = true;
    $("voice-match-actions").hidden = true;
    mostrarEstado("Identidad activa quitada. Las nuevas atenciones ya no llevarán atribución biométrica.");
  });
}

$("voice-enroll")?.addEventListener("click", enrolar);
$("voice-identify")?.addEventListener("click", identificar);
$("voice-match-confirm")?.addEventListener("click", confirmarCoincidencia);
$("voice-match-reject")?.addEventListener("click", rechazarCoincidencia);
$("voice-revoke")?.addEventListener("click", revocar);
$("voice-clear")?.addEventListener("click", quitarVendedorActivo);
window.addEventListener("pagehide", () => {
  if (modelSession) { try { modelSession.release(); } catch { /* el navegador libera memoria al cerrar */ } }
});

export const biometriaVendedores = { actualizarEstado, limpiarAlSalir: () => supabase.clearVoiceIdentity() };
