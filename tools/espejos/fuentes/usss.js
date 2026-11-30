// Most Wanted del U.S. Secret Service (cibercrimen y fraude financiero).
// Dominio publico. Esquema de parseUSSS(): {n, a, d, nat, rw, fo, ph, o, u}.
//
// El listado trae las 32 fichas en el HTML estatico, asi que basta una peticion
// para la lista y una por ficha.
"use strict";
const { bajar, texto, bloquesPorClase, camposRotulados, unir, hoy, dormir } = require("../html.js");

const BASE = "https://www.secretservice.gov";
const LISTA = BASE + "/investigations/mostwanted";
const ROTULOS = ["ALIASES", "DOB", "NATIONALITY", "CITIZENSHIP", "HEIGHT", "WEIGHT",
                 "HAIR COLOR", "EYE COLOR", "U.S. SECRET SERVICE FIELD OFFICE", "CASE SUMMARY"];

async function construir(aviso) {
  const lista = await bajar(LISTA, { segundos: 90 });
  const rutas = [...new Set(
    [...lista.matchAll(/href="(\/investigations\/mostwanted\/[a-z0-9-]+)"/g)].map((m) => m[1])
  )];
  if (rutas.length < 20) throw new Error("el listado solo trae " + rutas.length + " fichas");

  const items = [];
  const fallaron = [];
  for (const u of rutas) {
    let ficha;
    try { ficha = await bajar(BASE + u, { segundos: 60 }); }
    catch (e) { fallaron.push(u + " (" + e.message + ")"); continue; }

    const h1 = /<h1[^>]*>([^]*?)<\/h1>/.exec(ficha);
    const n = h1 ? texto(h1[1]) : "";
    if (!n) { fallaron.push(u + " (sin h1)"); continue; }

    // El cuerpo con los datos es el .field--name-body que lleva los rotulos.
    // La pagina trae varios con esa misma clase (uno es el buscador de Google),
    // y de los que si tienen los datos se toma el MAS CHICO, que es el interior.
    // Se busca sobre el TEXTO, no sobre el HTML: hay fichas que escriben
    // "<strong>ALIASES</strong>:" y ahi la cadena "ALIASES:" no existe en el
    // HTML (cinco de 32 se perdian por eso).
    const candidatos = bloquesPorClase(ficha, "field--name-body")
      .filter((t) => /ALIASES/i.test(texto(t)) && /DOB/i.test(texto(t)))
      .sort((a, b) => a.length - b.length);
    if (!candidatos.length) { fallaron.push(u + " (ningun cuerpo con los rotulos)"); continue; }
    const cuerpo = candidatos[0];

    // Esta ficha escribe "U. S." con espacio y, sin normalizarlo, la oficina se
    // va pegada al color de ojos (le pasaba al espejo de ago-2026 con Ieremenko).
    const plano = texto(cuerpo).replace(/U\.\s+S\./g, "U.S.");
    const c = camposRotulados(plano, ROTULOS);
    const rw = (/^\$\s*([\d.,]+\s*[MK]?)\s*Reward/i.exec(plano) || [, ""])[1].replace(/\s+/g, "");

    items.push({
      n: n,
      a: c.valor("ALIASES"),
      d: c.valor("DOB"),
      nat: c.valor("NATIONALITY"),
      rw: rw ? "$" + rw : "",
      fo: c.valor("U.S. SECRET SERVICE FIELD OFFICE"),
      ph: unir([c.valor("HEIGHT"), c.valor("WEIGHT"), c.valor("HAIR COLOR"), c.valor("EYE COLOR")]),
      o: c.valor("CASE SUMMARY").slice(0, 220),
      u: u,
    });
    await dormir(700);
  }

  // Una ficha caida NO puede escribir un espejo incompleto: en una lista de
  // buscados, perder a una persona en silencio es justo el error que importa, y
  // los guardas de armar.js (minimo y la mitad de lo previo) no lo atrapan.
  // Visto en la primera corrida: 5 de 32 fallaron por ir demasiado rapido y el
  // archivo se escribio con 27. Mejor conservar la copia previa y reintentar
  // mañana; el paso de frescura avisa si esto se vuelve cronico.
  if (fallaron.length) {
    throw new Error(fallaron.length + " de " + rutas.length + " fichas no se pudieron leer: " + fallaron.join(", "));
  }
  return {
    source: "U.S. Secret Service - Most Wanted Fugitives",
    url: LISTA, captured: hoy(), items: items,
  };
}

module.exports = [{ id: "USSS", file: "USSS.json", cada_dias: 30, minimo: 20, construir: construir }];
