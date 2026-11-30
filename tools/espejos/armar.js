#!/usr/bin/env node
// Arma los espejos que NO son una copia directa de un archivo publicado: hay
// que leer el sitio y transformarlo al esquema que espera su adaptador en
// index.html. Son seis de las siete que antes se refrescaban a mano.
//
//   node tools/espejos/armar.js <dirDatos> <archivoEstado> [--forzar ID,ID|todo]
//
// Cadencia POR FUENTE (`cada_dias`): las que son UNA sola peticion corren a
// diario con el resto del espejo; USSS e ICE piden una pagina por ficha (~33 y
// ~38 peticiones), asi que corren cada 30 dias. La cuenta sale del campo
// `captured` del archivo que ya esta en data/, no de un calendario aparte.
//
// NUNCA tumba el job: una fuente que falla conserva su copia previa y queda
// anotada en el estado con la llave ESP:<id>. Quien pone el job en rojo es el
// paso "Verificar frescura del espejo", que mira `captured` contra
// MAX_DIAS_CAPTURA; asi una falla pasajera solo avisa y una fuente muerta
// termina doliendo.
//
// US MARSHALS NO ESTA AQUI a proposito: usmarshals.gov responde 403 de Akamai a
// cualquier cliente que no sea un navegador. Sortear ese bloqueo seria evadir
// un control que el sitio puso a proposito, asi que sigue siendo espejo manual
// y el paso de frescura avisa a los 30 dias.
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const FUENTES = [].concat(
  require("./fuentes/organizaciones.js"),
  require("./fuentes/nca.js"),
  require("./fuentes/usss.js"),
  require("./fuentes/ice.js")
);

const dirDatos = process.argv[2] || "data";
const archEstado = process.argv[3] || path.join(dirDatos, "_mirror_fallas.json");
// Acepta las dos formas: "--forzar USSS,ICE" y "--forzar=USSS,ICE".
let crudoForzar = "";
const iFlag = process.argv.findIndex((a) => a === "--forzar" || a.startsWith("--forzar="));
if (iFlag >= 0) {
  crudoForzar = process.argv[iFlag].includes("=")
    ? process.argv[iFlag].split("=").slice(1).join("=")
    : (process.argv[iFlag + 1] || "");
}
const forzar = new Set(crudoForzar.split(",").map((s) => s.trim()).filter(Boolean));
const forzarTodo = forzar.has("todo");

const aviso = (m) => console.log("::warning::" + m);
const hoyISO = new Date().toISOString().slice(0, 10);
const ahoraTS = Math.floor(Date.now() / 1000);

function leerEstado() {
  try { return JSON.parse(fs.readFileSync(archEstado, "utf8")); } catch (_) { return {}; }
}
function guardarEstado(e) {
  fs.writeFileSync(archEstado, JSON.stringify(e, null, 2) + "\n");
}
function marcarOk(estado, id) { delete estado["ESP:" + id]; }
function marcarFalla(estado, id, msg) {
  const k = "ESP:" + id;
  const previo = estado[k] || {};
  estado[k] = {
    fallando_desde: previo.fallando_desde || hoyISO,
    fallando_desde_ts: previo.fallando_desde_ts || ahoraTS,
    ultimo_error: msg,
  };
}

function leerPrevio(file) {
  const gz = path.join(dirDatos, file + ".gz");
  if (!fs.existsSync(gz)) return null;
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(gz)).toString("utf8")); } catch (_) { return null; }
}

function diasDesde(iso) {
  if (!iso) return Infinity;
  const t = Date.parse(iso + "T00:00:00Z");
  if (Number.isNaN(t)) return Infinity;
  return Math.floor((Date.now() - t) / 86400000);
}

(async function principal() {
  const estado = leerEstado();
  let escritos = 0, saltados = 0, fallidos = 0, iguales = 0;

  for (const f of FUENTES) {
    const previo = leerPrevio(f.file);
    const edad = diasDesde(previo && previo.captured);

    if (!forzarTodo && !forzar.has(f.id) && previo && edad < f.cada_dias) {
      console.log("  " + f.id + ": al dia (capturado hace " + edad + " d, cadencia " + f.cada_dias + " d)");
      saltados++;
      continue;
    }

    let obj;
    try {
      obj = await f.construir(aviso);
    } catch (e) {
      aviso(f.id + " fallo: " + (e && e.message ? e.message : e) + "; se conserva la copia previa");
      marcarFalla(estado, f.id, String(e && e.message ? e.message : e));
      fallidos++;
      continue;
    }

    const n = (obj.items || []).length;
    const antes = previo ? (previo.items || []).length : 0;
    // Dos frenos, los mismos que usan los paquetes: un minimo absoluto y la
    // mitad de lo que habia. Un sitio que cambia de plantilla suele devolver
    // 200 con cero o con un puñado de registros, y eso no debe pisar el espejo.
    if (n < f.minimo) {
      aviso(f.id + ": solo " + n + " registros (minimo " + f.minimo + "); se conserva la copia previa");
      marcarFalla(estado, f.id, "solo " + n + " registros (minimo " + f.minimo + ")");
      fallidos++;
      continue;
    }
    if (antes && n < antes / 2) {
      aviso(f.id + ": " + n + " registros contra " + antes + " de antes, menos de la mitad; se conserva la copia previa");
      marcarFalla(estado, f.id, n + " registros contra " + antes + " previos");
      fallidos++;
      continue;
    }
    if ((obj.items || []).some((i) => !String(i.n || "").trim())) {
      aviso(f.id + ": hay registros sin nombre; se conserva la copia previa");
      marcarFalla(estado, f.id, "registros sin nombre");
      fallidos++;
      continue;
    }

    // Si el contenido es identico al de la copia previa (salvo la fecha de
    // captura), no se reescribe: asi no se generan commits diarios espurios,
    // que es lo mismo que busca el `gzip -n` del resto del workflow.
    const comparable = (o) => JSON.stringify(Object.assign({}, o, { captured: "" }));
    if (previo && comparable(previo) === comparable(obj)) {
      console.log("  " + f.id + ": sin cambios (" + n + " registros)");
      marcarOk(estado, f.id);
      iguales++;
      continue;
    }

    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(obj), "utf8"), { level: 9 });
    fs.writeFileSync(path.join(dirDatos, f.file + ".gz"), gz);
    console.log("  OK " + f.id + ": " + n + " registros" + (antes ? " (antes " + antes + ")" : "") +
                " -> " + f.file + ".gz (" + gz.length + " bytes)");
    marcarOk(estado, f.id);
    escritos++;
  }

  guardarEstado(estado);
  console.log("espejos raspados: " + escritos + " actualizados, " + iguales + " sin cambios, " +
              saltados + " al dia, " + fallidos + " con falla");
  // Sale en 0 siempre: el rojo lo decide el paso de frescura.
})().catch((e) => {
  console.log("::error::armar.js de espejos se cayo: " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
