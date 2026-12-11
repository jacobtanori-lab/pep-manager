#!/usr/bin/env node
/*
 * Arma los paquetes data/<PAQUETE>.json.gz a partir de paquetes.json.
 * Lo corre el GitHub Action (Node 20); la logica de leer cada fuente vive en
 * motor.js, que es el mismo archivo que se prueba en el navegador.
 *
 *   node tools/paquetes/armar.js paquetes.json data data/_mirror_fallas.json
 *
 * Reglas, todas para que una fuente rota NO se lleve datos buenos:
 *   - Si una fuente falla (red, HTTP, formato, o trae menos de su 'minimo'),
 *     se conservan SUS registros del paquete anterior y se anota la falla.
 *   - Si una fuente que tenia 10 o mas registros de pronto trae menos de la
 *     mitad, se trata como falla: casi siempre es una respuesta parcial o un
 *     cambio de formato, no una purga real de la lista.
 *   - Las fallas van a data/_mirror_fallas.json con la MISMA forma que usan
 *     los demas pasos (fallando_desde, fallando_desde_ts, ultimo_error) y la
 *     llave "PAQ:<id>", asi el paso "Verificar frescura del espejo" las vigila
 *     y pone el job en rojo si una fuente pasa de 7 dias sin actualizarse.
 *   - El archivo solo se reescribe si su contenido cambio, y no lleva fechas
 *     de generacion: asi no hay commits diarios espurios.
 *   - Un error inesperado de este script NO tumba el job (los demas espejos
 *     del dia se commitean igual): marca todas las fuentes como fallando y
 *     sale con 0. El paso de frescura se encarga de hacerlo visible.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const Motor = require("./motor.js");

const [, , rutaCfg = "paquetes.json", dirData = "data",
  rutaEstado = path.join("data", "_mirror_fallas.json")] = process.argv;
// Siempre se manda un User-Agent propio: state.gov (y otros sitios del
// gobierno de EE. UU. detras de Akamai) responden 403 al "node" que pone
// fetch por defecto, y 200 a este.
const UA = "Mozilla/5.0 (compatible; pep-manager-mirror/1.0)";
const HOY = new Date().toISOString().slice(0, 10);
const AHORA = Math.floor(Date.now() / 1000);

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

// fetch con tiempo maximo y 3 intentos ante fallos de red, 429 y 5xx. Un 4xx
// distinto se devuelve tal cual: el motor lo necesita para saber, por
// ejemplo, que WordPress ya no tiene mas paginas (400).
async function traer(url, cfg) {
  let ultimo;
  for (let i = 0; i < 3; i++) {
    if (i > 0) await espera(3000 * i);
    try {
      const headers = { "User-Agent": cfg.ua || UA, "Accept": "application/json, text/csv;q=0.9, */*;q=0.8" };
      // Hay APIs que deciden el idioma por esta cabecera y, si no la
      // reconocen, mandan los nombres VACIOS (Senado de Uzbekistan).
      if (cfg.idioma) headers["Accept-Language"] = cfg.idioma;
      const r = await fetch(url, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout((cfg.max_time || 120) * 1000),
      });
      if (r.status === 429 || r.status >= 500) { ultimo = new Error("HTTP " + r.status + " en " + url); continue; }
      return r;
    } catch (e) {
      // "fetch failed" no dice nada: la causa real (certificado, DNS,
      // conexion rechazada, tiempo agotado) viene en e.cause.
      const causa = e && e.cause ? (e.cause.code || e.cause.message || "") : "";
      ultimo = new Error(((e && e.message) || String(e)) + (causa ? " (" + causa + ")" : ""));
    }
  }
  throw ultimo;
}

function leerJSON(ruta, defecto) {
  try { return JSON.parse(fs.readFileSync(ruta, "utf8")); } catch (_) { return defecto; }
}

function leerPaquetePrevio(archivo) {
  if (!fs.existsSync(archivo)) return { texto: null, items: [] };
  try {
    const texto = zlib.gunzipSync(fs.readFileSync(archivo)).toString("utf8");
    return { texto, items: JSON.parse(texto).items || [] };
  } catch (e) {
    console.log("::warning::No pude leer " + archivo + " (" + e.message + "); se trata como vacio.");
    return { texto: null, items: [] };
  }
}

function marcarFalla(estado, clave, mensaje) {
  const prev = estado[clave] || {};
  estado[clave] = {
    fallando_desde: prev.fallando_desde || HOY,
    fallando_desde_ts: prev.fallando_desde_ts || AHORA,
    ultimo_error: String(mensaje).replace(/\s+/g, " ").slice(0, 300),
  };
}

function guardarEstado(estado) {
  fs.writeFileSync(rutaEstado, JSON.stringify(estado, null, 2) + "\n");
}

async function principal() {
  const cfg = JSON.parse(fs.readFileSync(rutaCfg, "utf8"));
  const estado = leerJSON(rutaEstado, {});
  const fuentes = (cfg.fuentes || []).filter((f) => !f.desactivada);

  // Validar TODO antes de bajar nada: un error de configuracion se reporta
  // como falla de esa fuente, con el motivo exacto.
  const invalidas = new Set();
  for (const f of fuentes) {
    const errs = Motor.validarFuente(f, cfg.paquetes);
    if (errs.length) {
      invalidas.add(f.id);
      marcarFalla(estado, "PAQ:" + f.id, "configuracion invalida: " + errs.join("; "));
      console.log("::error::paquetes.json, fuente '" + (f.id || "?") + "': " + errs.join("; "));
    }
  }

  const resumen = [];
  for (const [paq, info] of Object.entries(cfg.paquetes || {})) {
    const archivo = path.join(dirData, paq + ".json.gz");
    const previo = leerPaquetePrevio(archivo);
    const items = [];

    for (const f of fuentes.filter((x) => x.paquete === paq)) {
      const clave = "PAQ:" + f.id;
      const origen = paq + ":" + f.id;
      const viejos = previo.items.filter((r) => r.lista_origen === origen);
      if (invalidas.has(f.id)) { viejos.forEach((r) => items.push(r)); continue; }
      try {
        // ESPEJO MANUAL: fuentes que bloquean a los clientes automaticos
        // (Akamai en el Congreso y el Senado de Espana) y que el usuario baja
        // desde su navegador. El archivo vive en el repo ("archivo", ruta
        // relativa a la raiz) y se lee de ahi en vez de bajarse. "capturado"
        // es la fecha en que se bajo: pasado "max_dias" (30 por defecto) la
        // fuente se marca como falla para que el paso de frescura avise,
        // pero sus registros se siguen usando.
        const fetchFn = f.archivo
          ? async () => new Response(fs.readFileSync(path.join(path.dirname(path.resolve(rutaCfg)), f.archivo)))
          : (u) => traer(u, f);
        const { crudos, paginas } = await Motor.descargarFuente(f, fetchFn);
        const m = Motor.mapearFuente(crudos, f, paq, info, HOY);
        const n = m.registros.length;
        const minimo = f.minimo || 1;
        if (n < minimo) throw new Error("trajo " + n + " registros; el minimo configurado es " + minimo);
        if (viejos.length >= 10 && n < viejos.length / 2) {
          throw new Error("bajo de " + viejos.length + " a " + n + " registros; parece respuesta parcial");
        }
        m.registros.forEach((r) => items.push(r));
        const dias = f.archivo && f.capturado ? Math.floor((Date.parse(HOY) - Date.parse(f.capturado)) / 86400000) : 0;
        if (f.archivo && (!f.capturado || dias > (f.max_dias || 30))) {
          marcarFalla(estado, clave, "espejo MANUAL " + (f.capturado ? "con " + dias + " dias (capturado " + f.capturado + ")" : "sin fecha de captura") +
            ": hay que volver a bajar " + f.archivo + " desde un navegador");
        } else {
          delete estado[clave];
        }
        console.log("OK " + f.id + ": " + n + " registros (" + paginas + " pag., " + m.leidos + " leidos, " +
          m.filtrados + " filtrados, " + m.sinNombre + " sin nombre; antes " + viejos.length + ")");
        resumen.push([paq, f.id, "OK", n]);
      } catch (e) {
        viejos.forEach((r) => items.push(r));
        marcarFalla(estado, clave, e.message || e);
        console.log("::warning::" + f.id + ": " + (e.message || e) + ". Se conservan sus " + viejos.length + " registros previos.");
        resumen.push([paq, f.id, "FALLA", viejos.length]);
      }
    }

    // Registros de fuentes que ya no estan en paquetes.json: se descartan.
    // Quitar una fuente del archivo es la forma de sacarla del paquete.
    items.sort((a, b) => (a.registro_id < b.registro_id ? -1 : a.registro_id > b.registro_id ? 1 : 0));
    const texto = JSON.stringify({ paquete: paq, nombre: info.nombre, items });
    if (texto !== previo.texto) {
      fs.writeFileSync(archivo, zlib.gzipSync(Buffer.from(texto, "utf8"), { level: 9 }));
      console.log("ESCRITO " + archivo + ": " + items.length + " registros");
    } else {
      console.log("SIN CAMBIOS " + archivo + ": " + items.length + " registros");
    }
  }

  // Fuentes que ya no existen en paquetes.json no deben seguir "fallando".
  const vigentes = new Set(fuentes.map((f) => "PAQ:" + f.id));
  Object.keys(estado).forEach((k) => { if (k.startsWith("PAQ:") && !vigentes.has(k)) delete estado[k]; });
  guardarEstado(estado);

  console.log("");
  resumen.forEach((r) => console.log("  " + r[0].padEnd(15) + r[1].padEnd(32) + r[2].padEnd(6) + String(r[3]).padStart(7)));
}

principal().catch((e) => {
  console.log("::error::armar.js fallo de forma inesperada: " + (e && e.stack ? e.stack : e));
  try {
    const estado = leerJSON(rutaEstado, {});
    const cfg = leerJSON(rutaCfg, null);
    const fuentes = (cfg && cfg.fuentes) ? cfg.fuentes.filter((f) => !f.desactivada) : [];
    if (fuentes.length) fuentes.forEach((f) => marcarFalla(estado, "PAQ:" + f.id, "armar.js fallo: " + (e && e.message)));
    else marcarFalla(estado, "PAQ:_config", "paquetes.json ilegible o armar.js fallo: " + (e && e.message));
    guardarEstado(estado);
  } catch (_) { /* si ni esto se puede, el ::error:: de arriba queda en el log */ }
  process.exit(0);
});
