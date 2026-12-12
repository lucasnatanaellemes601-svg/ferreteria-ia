// public/app.js
// Frontend del asistente: graba audio, texto manual y modo de escucha continua.
// Todo lo que viene del servidor o del dictado se pinta con textContent (nunca innerHTML).

import { agregarProductoAlPresupuesto, actualizarDatosCompartidos, crearPresupuestoDesdeIA, iniciarPresupuestos, mencionaProductoCatalogo } from "./presupuesto.js";
import { supabase } from "./supabase.js";
import { biometriaVendedores } from "./biometria.js";

const API = "/api/procesar";
const LS_PIN = "ferreteria_pin";
const LS_LOG = "ferreteria_piloto_v2";
const MAX_LOG = 500;
const MAX_VISIBLES = 20;
const UMBRAL_REVISAR = 0.7;
const MUESTRA_MINIMA = 30;
const OBJETIVO = 85;

const CORTE_AUTO_MS = 25000;   // reinicia la captura automática periódicamente
const MIN_MANUAL_MS = 1000;    // en manual, ignora toques de menos de 1 s
const ESPERA_FILTRO_AUTO_MS = 650;
const MAX_TEXTO_AUTO = 450;
const UMBRAL_VAD = 0.008;
const PAUSA_VAD_MS = 950;

const $ = (id) => document.getElementById(id);

// ---------- APARIENCIA ----------
const THEME_KEY = "ferrmel-theme";
function aplicarTema(tema) {
  const oscuro = tema !== "light";
  const valor = oscuro ? "dark" : "light";
  document.documentElement.dataset.theme = valor;
  const boton = $("theme-toggle");
  const etiqueta = $("theme-toggle-label");
  const icono = document.querySelector(".theme-toggle-icon");
  if (boton) {
    boton.setAttribute("aria-pressed", String(oscuro));
    boton.setAttribute("aria-label", oscuro ? "Cambiar a modo día" : "Cambiar a modo noche");
    boton.title = oscuro ? "Cambiar a modo día" : "Cambiar a modo noche";
  }
  if (etiqueta) etiqueta.textContent = oscuro ? "Modo día" : "Modo noche";
  if (icono) icono.textContent = oscuro ? "☀" : "☾";
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = oscuro ? "#141311" : "#eee9df";
}

aplicarTema(document.documentElement.dataset.theme);
$("theme-toggle")?.addEventListener("click", () => {
  const siguiente = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  aplicarTema(siguiente);
  store.set(THEME_KEY, siguiente);
});

// ---------- ALMACENAMIENTO ----------
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem(k); } catch { /* nada */ } },
};

let pin = store.get(LS_PIN) || "";
let log = cargarLog();
let textoPendiente = null;
let enCurso = 0; // envíos al servidor en vuelo
let modoSupabase = false;
let perfilActual = null;
let espacioIniciado = false;
let actividadesHoy = [];
let actividadCargada = false;
let solicitudActividad = 0;

function cargarLog() {
  try {
    const v = JSON.parse(store.get(LS_LOG) || "[]");
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}
function guardarLog() {
  if (!store.set(LS_LOG, JSON.stringify(log))) {
    setEstado("No pude guardar el historial. Descargá el CSV antes de cerrar.");
  }
}

function etiquetaEstadoActividad(estado) {
  return ({
    consulta: "Consulta",
    presupuesto: "Presupuesto solicitado",
    disponible_confirmado: "Disponibilidad confirmada",
    venta_pendiente: "Posible venta · confirmar",
    venta_confirmada: "Venta confirmada",
    faltante_pendiente: "Posible faltante · confirmar",
    faltante_confirmado: "Faltante confirmado",
    no_venta_pendiente: "Atención sin venta · revisar",
    no_venta_confirmada: "No concretada",
    descartado: "Descartado",
  })[estado] || "Actividad";
}

const formatoPesos = new Intl.NumberFormat("es-AR", {
  style: "currency", currency: "ARS", maximumFractionDigits: 2,
});

function precioARS(valor) {
  const texto = String(valor ?? "").trim().replace(/\s/g, "").replace(/[^\d,.-]/g, "");
  if (!texto) return NaN;
  let normalizado = texto;
  if (normalizado.includes(",") && normalizado.includes(".")) {
    normalizado = normalizado.replace(/\./g, "").replace(",", ".");
  } else if (normalizado.includes(",")) {
    normalizado = normalizado.replace(",", ".");
  } else if (/^-?\d{1,3}(\.\d{3})+$/.test(normalizado)) {
    normalizado = normalizado.replace(/\./g, "");
  }
  return Number(normalizado);
}

async function confirmarVentaActividad(item, { completarImporte = false } = {}) {
  const sugerido = Number(item.precio_snapshot);
  const inicial = Number.isFinite(sugerido) && sugerido > 0 ? String(sugerido) : "";
  const unitario = await pedirPrecioVenta(item, inicial, completarImporte);
  if (unitario === null) return;

  const estado = $("activity-status");
  if (estado) estado.textContent = "Guardando la venta confirmada…";
  try {
    const resultado = await supabase.confirmActivitySaleItem(item.id, unitario);
    const actualizado = await actualizarActividadDelDia({ aviso: false });
    if (estado && !actualizado) estado.textContent = "Venta guardada, pero no pude refrescar la actividad. Tocá Actualizar actividad para comprobarla.";
    if (estado && actualizado) {
      const total = Number(resultado?.total);
      estado.textContent = Number.isFinite(total)
        ? `${completarImporte ? "Importe completado" : "Venta guardada"}: ${formatoPesos.format(total)}. Se atribuyó al vendedor que atendió; el stock no cambió.`
        : "Venta guardada y compartida con el equipo.";
    }
  } catch (error) {
    if (estado) estado.textContent = `No pude confirmar la venta: ${error?.message || "error de conexión"}`;
  }
}

function pedirPrecioVenta(item, inicial, completarImporte) {
  const dialogo = $("sale-confirm-dialog");
  const formulario = $("sale-confirm-form");
  const campo = $("sale-unit-price");
  const error = $("sale-confirm-error");
  if (!dialogo?.showModal || dialogo.open) return Promise.resolve(null);

  $("sale-confirm-title").textContent = completarImporte ? "Completar importe" : "Confirmar venta";
  $("sale-confirm-product").textContent = `${item.descripcion_snapshot} · cantidad ${item.cantidad} ${item.unidad || "un."}`;
  $("sale-confirm-help").textContent = inicial
    ? `Precio de catálogo de referencia: ${formatoPesos.format(Number(inicial))}. Ingresá el precio final efectivamente cobrado por unidad, con impuestos incluidos si corresponden.`
    : "Ingresá el precio final efectivamente cobrado por unidad, con impuestos incluidos si corresponden.";
  campo.value = inicial;
  error.textContent = "";

  return new Promise((resolve) => {
    let unitario = null;
    formulario.onsubmit = (event) => {
      event.preventDefault();
      const valor = precioARS(campo.value);
      if (!Number.isFinite(valor) || valor <= 0) {
        error.textContent = "Ingresá un precio final mayor que cero. La venta sigue pendiente.";
        campo.focus();
        return;
      }
      unitario = valor;
      dialogo.close("confirm");
    };
    $("sale-confirm-cancel").onclick = () => dialogo.close("cancel");
    dialogo.addEventListener("cancel", (event) => {
      event.preventDefault();
      dialogo.close("cancel");
    }, { once: true });
    dialogo.addEventListener("close", () => {
      resolve(dialogo.returnValue === "confirm" ? unitario : null);
    }, { once: true });
    dialogo.showModal();
    campo.focus();
  });
}

function renderActividadDia() {
  const resumen = $("activity-summary");
  const lista = $("activity-list");
  const resumenVendedores = $("activity-seller-summary");
  if (!resumen || !lista) return;
  resumen.replaceChildren();
  lista.replaceChildren();
  if (resumenVendedores) {
    resumenVendedores.replaceChildren();
    resumenVendedores.hidden = perfilActual?.rol !== "admin";
  }

  if (!modoSupabase) {
    lista.append(el("p", { class: "vacio" }, "El modo piloto guarda datos solo en esta computadora. Al conectar Supabase y aplicar la migración, esta actividad se va a compartir entre vendedores."));
    return;
  }
  if (!actividadCargada) {
    lista.append(el("p", { class: "vacio" }, "La actividad del día todavía no está verificada."));
    return;
  }
  const items = actividadesHoy.flatMap((actividad) =>
    (actividad.detalle_actividades_mostrador || []).map((item) => ({
      ...item,
      actividad_id: actividad.id,
      vendedor_id: actividad.vendedor_voz_id || actividad.vendedor_id,
      vendedor_nombre: actividad.vendedor_voz_nombre || actividad.vendedor_nombre,
      atribucion_voz: Boolean(actividad.vendedor_voz_id),
    })),
  );
  const itemsVendidos = items.filter((item) => item.estado === "venta_confirmada");
  const itemsFaltantes = items.filter((item) => item.estado === "faltante_confirmado");
  const totalVendido = itemsVendidos.reduce((total, item) => total + (Number(item.total_venta_confirmado) || 0), 0);
  const actividadesConVenta = new Set(itemsVendidos.map((item) => item.actividad_id));
  const actividadesConFaltante = new Set(itemsFaltantes.map((item) => item.actividad_id));
  const itemsNoVenta = items.filter((item) => item.estado === "no_venta_confirmada");
  const conteos = [
    ["consultas", items.filter((item) => item.estado === "consulta").length],
    ["presupuestos", actividadesHoy.filter((actividad) => actividad.solicita_presupuesto).length],
    ["disponibilidad", items.filter((item) => item.estado === "disponible_confirmado").length],
    ["atenciones con venta", actividadesConVenta.size],
    ["atenciones con faltante", actividadesConFaltante.size],
    ["importe confirmado", formatoPesos.format(totalVendido)],
    ["renglones vendidos", itemsVendidos.length],
    ["faltantes confirmados", items.filter((item) => item.estado === "faltante_confirmado").length],
    ["no concretadas", itemsNoVenta.length],
    ["pendientes de revisar", items.filter((item) => ["venta_pendiente", "faltante_pendiente", "no_venta_pendiente"].includes(item.estado)).length],
    ["atenciones sin venta · revisar", items.filter((item) => item.estado === "no_venta_pendiente").length],
    ["ventas sin importe", itemsVendidos.filter((item) => item.total_venta_confirmado == null || !Number.isFinite(Number(item.total_venta_confirmado))).length],
  ];
  resumen.replaceChildren(...conteos.map(([label, cantidad]) =>
    el("div", { class: "activity-count" }, el("strong", {}, String(cantidad)), el("span", {}, label)),
  ));

  if (resumenVendedores && perfilActual?.rol === "admin") {
    const vendedores = new Map();
    const obtenerVendedor = (id, nombre) => {
      if (!vendedores.has(id)) vendedores.set(id, {
        nombre: nombre || "Vendedor sin nombre",
        importe: 0,
        renglonesVendidos: 0,
        faltantes: 0,
        noVentas: 0,
        atenciones: new Set(),
        atencionesConVenta: new Set(),
      });
      return vendedores.get(id);
    };
    for (const actividad of actividadesHoy) {
      const fila = obtenerVendedor(
        actividad.vendedor_voz_id || actividad.vendedor_id || "sin-vendedor",
        actividad.vendedor_voz_nombre || actividad.vendedor_nombre,
      );
      fila.atenciones.add(actividad.id);
    }
    for (const item of items) {
      const fila = obtenerVendedor(item.vendedor_id || "sin-vendedor", item.vendedor_nombre);
      if (item.estado === "venta_confirmada") {
        fila.importe += Number(item.total_venta_confirmado) || 0;
        fila.renglonesVendidos++;
        fila.atencionesConVenta.add(item.actividad_id);
      }
      if (item.estado === "faltante_confirmado") fila.faltantes++;
      if (item.estado === "no_venta_confirmada") fila.noVentas++;
    }
    resumenVendedores.append(el("h3", {}, "Resultado por vendedor"));
    if (![...vendedores.values()].some((fila) => fila.atenciones.size || fila.faltantes || fila.noVentas || fila.renglonesVendidos)) {
      resumenVendedores.append(el("p", { class: "vacio" }, "Todavía no hay atenciones registradas."));
    } else {
      resumenVendedores.append(...[...vendedores.values()]
        .sort((a, b) => b.importe - a.importe || b.faltantes - a.faltantes || b.noVentas - a.noVentas)
        .map((fila) => el("div", { class: "activity-count" },
          el("strong", {}, fila.nombre),
          el("span", {}, `${formatoPesos.format(fila.importe)} · ${fila.atencionesConVenta.size} atención(es) con venta · ${fila.faltantes} faltante(s) · ${fila.noVentas} sin concretar · ${fila.atenciones.size} atención(es)`),
        )),
      );
    }
  }

  if (!actividadesHoy.length) {
    lista.append(el("p", { class: "vacio" }, "Todavía no hay actividad guardada para hoy."));
    return;
  }

  for (const actividad of actividadesHoy) {
    const hora = new Date(actividad.created_at).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" });
    const lineas = actividad.detalle_actividades_mostrador || [];
    const origen = actividad.origen === "audio" ? "Voz" : actividad.origen === "manual" ? "Manual" : "Texto";
    const tarjeta = el("article", { class: "card activity-entry" },
      el("div", { class: "cabecera" },
        el("strong", {}, actividad.solicita_presupuesto ? "Pedido de presupuesto" : "Actividad de mostrador"),
        el("span", {}, actividad.vendedor_voz_id
          ? `${actividad.vendedor_voz_nombre || "Vendedor"} · voz confirmada · ${origen} · ${hora}`
          : `${actividad.vendedor_nombre || "Vendedor"} · ${origen} · ${hora}`),
      ),
      actividad.texto_original ? el("blockquote", {}, actividad.texto_original) : null,
    );
    if (lineas.length) {
      const listaLineas = el("div", { class: "activity-lines" });
      for (const item of lineas) {
        const estado = item.estado;
        const statusClass = ["venta_confirmada", "faltante_confirmado", "disponible_confirmado"].includes(estado)
          ? "activity-state activity-confirmed"
          : ["venta_pendiente", "faltante_pendiente", "no_venta_pendiente"].includes(estado)
            ? "activity-state activity-pending"
            : "activity-state";
        const fila = el("div", { class: "activity-line" },
          el("div", { class: "activity-line-head" },
            el("strong", {}, `${item.descripcion_snapshot} × ${item.cantidad}`),
            item.codigo_snapshot ? el("span", { class: "muted" }, `Código ${item.codigo_snapshot}`) : null,
            el("span", { class: statusClass }, etiquetaEstadoActividad(estado)),
          ),
          item.stock_gestion_snapshot !== null && item.stock_gestion_snapshot !== undefined
            ? el("p", { class: "muted", style: "margin:6px 0 0;font-size:.82rem" }, `Último stock importado: ${item.stock_gestion_snapshot}${item.unidad ? ` ${item.unidad}` : ""}${item.stock_estado_snapshot ? ` · ${item.stock_estado_snapshot}` : ""}. Confirmá disponibilidad en el mostrador.`)
            : null,
          estado === "venta_confirmada"
            ? el("p", { class: "activity-sale-total" }, `Venta registrada: ${formatoPesos.format(Number(item.total_venta_confirmado) || 0)} (${formatoPesos.format(Number(item.precio_venta_confirmado) || 0)} por unidad).`)
            : Number(item.precio_snapshot) > 0
              ? el("p", { class: "muted", style: "margin:6px 0 0;font-size:.82rem" }, `Precio de catálogo de referencia: ${formatoPesos.format(Number(item.precio_snapshot))} por unidad; se pide confirmar el precio final cobrado.`)
              : null,
        );
        if (estado === "venta_confirmada" && item.total_venta_confirmado == null && perfilActual?.rol === "admin") {
          fila.append(el("div", { class: "activity-line-actions" }, el("button", {
            type: "button",
            onclick: () => confirmarVentaActividad(item, { completarImporte: true }),
          }, "Completar importe")));
        }
        if (estado === "venta_confirmada" && perfilActual?.rol === "admin") {
          fila.append(el("div", { class: "activity-line-actions" }, el("button", {
            type: "button",
            onclick: () => anularVentaActividad(item),
          }, "Corregir venta")));
        }
        if (estado !== "presupuesto" && estado !== "descartado" && estado !== "venta_confirmada" && estado !== "no_venta_confirmada") {
          const id = item.id;
          const acciones = [
            ...(!["faltante_pendiente", "faltante_confirmado", "no_venta_pendiente"].includes(estado) ? [["disponible_confirmado", "Había stock"]] : []),
            ...(!["faltante_pendiente", "faltante_confirmado", "no_venta_pendiente"].includes(estado) ? [["venta_confirmada", "Confirmar venta"]] : []),
            ...(!["no_venta_pendiente", "no_venta_confirmada"].includes(estado) ? [["faltante_confirmado", "Confirmar faltante"]] : []),
            ...(estado === "no_venta_pendiente" ? [["no_venta_confirmada", "Confirmar no concretada"]] : []),
            ["consulta", "Dejar como consulta"],
          ];
          fila.append(el("div", { class: "activity-line-actions" }, ...acciones.map(([valor, texto]) =>
            el("button", {
              type: "button",
              "aria-pressed": String(estado === valor),
              disabled: estado === valor,
              onclick: () => valor === "venta_confirmada"
                ? confirmarVentaActividad(item)
                : cambiarEstadoActividad(id, valor),
            }, texto),
          )));
        }
        listaLineas.append(fila);
      }
      tarjeta.append(listaLineas);
    }
    lista.append(tarjeta);
  }
}

async function actualizarActividadDelDia({ aviso = true } = {}) {
  const estado = $("activity-status");
  if (!modoSupabase) {
    renderActividadDia();
    return false;
  }
  const solicitud = ++solicitudActividad;
  const perfil = perfilActual;
  if (aviso && estado) estado.textContent = "Cargando la actividad compartida…";
  try {
    const filas = await supabase.loadActivitiesToday();
    if (solicitud !== solicitudActividad || !supabase.hasSession() || perfil !== perfilActual) return false;
    if (!Array.isArray(filas)) throw new Error("Respuesta inesperada de la actividad");
    actividadesHoy = filas;
    actividadCargada = true;
    renderActividadDia();
    await actualizarCierreDiario();
    if (solicitud !== solicitudActividad || perfil !== perfilActual) return false;
    if (estado) estado.textContent = `Actividad visible para tu usuario: ${actividadesHoy.length} registro(s) de hoy.`;
    return true;
  } catch (error) {
    if (solicitud !== solicitudActividad || perfil !== perfilActual) return false;
    actividadesHoy = [];
    actividadCargada = false;
    renderActividadDia();
    if (estado) estado.textContent = "No se pudo cargar la actividad. Los totales de hoy no están verificados.";
    return false;
  }
}

let ultimoCierreDiario = null;

function renderCierreDiario() {
  const seccion = $("activity-close");
  const metricas = $("activity-close-summary");
  const vendedores = $("activity-close-sellers");
  const presupuestos = $("activity-close-quotes");
  const vendidos = $("activity-close-sold");
  const faltantes = $("activity-close-missing");
  const disponibles = $("activity-close-available");
  const consultas = $("activity-close-queries");
  const noConcretadas = $("activity-close-no-sale");
  const aviso = $("activity-close-status");
  const descargar = $("activity-close-csv");
  if (!seccion || !metricas) return;
  seccion.hidden = perfilActual?.rol !== "admin";
  if (seccion.hidden) return;
  metricas.replaceChildren();
  vendedores?.replaceChildren();
  presupuestos?.replaceChildren();
  vendidos?.replaceChildren();
  faltantes?.replaceChildren();
  disponibles?.replaceChildren();
  consultas?.replaceChildren();
  noConcretadas?.replaceChildren();
  if (descargar) descargar.disabled = !ultimoCierreDiario?.resumen;

  const fila = ultimoCierreDiario;
  if (!fila?.resumen) {
    if (aviso) aviso.textContent = "El primer cierre automático se generará a las 21:00 (hora de Oberá).";
    return;
  }

  const resumen = fila.resumen;
  if (aviso) aviso.textContent = `Último cierre: ${new Date(fila.cerrado_at).toLocaleString("es-AR", { dateStyle: "medium", timeStyle: "short" })} · Jornada ${fila.fecha_operativa}. Las ventas y faltantes pendientes se conservan como revisión, no se cuentan como confirmados.`;
  const conteos = [
    ["Atenciones", resumen.atenciones],
    ["Pedidos de presupuesto", resumen.presupuestos_solicitados],
    ["Presupuestos guardados", resumen.presupuestos_guardados],
    ["Consultas", resumen.consultas],
    ["Atenciones con venta", resumen.ventas_confirmadas],
    ["Importe confirmado", formatoPesos.format(Number(resumen.importe_confirmado) || 0)],
    ["Unidades / renglones vendidos", resumen.renglones_vendidos],
    ["Faltantes confirmados", resumen.faltantes_confirmados],
    ["No concretadas", resumen.no_ventas_confirmadas],
    ["Pendientes de revisión", resumen.pendientes_revision],
  ];
  metricas.append(...conteos.map(([label, value]) =>
    el("div", { class: "activity-count" }, el("strong", {}, String(value ?? 0)), el("span", {}, label)),
  ));

  const listaSegura = (contenedor, elementos, vacio) => {
    if (!contenedor) return;
    if (!Array.isArray(elementos) || !elementos.length) {
      contenedor.append(el("p", { class: "vacio" }, vacio));
      return;
    }
    contenedor.append(...elementos.map((item) => el("div", { class: "activity-report-row" },
      el("strong", {}, `${item.codigo ? `${item.codigo} · ` : ""}${item.descripcion || item.nombre || "Artículo"}`),
      el("span", {}, `${Number(item.cantidad) || 0} ${item.unidad || "un."}${Number(item.importe) > 0 ? ` · ${formatoPesos.format(Number(item.importe))}` : ""}`),
    )));
  };
  if (vendedores && Array.isArray(resumen.por_vendedor)) {
    vendedores.append(...resumen.por_vendedor.map((vendedor) => el("div", { class: "activity-count" },
      el("strong", {}, vendedor.nombre || "Vendedor"),
      el("span", {}, `${formatoPesos.format(Number(vendedor.importe) || 0)} · ${vendedor.ventas || 0} líneas vendidas · ${vendedor.faltantes || 0} faltantes · ${vendedor.no_concretadas || 0} no concretadas · ${vendedor.presupuestos || 0} pedidos de presupuesto · ${vendedor.atenciones || 0} atenciones`),
    )));
  }
  if (presupuestos) {
    if (!Array.isArray(resumen.lista_presupuestos) || !resumen.lista_presupuestos.length) {
      presupuestos.append(el("p", { class: "vacio" }, "No se guardaron presupuestos en esta jornada."));
    } else {
      presupuestos.append(...resumen.lista_presupuestos.map((presupuesto) => {
        const renglones = (presupuesto.items || []).map((item) => `${item.descripcion} × ${item.cantidad} ${item.unidad || "un."}`).join(" · ");
        return el("div", { class: "activity-report-row" },
          el("strong", {}, `${presupuesto.numero || "Presupuesto"}${presupuesto.cliente ? ` · ${presupuesto.cliente}` : ""}`),
          el("span", {}, `${presupuesto.vendedor || "Vendedor"} · ${presupuesto.estado || "borrador"} · ${formatoPesos.format(Number(presupuesto.total) || 0)}${renglones ? ` · ${renglones}` : ""}`),
        );
      }));
    }
  }
  listaSegura(vendidos, resumen.productos_vendidos, "No hubo ventas confirmadas en esta jornada.");
  listaSegura(faltantes, resumen.productos_faltantes, "No quedaron faltantes confirmados.");
  listaSegura(disponibles, resumen.productos_disponibles, "No se confirmó disponibilidad durante esta jornada.");
  listaSegura(consultas, resumen.productos_consultados, "No quedaron consultas pendientes de resultado.");
  listaSegura(noConcretadas, resumen.productos_no_concretados, "No hubo atenciones marcadas como no concretadas.");
}

async function actualizarCierreDiario() {
  if (!modoSupabase || perfilActual?.rol !== "admin") {
    ultimoCierreDiario = null;
    renderCierreDiario();
    return;
  }
  try {
    ultimoCierreDiario = await supabase.loadLatestDailyClose();
    renderCierreDiario();
  } catch (error) {
    const aviso = $("activity-close-status");
    if (aviso) aviso.textContent = `No pude cargar el cierre diario: ${error?.message || "error de conexión"}`;
  }
}

function fechaHoraObera() {
  const partes = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Argentina/Buenos_Aires",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date()).map((parte) => [parte.type, parte.value]));
  return { fecha: `${partes.year}-${partes.month}-${partes.day}`, hora: Number(partes.hour), minuto: Number(partes.minute) };
}

let ultimoIntentoRefrescoCierre = 0;
setInterval(() => {
  if (!modoSupabase || perfilActual?.rol !== "admin" || $("app-main").hidden) return;
  const ahora = fechaHoraObera();
  if (ahora.hora !== 21 || ahora.minuto < 5 || ultimoCierreDiario?.fecha_operativa === ahora.fecha) return;
  if (Date.now() - ultimoIntentoRefrescoCierre < 5 * 60_000) return;
  ultimoIntentoRefrescoCierre = Date.now();
  void actualizarActividadDelDia({ aviso: false });
}, 60_000);

function descargarCierreDiarioCsv() {
  const fila = ultimoCierreDiario;
  if (!fila?.resumen) return;
  const resumen = fila.resumen;
  const filas = [
    ["FERRMEL · Cierre de mostrador", fila.fecha_operativa],
    ["Generado", fila.cerrado_at],
    [],
    ["Resumen", "Cantidad / importe"],
    ["Atenciones", resumen.atenciones],
    ["Pedidos de presupuesto", resumen.presupuestos_solicitados],
    ["Presupuestos guardados", resumen.presupuestos_guardados],
    ["Consultas", resumen.consultas],
    ["Disponibilidad confirmada", resumen.disponibilidad_confirmada],
    ["Atenciones con venta", resumen.ventas_confirmadas],
    ["Renglones vendidos", resumen.renglones_vendidos],
    ["Importe confirmado", resumen.importe_confirmado],
    ["Faltantes confirmados", resumen.faltantes_confirmados],
    ["Atenciones sin venta", resumen.no_ventas_confirmadas],
    ["Pendientes de revision", resumen.pendientes_revision],
    [],
    ["Presupuestos guardados"],
    ["Numero", "Cliente", "Vendedor", "Estado", "Total", "Renglones"],
    ...(resumen.lista_presupuestos || []).map((item) => [item.numero, item.cliente, item.vendedor, item.estado, item.total, (item.items || []).map((linea) => `${linea.descripcion} x ${linea.cantidad} ${linea.unidad || "un."}`).join(" | ")]),
    [],
    ["Vendedor", "Atenciones", "Pedidos presupuesto", "Consultas", "Ventas", "Importe", "Faltantes", "No concretadas"],
    ...(resumen.por_vendedor || []).map((item) => [item.nombre, item.atenciones, item.presupuestos, item.consultas, item.ventas, item.importe, item.faltantes, item.no_concretadas]),
  ];
  for (const [titulo, lista] of [
    ["Ventas confirmadas", resumen.productos_vendidos],
    ["Faltantes confirmados", resumen.productos_faltantes],
    ["Disponibilidad confirmada", resumen.productos_disponibles],
    ["Consultas", resumen.productos_consultados],
    ["Atenciones sin venta", resumen.productos_no_concretados],
  ]) {
    filas.push([], [titulo], ["Codigo", "Articulo", "Cantidad", "Unidad", "Importe"]);
    for (const item of lista || []) filas.push([item.codigo, item.descripcion, item.cantidad, item.unidad, item.importe]);
  }
  const escapar = (valor) => `"${String(valor ?? "").replace(/"/g, '""')}"`;
  const csv = `\uFEFF${filas.map((filaCsv) => filaCsv.map(escapar).join(";")).join("\r\n")}`;
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const enlace = el("a", { href: url, download: `FERRMEL-cierre-${fila.fecha_operativa}.csv` });
  document.body.append(enlace);
  enlace.click();
  enlace.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function guardarActividadCompartida(entrada, data, origen) {
  const items = (Array.isArray(data.items) ? data.items : []).slice(0, 20).map((item) => {
    const producto = item.producto_catalogo || null;
    const similitud = producto && Number.isFinite(Number(producto.similitud)) ? Number(producto.similitud) : null;
    return {
      producto_id: producto?.producto_id || null,
      similitud,
      descripcion: [item.producto_estandarizado, item.medida_o_detalle].filter(Boolean).join(" · ").slice(0, 200),
      cantidad: Number(item.cantidad) > 0 ? Number(item.cantidad) : 1,
      unidad: producto?.unidad || "",
      intencion_ia: item.intencion,
    };
  }).filter((item) => item.descripcion);

  if (!items.length && data.solicita_presupuesto !== true) return;
  const guardado = await supabase.saveActivity({
    texto: entrada.texto || "",
    origen,
    solicita_presupuesto: data.solicita_presupuesto === true,
    items,
  });
  if (!guardado?.actividad_id) throw new Error("El servidor no confirmó el guardado");
  entrada.actividadId = guardado.actividad_id;
  entrada.actividadItemIds = Array.isArray(guardado?.items) ? guardado.items.map((item) => item.id) : [];
  guardarLog();
  await actualizarActividadDelDia({ aviso: false });
}

async function cambiarEstadoActividad(itemId, estadoNuevo) {
  const estado = $("activity-status");
  if (!itemId || !modoSupabase) return;
  if (estado) estado.textContent = "Guardando la confirmación…";
  try {
    await supabase.updateActivityItem(itemId, estadoNuevo);
    const actualizado = await actualizarActividadDelDia({ aviso: false });
    if (estado && actualizado) estado.textContent = "Confirmación guardada según los permisos de tu cuenta.";
  } catch (error) {
    if (estado) estado.textContent = `No pude guardar el cambio: ${error?.message || "error de conexión"}`;
  }
}

async function anularVentaActividad(item) {
  const confirmado = window.confirm(
    `¿Corregir la venta de prueba de ${item.descripcion_snapshot}? Dejará de sumar en los totales, pero el cambio quedará en la auditoría. Usalo solo para corregir una carga equivocada.`,
  );
  if (confirmado) await cambiarEstadoActividad(item.id, "descartado");
}

// ---------- HELPERS DE DOM ----------
function el(tag, props = {}, ...hijos) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? "" : String(v));
  }
  for (const h of hijos.flat()) if (h != null) n.append(h);
  return n;
}
function setEstado(t) { $("estado").textContent = t; }

// ---------- INYECTAR BOTONES: ENROLAR + MODO DUAL ----------
const ptt = $("ptt");
  let modoAuto = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);

const toggleDiv = el("div", { class: "mode-switch" },
  el("span", {}, "👆 Modo manual"),
  el("input", { type: "checkbox", id: "switch-modo", checked: modoAuto, disabled: !(window.SpeechRecognition || window.webkitSpeechRecognition), "aria-label": "Usar modo inteligente" }),
  el("span", {}, "🤖 Modo inteligente"),
);
ptt.parentNode.insertBefore(toggleDiv, ptt);

$("switch-modo").addEventListener("change", (e) => {
  mantenerGrabacion = false;
  autoReiniciar = false;
  clearTimeout(timerReinicio);
  detenerGrabacion();
  modoAuto = e.target.checked;
  $("transcripcion").textContent = "";
  setEstado(modoAuto
    ? "Modo inteligente activo. Hacé clic en el botón para que escuche de fondo."
    : "Modo manual activo. Mantené apretado el botón mientras hablás.");
  pintarBoton();
});

// ---------- GRABACIÓN (MediaRecorder) + DICTADO (Web Speech) ----------
let mediaRecorder = null;
let streamMicrofono = null;
let finalizandoGrabacion = false;
let mimeGrabacion = "";
let audioChunks = [];
let grabando = false;
let mantenerGrabacion = false;
let autoReiniciar = false;
let timerReinicio = null;
let timerCorte = null;
let inicioGrabacion = 0;
let huboVozEnTramo = false;
let contextoAudio = null;
let analizadorAudio = null;
let fuenteAudio = null;
let silencioAudio = null;
let frameVAD = 0;
let nivelAltoDesde = 0;
let ultimaVoz = 0;
let modoAutoEnTramo = false;
let timerFiltroAuto = null;
let textosPendientesAuto = [];
let colaAuto = [];
let trabajosAuto = 0;
const MAX_TRABAJOS_AUTO = 2;
let descartarTramoAuto = false;

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let reconocedor = SR ? new SR() : null;
let textoIntermedio = "";
let textoFinal = "";

const PRODUCTOS_FERRETERIA = /\b(?:clav\w*|tarug\w*|tornill\w*|bulon\w*|tuerc\w*|arandel\w*|mader\w*|tabl\w*|mall\w*|sima|mech\w*|broc\w*|taladr\w*|amolador\w*|discos?|cement\w*|arena|piedr\w*|ladrill\w*|column\w*|hierro|varill\w*|cañ\w*|cano\w*|tub\w*|termic\w*|disyunt\w*|cabl\w*|enchuf\w*|tomacorrient\w*|lampar\w*|foc\w*|cint\w*|teflon|sellador\w*|silicon\w*|poxipol|poxiran|pintur\w*|barniz\w*|lij\w*|rodill\w*|pincel\w*|cerradur\w*|bisagr\w*|candad\w*|grifer\w*|canill\w*|flexibl\w*|manguer\w*|martill\w*|pinz\w*|sierr\w*|palas?|picos?|chap\w*|perfil\w*|alambre\w*|abrazader\w*|electrod\w*|adhesiv\w*|pegament\w*|pegapis\w*|ceramic\w*|porcelanat\w*|herramient\w*|plac\w*|machimbre|pvc|bomb\w*|inodor\w*|lavatori\w*|termofusion\w*|conector\w*|repuest\w*)\b/;
const ACCIONES_COMERCIALES = /\b(?:presupuest\w*|cotiz\w*|consult\w*|pregunt\w*|averigu\w*|precio\w*|cuanto\s+(?:sale|cuesta|vale)|a\s+como|a\s+cuanto|me\s+(?:(?:puede|puedes|podes|podria|podrias)\s+)?vend\w*|venderme|me\s+(?:das|llevo|queda\w*|consegu\w*|sirve)|vendeme|dame|llevame|compr\w*|necesito|busco|quiero|tenes|tienen|tiene|hay|stock|disponib\w*|qued\w*|no\s+(?:hay|tenemos|me\s+queda\w*|me\s+(?:lo\s+)?llevo|lo\s+llevo|compro|me\s+sirve)|mejor\s+no|no\s+lo\s+quiero|no\s+quiero|ofrec\w*|alternativa\w*|reserv\w*|apart\w*|pasame|agregame|anotame)\b/;

function pareceActividadComercial(texto) {
  const normalizado = String(texto || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const mencionaProducto = PRODUCTOS_FERRETERIA.test(normalizado) || mencionaProductoCatalogo(normalizado);
  return mencionaProducto && ACCIONES_COMERCIALES.test(normalizado);
}

function vaciarFiltroAuto() {
  clearTimeout(timerFiltroAuto);
  timerFiltroAuto = null;
  textosPendientesAuto = [];
}

async function procesarTextoAutoPendiente() {
  clearTimeout(timerFiltroAuto);
  timerFiltroAuto = null;
  const texto = textosPendientesAuto.join(" ").replace(/\s+/g, " ").trim();
  textosPendientesAuto = [];

  if (!texto) {
    setEstado("No pude transcribir este tramo. No se envió a Gemini; probá el modo manual o escribilo abajo.");
    return;
  }
  if (!pareceActividadComercial(texto)) {
    setEstado("Tramo omitido: no detecté un producto con una señal de venta, consulta o presupuesto. No se envió a Gemini.");
    return;
  }

  colaAuto.push(texto);
  setEstado(`Actividad detectada. Analizando ${colaAuto.length + trabajosAuto} atención(es) en cola; el audio no se envía a Gemini.`);
  drenarColaAuto();
}

function drenarColaAuto() {
  while (trabajosAuto < MAX_TRABAJOS_AUTO && colaAuto.length) {
    const texto = colaAuto.shift();
    trabajosAuto++;
    void enviarABackend(null, null, texto, "audio")
      .catch(() => {})
      .finally(() => {
        trabajosAuto--;
        if (colaAuto.length) drenarColaAuto();
      });
  }
}

function encolarTextoAuto(texto) {
  const fragmento = String(texto || "").replace(/\s+/g, " ").trim();
  if (fragmento) textosPendientesAuto.push(fragmento);
  clearTimeout(timerFiltroAuto);

  if (textosPendientesAuto.join(" ").length >= MAX_TEXTO_AUTO) {
    void procesarTextoAutoPendiente();
    return;
  }
  if (!autoReiniciar) {
    void procesarTextoAutoPendiente();
    return;
  }

  timerFiltroAuto = setTimeout(() => { void procesarTextoAutoPendiente(); }, ESPERA_FILTRO_AUTO_MS);
  setEstado("Escucha activa. Espero unos segundos para filtrar la charla; a Gemini solo mando texto si parece una consulta, venta o presupuesto de productos.");
}

function pintarBoton() {
  ptt.setAttribute("aria-pressed", String(grabando));
  ptt.classList.toggle("grabando", grabando);
  let t;
  if (modoAuto) t = grabando || autoReiniciar ? "🔴 Escuchando de fondo (Clic para pausar)" : "🎤 Activar micrófono inteligente";
  else t = grabando ? "🔴 Grabando... soltá al terminar" : "Mantené apretado para hablar";
  $("ptt-texto").textContent = t;
}

function elegirMime() {
  if (typeof MediaRecorder === "undefined") return null;
  for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"]) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return "";
}
function liberarMicrofono() {
  pararVAD();
  if (streamMicrofono) {
    for (const track of streamMicrofono.getTracks()) track.stop();
  }
  try { fuenteAudio?.disconnect(); } catch { /* nada */ }
  try { analizadorAudio?.disconnect(); } catch { /* nada */ }
  try { silencioAudio?.disconnect(); } catch { /* nada */ }
  if (contextoAudio && contextoAudio.state !== "closed") contextoAudio.close().catch(() => {});
  contextoAudio = null;
  analizadorAudio = null;
  fuenteAudio = null;
  silencioAudio = null;
  streamMicrofono = null;
  mediaRecorder = null;
  mimeGrabacion = "";
}

function pararVAD() {
  if (frameVAD) cancelAnimationFrame(frameVAD);
  frameVAD = 0;
  nivelAltoDesde = 0;
}

function iniciarVAD() {
  pararVAD();
  if (!analizadorAudio) return;
  const muestra = new Float32Array(analizadorAudio.fftSize);
  const medir = () => {
    if (!modoAuto || !grabando || !analizadorAudio) return;
    analizadorAudio.getFloatTimeDomainData(muestra);
    let suma = 0;
    for (const valor of muestra) suma += valor * valor;
    const rms = Math.sqrt(suma / muestra.length);
    const ahora = Date.now();

    if (rms >= UMBRAL_VAD) {
      if (!nivelAltoDesde) nivelAltoDesde = ahora;
      ultimaVoz = ahora;
      if (ahora - nivelAltoDesde >= 180) huboVozEnTramo = true;
    } else {
      nivelAltoDesde = 0;
      if (huboVozEnTramo && ahora - ultimaVoz >= PAUSA_VAD_MS && ahora - inicioGrabacion >= MIN_MANUAL_MS) {
        detenerGrabacion();
        return;
      }
    }
    frameVAD = requestAnimationFrame(medir);
  };
  frameVAD = requestAnimationFrame(medir);
}

window.addEventListener("pagehide", () => {
  mantenerGrabacion = false;
  autoReiniciar = false;
  clearTimeout(timerReinicio);
  clearTimeout(timerCorte);
  vaciarFiltroAuto();
  if (reconocedor) { try { reconocedor.stop(); } catch { /* nada */ } }
  if (mediaRecorder) {
    mediaRecorder.onstop = null;
    if (mediaRecorder.state !== "inactive") {
      try { mediaRecorder.stop(); } catch { /* nada */ }
    }
  }
  liberarMicrofono();
});

async function inicializarMic() {
  if (mediaRecorder && streamMicrofono?.active) return true;
  liberarMicrofono();
  const mime = elegirMime();
  if (mime === null) { setEstado("Este navegador no puede grabar audio."); return false; }
  try {
    const Contexto = window.AudioContext || window.webkitAudioContext;
    if (Contexto) {
      contextoAudio = new Contexto();
      await contextoAudio.resume().catch(() => {});
    }
    streamMicrofono = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (contextoAudio) {
      fuenteAudio = contextoAudio.createMediaStreamSource(streamMicrofono);
      analizadorAudio = contextoAudio.createAnalyser();
      analizadorAudio.fftSize = 1024;
      silencioAudio = contextoAudio.createGain();
      silencioAudio.gain.value = 0;
      fuenteAudio.connect(analizadorAudio);
      analizadorAudio.connect(silencioAudio);
      silencioAudio.connect(contextoAudio.destination);
    }
    mimeGrabacion = mime;
    mediaRecorder = mime ? new MediaRecorder(streamMicrofono, { mimeType: mime }) : new MediaRecorder(streamMicrofono);
    if (!mimeGrabacion) mimeGrabacion = mediaRecorder.mimeType || "audio/webm";

    mediaRecorder.ondataavailable = (e) => {
      if (!modoAutoEnTramo && e.data.size > 0) audioChunks.push(e.data);
    };
    mediaRecorder.onstop = async () => {
      // SpeechRecognition puede entregar el último resultado después del stop del recorder.
      if (modoAutoEnTramo) await new Promise((resolve) => setTimeout(resolve, 400));
      finalizandoGrabacion = false;
      try { alTerminarGrabacion(); }
      finally { if (!modoAutoEnTramo || !autoReiniciar) liberarMicrofono(); }
    };
    return true;
  } catch {
    liberarMicrofono();
    setEstado("No pude acceder al micrófono. Revisá los permisos del navegador.");
    return false;
  }
}

function alTerminarGrabacion() {
  const txt = (textoFinal + textoIntermedio).trim();
  const duracion = Date.now() - inicioGrabacion;

  if (!modoAutoEnTramo) {
    const audioBlob = new Blob(audioChunks, { type: mimeGrabacion });
    if (duracion < MIN_MANUAL_MS) { setEstado("Muy corto. Mantené apretado mientras hablás."); return; }
    enviarABackend(audioBlob, mimeGrabacion, txt);
    return;
  }

  if (descartarTramoAuto) {
    descartarTramoAuto = false;
    setEstado("Pausé la escucha automática. No envié el audio a Gemini.");
    return;
  }

  // En modo inteligente no retenemos el audio: juntamos solo la transcripción
  // unos segundos y la filtramos antes de llamar a Gemini.
  if (huboVozEnTramo && duracion >= MIN_MANUAL_MS) encolarTextoAuto(txt);
  else if (!autoReiniciar && textosPendientesAuto.length) void procesarTextoAutoPendiente();
  if (autoReiniciar) timerReinicio = setTimeout(iniciarGrabacion, 300);
}

async function iniciarGrabacion() {
  if (grabando || finalizandoGrabacion) return;
  if (modoAuto && !reconocedor) {
    setEstado("Este navegador no ofrece transcripción para filtrar el modo inteligente. Usá el modo manual o escribí el pedido.");
    return;
  }
  if (modoSupabase && !supabase.hasSession()) { mostrarLogin(); setEstado("Primero iniciá sesión."); return; }
  if (!modoSupabase && !pin) { mostrarPin(); setEstado("Primero ingresá el PIN."); return; }

  const listo = await inicializarMic();
  if (!listo) return;
  if ((modoAuto && !autoReiniciar) || (!modoAuto && !mantenerGrabacion)) {
    liberarMicrofono();
    return;
  }
  if (mediaRecorder.state !== "inactive") return; // todavía cerrando la grabación anterior

  modoAutoEnTramo = modoAuto;
  descartarTramoAuto = false;
  audioChunks = [];
  textoIntermedio = "";
  textoFinal = "";
  huboVozEnTramo = false;
  ultimaVoz = Date.now();
  inicioGrabacion = Date.now();
  $("transcripcion").textContent = "";

  if (reconocedor) {
    reconocedor.lang = "es-AR";
    reconocedor.continuous = true;
    reconocedor.interimResults = true;
    reconocedor.onresult = (ev) => {
      let tFinal = "";
      let tTemp = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        if (ev.results[i].isFinal) tFinal += ev.results[i][0].transcript + " ";
        else tTemp += ev.results[i][0].transcript;
      }
      textoFinal += tFinal;
      textoIntermedio = tTemp;
      $("transcripcion").textContent = (textoFinal + textoIntermedio).trim();
      if (modoAutoEnTramo && (tFinal.trim() || tTemp.trim())) { huboVozEnTramo = true; ultimaVoz = Date.now(); }
    };
    reconocedor.onspeechstart = () => {
      if (modoAutoEnTramo) { huboVozEnTramo = true; ultimaVoz = Date.now(); }
    };
    reconocedor.onspeechend = () => {
      if (!modoAutoEnTramo || !autoReiniciar || !grabando) return;
      huboVozEnTramo = true;
      ultimaVoz = Date.now();
    };
    reconocedor.onerror = (ev) => {
      if (!modoAutoEnTramo || !autoReiniciar || ["aborted", "no-speech"].includes(ev.error)) return;
      const motivo = ev.error === "not-allowed" || ev.error === "service-not-allowed"
        ? "El navegador bloqueó el dictado; revisá los permisos del micrófono."
        : ev.error === "network"
          ? "El dictado automático perdió conexión; revisá internet."
          : `El dictado automático falló (${ev.error}).`;
      autoReiniciar = false;
      clearTimeout(timerReinicio);
      vaciarFiltroAuto();
      descartarTramoAuto = grabando;
      detenerGrabacion();
      pintarBoton();
      setEstado(`${motivo} Pausé el modo inteligente para no enviar audio sin filtro.`);
    };
    try { reconocedor.start(); }
    catch { setTimeout(() => { try { reconocedor.start(); } catch { /* nada */ } }, 300); }
  }

  try {
    mediaRecorder.start();
  } catch {
    if (reconocedor) { try { reconocedor.stop(); } catch { /* nada */ } }
    liberarMicrofono();
    setEstado("No pude iniciar la grabación de audio.");
    return;
  }
  grabando = true;
  if (modoAuto) iniciarVAD();

  // Portero: corte por tiempo, para no acumular minutos de silencio
  clearTimeout(timerCorte);
  if (modoAuto) timerCorte = setTimeout(() => { if (grabando) detenerGrabacion(); }, CORTE_AUTO_MS);

  pintarBoton();
  setEstado(modoAuto ? "Escucha activa. El texto queda unos segundos en el navegador; el audio no se manda a Gemini." : "");
}

function detenerGrabacion() {
  clearTimeout(timerCorte);
  pararVAD();
  if (!grabando) {
    if (!finalizandoGrabacion && (!modoAuto || !autoReiniciar)) liberarMicrofono();
    return;
  }
  grabando = false;
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    finalizandoGrabacion = true;
    mediaRecorder.stop();
  } else if (!modoAuto || !autoReiniciar) {
    liberarMicrofono();
  }
  if (reconocedor) { try { reconocedor.stop(); } catch { /* nada */ } }
  pintarBoton();
}

// ----- EVENTOS DEL BOTÓN -----
// Modo manual: mantener apretado
ptt.addEventListener("pointerdown", (e) => {
  if (modoAuto || e.button !== 0) return;
  e.preventDefault();
  ptt.setPointerCapture(e.pointerId);
  mantenerGrabacion = true;
  iniciarGrabacion();
});
ptt.addEventListener("pointerup", () => {
  if (!modoAuto) { mantenerGrabacion = false; detenerGrabacion(); }
});
ptt.addEventListener("pointercancel", () => {
  if (!modoAuto) { mantenerGrabacion = false; detenerGrabacion(); }
});

// Portero: un clic activa, otro clic pausa (también durante la pausa de 300 ms entre tramos)
function alternarAuto() {
  if (autoReiniciar) {
    autoReiniciar = false;
    clearTimeout(timerReinicio);
    detenerGrabacion();
    pintarBoton();
  } else {
    if (!reconocedor) {
      setEstado("Este navegador no ofrece transcripción para filtrar el modo inteligente. Usá el modo manual o escribí el pedido.");
      return;
    }
    autoReiniciar = true;
    iniciarGrabacion();
    setEstado("Escucha activa. El audio no se manda a Gemini; filtro la transcripción y envío solo texto de posibles ventas, consultas o presupuestos.");
  }
}
ptt.addEventListener("click", (e) => {
  if (!modoAuto) return;
  e.preventDefault();
  alternarAuto();
});

// Barra espaciadora
document.addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.repeat || e.target.matches("input, textarea, button")) return;
  e.preventDefault();
  if (!modoAuto) { mantenerGrabacion = true; iniciarGrabacion(); }
});
document.addEventListener("keyup", (e) => {
  if (e.code !== "Space" || e.target.matches("input, textarea, button")) return;
  e.preventDefault();
  if (!modoAuto) { mantenerGrabacion = false; detenerGrabacion(); }
  else alternarAuto();
});

// ---------- ENVÍO AL BACKEND ----------
function blobABase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// blob = null → solo texto (formulario manual)
async function enviarABackend(blob, mimeType, textoCrudo, origenEntrada = null) {
  const texto = String(textoCrudo || "").replace(/\s+/g, " ").trim();
  const conservarTextoManual = () => {
    if (blob || origenEntrada) return;
    const campo = $("texto-manual");
    if (campo && !campo.value.trim()) campo.value = texto;
    const manual = $("manual");
    if (manual) manual.open = true;
  };
  if (!blob && texto.length < 2) return;
  if (modoSupabase && !supabase.hasSession()) {
    if (!blob) textoPendiente = texto;
    mostrarLogin();
    setEstado("Primero iniciá sesión.");
    return;
  }
  if (!modoSupabase && !pin) {
    if (!blob) textoPendiente = texto;
    mostrarPin();
    setEstado("Primero ingresá el PIN.");
    return;
  }

  enCurso++;
  setEstado(blob ? "Analizando audio con IA…" : "Analizando con IA…");
  try {
    const cuerpo = blob
      ? { audioBase64: await blobABase64(blob), mimeType, texto }
      : { texto };

    const authHeaders = modoSupabase
      ? { Authorization: `Bearer ${await supabase.accessToken()}` }
      : { "x-app-pin": pin };
    const r = await fetch(API, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify(cuerpo),
    });
    const data = await r.json().catch(() => ({}));

    if (!r.ok) {
      if (modoSupabase && (data.error === "login_requerido" || data.error === "sesion_invalida")) {
        if (!blob) textoPendiente = texto;
        await supabase.signOut();
        mostrarLogin();
      } else if (!modoSupabase && data.error === "pin_incorrecto") {
        pin = "";
        store.del(LS_PIN);
        if (!blob) textoPendiente = texto;
        mostrarPin();
      }
      conservarTextoManual();
      setEstado(`Error del servidor (${r.status}): ${data.error || "desconocido"}${data.detalle ? " — " + data.detalle : ""}`);
      return;
    }
    if (!Array.isArray(data.items)) { conservarTextoManual(); setEstado("Respuesta inesperada del servidor."); return; }

    const textoResultado = blob ? String(data.transcripcion || texto).trim() : texto;
    const entrada = registrar(textoResultado, data);
    let errorActividad = "";
    if (modoSupabase && (data.items.length || data.solicita_presupuesto === true)) {
      try {
        await guardarActividadCompartida(entrada, data, origenEntrada || (blob ? "audio" : "texto"));
      } catch (error) {
        errorActividad = " No pude confirmar el guardado compartido. El resultado quedó en el historial de esta computadora.";
        const estadoActividad = $("activity-status");
        if (estadoActividad) estadoActividad.textContent = "No pude confirmar el guardado compartido. Actualizá la actividad antes de cargarla de nuevo.";
      }
    }
    const presupuestoCreado = data.solicita_presupuesto === true && crearPresupuestoDesdeIA(data.items);
    $("transcripcion").textContent = "";
    const mensaje = presupuestoCreado
      ? "Presupuesto preliminar armado. Revisá el catálogo, completá los datos y confirmá antes de imprimir."
      : data.solicita_presupuesto
        ? "Detecté un pedido de presupuesto; mirá el mensaje del módulo para completar el dictado."
        : data.items.length ? "Listo. Revisá el resultado." : "No detecté productos.";
    setEstado(mensaje + errorActividad);
  } catch {
    if (!blob) {
      conservarTextoManual();
      setEstado(origenEntrada ? "Sin conexión: no se analizó esta atención del modo inteligente." : "Sin conexión con el servidor. Podés reintentar desde el modo manual.");
    } else {
      setEstado("Sin conexión con el servidor. Ese audio no se envió.");
    }
  } finally {
    enCurso--;
  }
}

// ---------- HISTORIAL Y MEDICIÓN ----------
function nuevoId(sufijo) {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${sufijo}`;
}

function registrar(texto, data) {
  const entrada = { id: nuevoId("ok"), ts: new Date().toISOString(), texto, data, veredicto: null, descartado: false };
  log.unshift(entrada);
  if (log.length > MAX_LOG) log.length = MAX_LOG;
  guardarLog();
  render();
  return entrada;
}

function registrarDescartado(texto) {
  log.unshift({ id: nuevoId("basura"), ts: new Date().toISOString(), texto, data: null, veredicto: null, descartado: true });
  if (log.length > MAX_LOG) log.length = MAX_LOG;
  guardarLog();
  render();
}

function marcar(id, valor) {
  const e = log.find((x) => x.id === id);
  if (!e) return;
  e.veredicto = e.veredicto === valor ? null : valor;
  guardarLog();
  render();
}

const CLASE_INTENCION = { FALTANTE: "i-faltante", VENTA: "i-venta", NO_VENTA: "i-no-venta", CONSULTA: "i-consulta" };
const ETIQUETA_INTENCION = { FALTANTE: "Posible faltante · revisar", VENTA: "Posible venta · confirmar", NO_VENTA: "Posible atención sin venta · revisar", CONSULTA: "Consulta" };
const COLOR_HABLANTE = { EMPLEADO: "#3b82f6", CLIENTE: "#10b981", DESCONOCIDO: "#6b7280" };

function pintarItem(it) {
  const alt = it.alternativa_ofrecida
    ? `Ofrecido: ${it.alternativa_ofrecida} (${it.alternativa_aceptada === true ? "aceptado" : it.alternativa_aceptada === false ? "rechazado" : "sin dato"})`
    : null;
  const conf = Number(it.confianza);
  const candidatos = Array.isArray(it.candidatos) ? it.candidatos : [];
  const producto = it.producto_catalogo;
  const lineaCatalogo = producto
    ? [
        `Catálogo: ${producto.codigo} · ${producto.nombre}`,
        Number.isFinite(Number(producto.precio_lista1_con_iva))
          ? `${new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS" }).format(Number(producto.precio_lista1_con_iva))} IVA incluido`
          : "sin precio de lista",
        producto.stock_gestion !== null && producto.stock_gestion !== undefined
          ? `stock ${producto.stock_gestion} ${producto.unidad || "un."}`
          : "stock no informado",
        producto.corte_stock_gestion ? `corte ${producto.corte_stock_gestion}` : "",
      ].filter(Boolean).join(" · ")
    : candidatos.length
      ? `Coincidencias para revisar: ${candidatos.slice(0, 3).map((c) => `${c.codigo} ${c.nombre} (${Math.round(Number(c.similitud) * 100)} %)`).join(" · ")}. No completé precio ni stock porque no hay una coincidencia clara.`
      : "";

  return el("li", { class: `item ${CLASE_INTENCION[it.intencion] || ""}` },
    it.hablante
      ? el("span", { class: "badge", style: `background-color: ${COLOR_HABLANTE[it.hablante] || "#6b7280"}; font-size: 0.7em; margin-right: 8px; color: white;` }, String(it.hablante))
      : null,
    el("span", { class: "badge" }, ETIQUETA_INTENCION[it.intencion] || String(it.intencion)),
    el("strong", {}, String(it.producto_estandarizado ?? "")),
    el("span", {}, `× ${it.cantidad}`),
    it.medida_o_detalle ? el("span", { class: "muted" }, String(it.medida_o_detalle)) : null,
    Number.isFinite(conf) && conf < UMBRAL_REVISAR ? el("span", { class: "revisar" }, "Lectura poco clara · revisar") : null,
    alt ? el("span", { class: "linea" }, alt) : null,
    it.intencion === "VENTA" || it.intencion === "FALTANTE" || it.intencion === "NO_VENTA"
      ? el("span", { class: "linea" }, "Clasificación preliminar: no suma a ventas ni faltantes hasta confirmarla en Actividad del día.")
      : null,
    lineaCatalogo ? el("span", { class: "linea" }, lineaCatalogo) : null,
    it.catalogo_error ? el("span", { class: "linea" }, "No pude consultar el catálogo.") : null,
    it.intencion === "CONSULTA"
      ? el("button", {
          type: "button",
          class: "quote-add",
          onclick: () => agregarProductoAlPresupuesto(it.producto_estandarizado, it.cantidad, it.medida_o_detalle, producto?.codigo || ""),
        }, "Agregar al presupuesto")
      : null,
  );
}

function pintarEntrada(e) {
  const hora = new Date(e.ts).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" });

  if (e.descartado) {
    return el("article", { class: "card entrada", style: "opacity: 0.6; border-left: 4px solid #666;" },
      el("div", { class: "cabecera" }, el("span", {}, hora + " - 🚫 Descartado por el Portero")),
      el("blockquote", {}, e.texto),
      el("div", { class: "veredicto" },
        el("span", {}, "¿Era charla basura nomás?"),
        el("button", { type: "button", "aria-pressed": String(e.veredicto === "ok"), onclick: () => marcar(e.id, "ok") }, "✔ Sí, era basura"),
        el("button", { type: "button", "aria-pressed": String(e.veredicto === "mal"), onclick: () => marcar(e.id, "mal") }, "✘ No, era una venta"),
      ),
    );
  }

  const listaItems = Array.isArray(e.data?.items) ? e.data.items : [];
  return el("article", { class: "card entrada" },
    el("div", { class: "cabecera" }, el("span", {}, hora)),
    e.texto ? el("blockquote", {}, e.texto) : null,
    listaItems.length
      ? el("ul", { class: "items" }, listaItems.map(pintarItem))
      : el("p", { class: "vacio" }, "No se detectaron productos."),
    el("div", { class: "veredicto" },
      el("span", {}, "¿Salieron bien los productos?"),
      el("button", { type: "button", "aria-pressed": String(e.veredicto === "ok"), onclick: () => marcar(e.id, "ok") }, "✔ Sí"),
      el("button", { type: "button", "aria-pressed": String(e.veredicto === "mal"), onclick: () => marcar(e.id, "mal") }, "✘ No"),
    ),
  );
}

function render() {
  $("lista").replaceChildren(
    ...(log.length
      ? log.slice(0, MAX_VISIBLES).map(pintarEntrada)
      : [el("p", { class: "vacio" }, "Todavía no hay dictados. Elegí un modo arriba del botón.")]),
  );

  // Métrica de productos
  const evaluadas = log.filter((e) => e.veredicto);
  const bien = evaluadas.filter((e) => e.veredicto === "ok").length;
  let txt;
  if (!evaluadas.length) {
    txt = `Marcá ✔ o ✘ en cada resultado para medir. Objetivo: ${OBJETIVO} % con ${MUESTRA_MINIMA} frases.`;
  } else {
    const pct = Math.round((bien / evaluadas.length) * 100);
    txt = `${bien} de ${evaluadas.length} salieron bien (${pct} %). Objetivo: ${OBJETIVO} %.`;
    if (evaluadas.length < MUESTRA_MINIMA) txt += ` Faltan ${MUESTRA_MINIMA - evaluadas.length} frases.`;
    else txt += pct >= OBJETIVO ? " Objetivo alcanzado." : " Por debajo del objetivo.";
  }

  const st = $("stats");
  if (st) st.textContent = txt;
}

// ---------- EXPORTAR ----------
function celdaCsv(v) {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}
function descargarCsv() {
  const filas = [["fecha", "texto", "veredicto", "items_json", "descartado_por_portero", "vendedor_ia", "vendedor_confirmado"]];
  for (const e of [...log].reverse()) {
    const emp = e.data?.empleado;
    const ia = emp ? (emp.ia_original ?? emp.nombre ?? "") : "";
    const confirmado = emp?.confirmado ? emp.nombre : "";
    filas.push([e.ts, e.texto || "", e.veredicto ?? "", JSON.stringify(e.data?.items || []), e.descartado ? "SI" : "NO", ia, confirmado]);
  }
  const csv = "﻿" + filas.map((f) => f.map(celdaCsv).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = el("a", { href: url, download: `piloto-ferreteria-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- PIN Y CONTROLES ----------
function mostrarPin() { $("pin-box").hidden = false; $("pin").focus(); }
function mostrarLogin() {
  $("app-main").hidden = true;
  $("account-box").hidden = true;
  $("auth-main").hidden = false;
  $("auth-email").focus();
}

async function abrirEspacio() {
  $("auth-main").hidden = true;
  $("app-main").hidden = false;
  $("account-box").hidden = !modoSupabase;
  $("pin-box").hidden = modoSupabase || Boolean(pin);
  $("cambiar-pin").hidden = modoSupabase;
  if (modoSupabase) {
    const persona = perfilActual?.nombre || perfilActual?.email || "Usuario";
    const rol = perfilActual?.rol === "admin" ? "Administrador" : "Vendedor";
    $("account-label").textContent = `${persona} · ${rol}`;
    void biometriaVendedores.actualizarEstado();
  }
  if (!espacioIniciado) {
    espacioIniciado = true;
    await iniciarPresupuestos({ perfil: perfilActual, remoto: modoSupabase });
    await actualizarActividadDelDia();
  }
  if (textoPendiente) {
    const pendiente = textoPendiente;
    textoPendiente = null;
    enviarABackend(null, null, pendiente);
  }
}

$("form-auth").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = $("auth-submit");
  submit.disabled = true;
  $("auth-status").textContent = "Iniciando sesión…";
  try {
    await supabase.signIn($("auth-email").value.trim(), $("auth-password").value);
    perfilActual = await supabase.getProfile();
    $("auth-password").value = "";
    $("auth-status").textContent = "";
    await abrirEspacio();
  } catch (error) {
    $("auth-status").textContent = error?.message || "No pude iniciar sesión.";
  } finally {
    submit.disabled = false;
  }
});

$("auth-logout").addEventListener("click", async () => {
  mantenerGrabacion = false;
  autoReiniciar = false;
  clearTimeout(timerReinicio);
  detenerGrabacion();
  try { await biometriaVendedores.limpiarAlSalir(); } catch { /* la identidad de voz también vence en Supabase */ }
  await supabase.signOut();
  window.location.reload();
});

$("refresh-shared-data").addEventListener("click", async () => {
  const boton = $("refresh-shared-data");
  const estado = $("account-status");
  boton.disabled = true;
  estado.textContent = "Actualizando catálogo, presupuestos y actividad…";
  try {
    const resultado = await actualizarDatosCompartidos();
    const actividadOk = await actualizarActividadDelDia({ aviso: false });
    estado.textContent = resultado.ok && actividadOk
      ? `Actualizado: ${resultado.productos} productos, ${resultado.presupuestos} presupuestos y ${actividadesHoy.length} actividades de hoy.`
      : resultado.ok
        ? `Catálogo y presupuestos actualizados; la actividad no se pudo cargar.`
      : "No pude actualizar. Revisá la conexión y volvé a intentar.";
  } catch (error) {
    estado.textContent = error?.message || "No pude actualizar los datos compartidos.";
  } finally {
    boton.disabled = false;
  }
});

$("activity-refresh").addEventListener("click", () => actualizarActividadDelDia());
$("activity-close-csv").addEventListener("click", descargarCierreDiarioCsv);

$("form-pin").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("pin").value.trim();
  if (!v) return;
  pin = v;
  store.set(LS_PIN, pin);
  $("pin").value = "";
  $("pin-box").hidden = true;
  setEstado("PIN guardado.");
  if (textoPendiente) { const t = textoPendiente; textoPendiente = null; enviarABackend(null, null, t); }
});
$("cambiar-pin").addEventListener("click", () => { pin = ""; store.del(LS_PIN); mostrarPin(); });

$("form-texto").addEventListener("submit", (e) => {
  e.preventDefault();
  const t = $("texto-manual").value;
  if (!t.trim()) return;
  $("texto-manual").value = "";
  // El texto manual va directo a la IA, sin portero y sin voz
  enviarABackend(null, null, t);
});
$("csv").addEventListener("click", descargarCsv);
$("borrar").addEventListener("click", () => {
  if (!log.length || !confirm("¿Borrar todo el historial de este navegador? Descargá el CSV antes si lo necesitás.")) return;
  log = [];
  guardarLog();
  render();
});

// ---------- ARRANQUE ----------
if (!SR) {
  setEstado("Este navegador no tiene dictado nativo. Podés grabar audio (modo manual) o escribir abajo.");
  const det = $("manual");
  if (det) det.open = true;
}
pintarBoton();
render();
renderActividadDia();

async function iniciarApp() {
  modoSupabase = await supabase.initialize();
  if (!modoSupabase) {
    perfilActual = null;
    await abrirEspacio();
    if (!pin) mostrarPin();
    return;
  }
  $("pin-box").hidden = true;
  $("cambiar-pin").hidden = true;
  if (!supabase.hasSession()) {
    mostrarLogin();
    return;
  }
  try {
    perfilActual = await supabase.getProfile();
    await abrirEspacio();
  } catch (error) {
    await supabase.signOut();
    $("auth-status").textContent = error?.message || "La sesión no está lista; iniciá sesión de nuevo.";
    mostrarLogin();
  }
}

iniciarApp();
