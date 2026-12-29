"use server";

import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { stripeEnabled, startStripeCheckout } from "@/lib/stripe/checkout";
import { crearPedido } from "@/models/pedidos.model";
import { crearComidasPedido } from "@/models/comidas-pedido.model";
import { obtenerConfiguracion } from "@/models/configuracion.model";
import { obtenerListaDescuentos } from "@/models/codigos-descuento.model";
import { listarSedesActivas } from "@/models/sedes.model";
import { listarOpcionesMenu, listarExtrasConfig } from "@/models/menu.model";
import type { ComidaPedido, DiaEntrega, ModoPedido, OpcionMenu, TipoEntrega } from "@/models/types";

export type DatosEntrega = {
  nombre: string;
  telefono: string;
  detalles: string;
  dia_entrega: DiaEntrega;
  fecha_entrega: string;
  tipo_entrega: TipoEntrega;
  sede_id: string;
  direccion_entrega: string;
};

export type ComidaSeleccionada = Omit<ComidaPedido, "id" | "pedido_id">;

export type ClientaEncontrada = {
  nombre: string;
  direccion: string | null;
  zona_entrega: string | null;
};

export type ResultadoEnvioPedido =
  | { success: true; whatsappUrl?: string; checkoutUrl?: string }
  | {
      success: false;
      error: string;
      esDuplicado?: boolean;
      esLimiteAlcanzado?: boolean;
      whatsappSolicitudUrl?: string;
    };

const ZIP_FLORIDA_REGEX = /\b3[2-4]\d{3}\b/;
const ESTADO_FLORIDA_REGEX = /\bFL\b|florida/i;

function esDireccionFloridaValida(direccion: string): boolean {
  const texto = direccion.trim();
  if (texto.length < 10) return false;
  return ESTADO_FLORIDA_REGEX.test(texto) && ZIP_FLORIDA_REGEX.test(texto);
}

function formatearMoneda(valor: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(valor);
}

type FirmaComida = {
  proteina: string;
  carbohidrato: string | null;
  vegetal: string | null;
  extra: string | null;
  gramos_proteina: number | string | null;
  gramos_carbohidrato: number | string | null;
  es_desayuno: boolean;
};

function firmaComida(c: FirmaComida): string {
  const gp =
    c.gramos_proteina === null || c.gramos_proteina === undefined
      ? ""
      : String(Number(c.gramos_proteina));
  const gc =
    c.gramos_carbohidrato === null || c.gramos_carbohidrato === undefined
      ? ""
      : String(Number(c.gramos_carbohidrato));
  return [c.proteina, c.carbohidrato ?? "", c.vegetal ?? "", c.extra ?? "", gp, gc, c.es_desayuno].join("|");
}

// Domingo y el lunes siguiente cuentan como el mismo fin de semana de
// entrega, asi que el limite se chequea contra el domingo de esa semana.
function domingoDeLaSemana(fechaEntregaIso: string, diaEntrega: DiaEntrega): string {
  if (diaEntrega === "domingo") return fechaEntregaIso;
  const lunes = new Date(`${fechaEntregaIso}T00:00:00`);
  const domingo = new Date(lunes);
  domingo.setDate(lunes.getDate() - 1);
  return `${domingo.getFullYear()}-${String(domingo.getMonth() + 1).padStart(2, "0")}-${String(domingo.getDate()).padStart(2, "0")}`;
}

async function esPedidoDuplicado(
  supabase: SupabaseClient,
  clientaId: string,
  diaEntrega: DiaEntrega,
  comidasNuevas: ComidaSeleccionada[]
): Promise<boolean> {
  const { data, error } = await supabase.rpc("comidas_pendientes_de_clienta_dia", {
    p_clienta_id: clientaId,
    p_dia_entrega: diaEntrega,
  });

  if (error || !data) return false;

  const porPedido = new Map<string, string[]>();
  for (const fila of data as (FirmaComida & { pedido_id: string })[]) {
    const lista = porPedido.get(fila.pedido_id) ?? [];
    lista.push(firmaComida(fila));
    porPedido.set(fila.pedido_id, lista);
  }

  const firmasNuevas = comidasNuevas.map(firmaComida).sort();

  for (const firmas of porPedido.values()) {
    const ordenadas = [...firmas].sort();
    if (
      ordenadas.length === firmasNuevas.length &&
      ordenadas.every((f, i) => f === firmasNuevas[i])
    ) {
      return true;
    }
  }
  return false;
}

async function validarCodigoDescuento(
  supabase: SupabaseClient,
  codigo: string
): Promise<number> {
  const limpio = codigo.trim();
  if (!limpio) return 0;

  const limpioUpper = limpio.toUpperCase();

  const [codigo5, codigo10] = await Promise.all([
    obtenerConfiguracion(supabase, "codigo_descuento_5"),
    obtenerConfiguracion(supabase, "codigo_descuento_10"),
  ]);

  if (codigo10 && limpioUpper === codigo10.toUpperCase()) return 10;
  if (codigo5 && limpioUpper === codigo5.toUpperCase()) return 5;

  const lista = await obtenerListaDescuentos(supabase);
  const match = lista.find((c) => c.code.toUpperCase() === limpioUpper);
  if (match) return match.pct;

  return 0;
}

const PRECIOS_MACRO: Record<string, number> = {
  sencilla: 12,
  premium: 14,
};

function precioComidaServidor(
  c: ComidaSeleccionada,
  modo: ModoPedido,
  opcionesMenu: OpcionMenu[],
  extrasConfig: { proteina_regular: number; proteina_premium: number; carbohidrato: number; vegetal: number }
): number {
  if (c.es_desayuno) {
    const desayuno = opcionesMenu.find(
      (o) => o.categoria === "desayuno" && o.nombre === c.proteina
    );
    if (!desayuno) return 0;
    const precioBD = Number(desayuno.precio_racion);
    return !isNaN(precioBD) && precioBD > 0 ? precioBD : 0;
  }

  if (!c.carbohidrato && !c.vegetal && !c.extra) {
    // Podria ser un plato
    const plato = opcionesMenu.find(
      (o) => o.categoria === "plato" && o.nombre === c.proteina
    );
    if (plato) {
      if (modo === "macro") {
        const precioBD = Number(plato.precio_macro_gramo);
        return !isNaN(precioBD) && precioBD > 0 ? precioBD : 12;
      }
      const precioBD = Number(plato.precio_racion);
      return !isNaN(precioBD) && precioBD > 0 ? precioBD : 9;
    }
  }

  const proteina = opcionesMenu.find(
    (o) => o.categoria === "proteina" && o.nombre === c.proteina
  );
  if (!proteina) return 0;

  let base = 0;
  if (modo === "macro") {
    const precioBD = Number(proteina.precio_macro_gramo);
    if (!isNaN(precioBD) && precioBD > 0) {
      base = precioBD;
    } else {
      const fallback = proteina.nivel ? PRECIOS_MACRO[proteina.nivel] : undefined;
      base = fallback ?? 0;
    }
  } else {
    const precioBD = Number(proteina.precio_racion);
    if (!isNaN(precioBD) && precioBD > 0) base = precioBD;
  }

  let extra = 0;
  if (c.extra) {
    const nombresExtras = c.extra.split(", ");
    for (const nombre of nombresExtras) {
      const extraProteina = opcionesMenu.find(
        (o) => o.categoria === "proteina" && o.nombre === nombre
      );
      if (extraProteina) {
        if (extraProteina.extra_price_override !== null && extraProteina.extra_price_override !== undefined) {
          extra += Number(extraProteina.extra_price_override);
        } else {
          extra += extraProteina.nivel === "premium"
            ? extrasConfig.proteina_premium
            : extrasConfig.proteina_regular;
        }
        continue;
      }
      const extraCarb = opcionesMenu.find(
        (o) => o.categoria === "carbohidrato" && o.nombre === nombre
      );
      if (extraCarb) {
        if (extraCarb.extra_price_override !== null && extraCarb.extra_price_override !== undefined) {
          extra += Number(extraCarb.extra_price_override);
        } else {
          extra += extrasConfig.carbohidrato;
        }
        continue;
      }
      const extraVeg = opcionesMenu.find(
        (o) => o.categoria === "vegetal" && o.nombre === nombre
      );
      if (extraVeg) {
        if (extraVeg.extra_price_override !== null && extraVeg.extra_price_override !== undefined) {
          extra += Number(extraVeg.extra_price_override);
        } else {
          extra += extrasConfig.vegetal;
        }
      }
    }
  }

  return base + extra;
}

export async function validarCodigoDescuentoAction(
  codigo: string
): Promise<number> {
  const supabase = await createClient();
  return validarCodigoDescuento(supabase, codigo);
}

export async function buscarClientaPorTelefono(
  telefono: string
): Promise<ClientaEncontrada | null> {
  if (!telefono.trim()) return null;

  const supabase = await createClient();
  const { data, error } = await supabase
    .rpc("buscar_clienta_por_telefono", { telefono_buscado: telefono })
    .maybeSingle();

  if (error || !data) return null;
  return data as ClientaEncontrada;
}

function construirMensajeWhatsapp(
  numeroOrden: string,
  datos: DatosEntrega,
  modo: ModoPedido,
  comidas: ComidaSeleccionada[],
  subtotal: number,
  descuentoPct: number,
  sedeNombre: string | null,
  sedeDireccion: string | null
) {
  const lineas = comidas
    .map((c) => {
      const base = c.es_desayuno
        ? c.proteina
        : !c.carbohidrato && !c.vegetal
        ? c.proteina
        : `${c.proteina} + ${c.carbohidrato}${c.vegetal ? ` + ${c.vegetal}` : ""}`;
      const extra = c.extra ? ` + extra: ${c.extra}` : "";
      const gramos =
        modo === "macro" && !c.es_desayuno && c.gramos_proteina !== null
          ? ` (${c.gramos_proteina}g / ${c.gramos_carbohidrato}g)`
          : "";
      const nota = c.comentario ? `\n   _Note: ${c.comentario}_` : "";
      return `*Meal ${c.numero_comida}:* ${base}${extra}${gramos} — ${formatearMoneda(c.precio)}${nota}`;
    })
    .join("\n");

  const diaLabel = datos.dia_entrega === "domingo" ? "Sunday" : "Monday";
  const modoLabel = modo === "macro" ? "Macro" : "By Portion";
  const entregaLinea =
    datos.tipo_entrega === "delivery"
      ? `*Delivery to:* ${datos.direccion_entrega}`
      : `*Pickup at:* ${sedeNombre} — ${sedeDireccion}`;

  const totalLinea =
    descuentoPct > 0
      ? `*Subtotal: ${formatearMoneda(subtotal)}*\n` +
        `*Discount (${descuentoPct}% off): -${formatearMoneda((subtotal * descuentoPct) / 100)}*\n` +
        `*Total: ${formatearMoneda(subtotal - (subtotal * descuentoPct) / 100)}*\n\n`
      : `*Estimated total: ${formatearMoneda(subtotal)}*\n\n`;

  return (
    `*✅ Order #${numeroOrden} received!*\n\n` +
    `Hi JJ Healthy Food! I'd like to place this order (${modoLabel}):\n\n${lineas}\n\n` +
    totalLinea +
    `*${datos.tipo_entrega === "delivery" ? "Delivery" : "Pickup"} day:* ${diaLabel}\n` +
    `${entregaLinea}\n` +
    `*Name:* ${datos.nombre}` +
    (datos.detalles ? `\n*Details:* ${datos.detalles}` : "")
  );
}

export async function enviarPedido(
  datosEntrega: DatosEntrega,
  modo: ModoPedido,
  comidas: ComidaSeleccionada[],
  confirmarDuplicado = false,
  codigoDescuento = ""
): Promise<ResultadoEnvioPedido> {
  console.log("=== INICIO ENVIAR PEDIDO ===");

  console.log("Modo:", modo);
  console.log("Comidas:", comidas.length);

  if (!Array.isArray(comidas) || comidas.length < 1 || comidas.length > 250 ||
      !["racion", "macro"].includes(modo) || !["domingo", "lunes"].includes(datosEntrega.dia_entrega) ||
      !["pickup", "delivery"].includes(datosEntrega.tipo_entrega) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(datosEntrega.fecha_entrega)) {
    console.log("Error: No hay comidas");
    return { success: false, error: "Choose at least one meal." };
  }
  if (!datosEntrega.nombre.trim() || !datosEntrega.telefono.trim()) {
    console.log("Error: Faltan datos");
    return { success: false, error: "Your pickup details are missing." };
  }

  const supabase = await createClient();

  let sedeElegida: { nombre: string; direccion: string } | null = null;
  if (datosEntrega.tipo_entrega === "delivery") {
    if (!esDireccionFloridaValida(datosEntrega.direccion_entrega)) {
      console.log("Error: direccion de delivery invalida");
      return {
        success: false,
        error: "Please enter a valid Florida delivery address with a zip code.",
      };
    }
  } else {
    const sedesActivas = await listarSedesActivas(supabase);
    sedeElegida = sedesActivas.find((s) => s.id === datosEntrega.sede_id) ?? null;
    if (!sedeElegida) {
      console.log("Error: sede de retiro invalida o inactiva");
      return {
        success: false,
        error: "Please choose a valid pickup location and try again.",
      };
    }
  }

  const limiteConfig = await obtenerConfiguracion(supabase, "limite_comidas_semana");
  const limite = limiteConfig ? parseInt(limiteConfig, 10) : 0;
  if (limite > 0) {
    const domingo = domingoDeLaSemana(datosEntrega.fecha_entrega, datosEntrega.dia_entrega);
    const { data: totalActual } = await supabase.rpc("contar_comidas_fin_de_semana", {
      p_fecha_domingo: domingo,
    });
    const actual = typeof totalActual === "number" ? totalActual : 0;
    if (actual + comidas.length > limite) {
      console.log("Limite de comidas del fin de semana alcanzado:", actual, "/", limite);
      const numeroNegocio =
        (await obtenerConfiguracion(supabase, "whatsapp_numero")) ??
        process.env.NEXT_PUBLIC_WHATSAPP_NUMBER ??
        "";
      const mensaje =
        `Hi! I'd like to order ${comidas.length} meal${comidas.length === 1 ? "" : "s"} ` +
        `for ${datosEntrega.dia_entrega === "domingo" ? "Sunday" : "Monday"}, but the system says ` +
        `this weekend is already at ${actual}/${limite} meals. My name is ${datosEntrega.nombre}. ` +
        `Could you make room for my order?`;
      return {
        success: false,
        error: "This weekend's meal capacity has been reached.",
        esLimiteAlcanzado: true,
        whatsappSolicitudUrl: `https://wa.me/${numeroNegocio}?text=${encodeURIComponent(mensaje)}`,
      };
    }
  }

  console.log("Intentando upsert clienta...");
  const { data: clientaId, error: clientaError } = await supabase.rpc(
    "upsert_clienta_publica",
    {
      p_telefono: datosEntrega.telefono,
      p_nombre: datosEntrega.nombre,
      p_direccion:
        datosEntrega.tipo_entrega === "delivery"
          ? datosEntrega.direccion_entrega.trim()
          : null,
    }
  );

  console.log("Resultado upsert:", { clientaId, clientaError });

  if (clientaError || !clientaId) {
    console.log("Error en upsert:", clientaError);
    return { success: false, error: "We couldn't save your details. Please try again." };
  }

  if (!confirmarDuplicado) {
    const duplicado = await esPedidoDuplicado(
      supabase,
      clientaId as string,
      datosEntrega.dia_entrega,
      comidas
    );
    if (duplicado) {
      console.log("Posible pedido duplicado detectado");
      return {
        success: false,
        error: "This looks like a duplicate order.",
        esDuplicado: true,
      };
    }
  }

  try {
    // Recalcular precios en el servidor para evitar manipulacion del lado del cliente.
    const [opcionesMenu, extrasConfig] = await Promise.all([
      listarOpcionesMenu(supabase),
      listarExtrasConfig(supabase),
    ]);
    if (comidas.some(c => !c || typeof c.proteina !== "string" ||
      typeof c.carbohidrato !== "string" || typeof c.es_desayuno !== "boolean" ||
      [c.gramos_proteina, c.gramos_carbohidrato].some(g => g !== null &&
        (typeof g !== "number" || !Number.isFinite(g) || g < 0 || g > 99999.9)) ||
      (c.extra && (c.es_desayuno || (!c.carbohidrato && !c.vegetal && opcionesMenu.some(o => o.categoria === "plato" && o.nombre === c.proteina)) || typeof c.extra !== "string" || c.extra.split(", ").some(nombre =>
        !opcionesMenu.some(o => o.nombre === nombre && !o.excluido_extra &&
          ["proteina", "carbohidrato", "vegetal"].includes(o.categoria))))))) {
      return { success: false, error: "Some meal selections are invalid. Please review your order." };
    }
    // Never trust prices received from the browser.
    const comidasConPreciosCorrectos = comidas.map((c, i) => ({
      ...c,
      numero_comida: i + 1,
      precio: Math.round(precioComidaServidor(c, modo, opcionesMenu, extrasConfig) * 100) / 100,
    }));
    if (comidasConPreciosCorrectos.some(c => !Number.isFinite(c.precio) || c.precio <= 0)) {
      return { success: false, error: "One or more meal prices are invalid. Please refresh your menu." };
    }
    const subtotal = comidasConPreciosCorrectos.reduce((sum, c) => sum + c.precio, 0);
    const descuentoPct = await validarCodigoDescuento(supabase, codigoDescuento);
    const total = Math.round(subtotal * (100 - descuentoPct)) / 100;
    if (!Number.isInteger(descuentoPct) || descuentoPct < 0 || descuentoPct > 100 || !Number.isFinite(total) || total < 0) {
      return { success: false, error: "Invalid order total." };
    }

    console.log("Creando pedido...");
    const datosPedido = {
      clienta_id: clientaId as string,
      dia_entrega: datosEntrega.dia_entrega,
      fecha_entrega: datosEntrega.fecha_entrega,
      modo,
      precio_total: total,
      notas: datosEntrega.detalles.trim() || undefined,
      tipo_entrega: datosEntrega.tipo_entrega,
      sede_nombre: sedeElegida?.nombre ?? undefined,
      sede_direccion: sedeElegida?.direccion ?? undefined,
      direccion_entrega:
        datosEntrega.tipo_entrega === "delivery"
          ? datosEntrega.direccion_entrega.trim()
          : undefined,
      descuento_pct: descuentoPct,
      codigo_descuento: descuentoPct > 0 ? codigoDescuento.trim() : undefined,
    };
    if (stripeEnabled()) {
      if (total < 0.5) return { success: false, error: "The order total must be at least $0.50." };
      const checkoutUrl = await startStripeCheckout(
        datosPedido, comidasConPreciosCorrectos, Math.round(total * 100)
      );
      return { success: true, checkoutUrl };
    }
    const pedido = await crearPedido(supabase, datosPedido);

    console.log("Pedido creado:", pedido.id);

    console.log("Creando comidas...");
    await crearComidasPedido(
      supabase,
      comidasConPreciosCorrectos.map((c) => ({ ...c, pedido_id: pedido.id }))
    );

    console.log("Comidas creadas OK");

    const numeroOrden = pedido.id.slice(0, 5).toUpperCase();
    const numeroNegocio =
      (await obtenerConfiguracion(supabase, "whatsapp_numero")) ??
      process.env.NEXT_PUBLIC_WHATSAPP_NUMBER ??
      "";
    const mensaje = construirMensajeWhatsapp(
      numeroOrden,
      datosEntrega,
      modo,
      comidasConPreciosCorrectos,
      subtotal,
      descuentoPct,
      sedeElegida?.nombre ?? null,
      sedeElegida?.direccion ?? null
    );
    const whatsappUrl = `https://wa.me/${numeroNegocio}?text=${encodeURIComponent(mensaje)}`;

    console.log("=== PEDIDO COMPLETADO ===");
    return { success: true, whatsappUrl };
  } catch (e) {
    console.error("=== ERROR AL CREAR PEDIDO ===");
    if (e instanceof Error && e.message.includes("CAPACITY_REACHED")) return { success: false, error: "This weekend’s meal capacity has been reached." };
    console.error("Order creation failed", e instanceof Error ? e.name : "Database error");
    return { success: false, error: "We couldn't create your order. Please try again." };
  }
}
