// Most Wanted de ICE / HSI. Dominio publico. Esquema de parseICE():
// {slug, n, a, g, nat, pob, age, w, rw, loc, phys, s, ph, u}.
//
// El listado son 3 paginas (?page=0..2) y una de las tarjetas apunta a la
// pagina "captured", que no es una ficha: se descarta por nombre.
"use strict";
const { bajar, texto, bloquePorClase, unir, hoy, dormir } = require("../html.js");

const BASE = "https://www.ice.gov";
const LISTA = BASE + "/most-wanted";
// Rotulo con el que empieza el texto de cada campo, para quitarselo.
const ROTULO = {
  "field-most-wanted-name": "Name",
  "field-most-wanted-alias": "Alias",
  "field-gender": "Gender",
  "field-place-of-birth": "Place of Birth",
  "field-age": "Age",
  "field-last-known-location": "Last Known Location",
  "field-height": "Height",
  "field-weight": "Weight",
  "field-skin-tone": "Skin Tone",
  "field-eyes": "Eyes",
  "field-hair": "Hair",
};

async function construir(aviso) {
  const rutas = [];
  for (const p of [0, 1, 2]) {
    const pag = await bajar(LISTA + "?page=" + p, { segundos: 90 });
    for (const m of pag.matchAll(/href="((?:https:\/\/www\.ice\.gov)?\/most-wanted\/[A-Za-z0-9-]+)"/g)) {
      const u = m[1].replace(BASE, "");
      if (/^\/most-wanted\/captured$/i.test(u)) continue;
      if (!rutas.includes(u)) rutas.push(u);
    }
    await dormir(300);
  }
  if (rutas.length < 20) throw new Error("el listado solo trae " + rutas.length + " fichas");

  const items = [];
  const fallaron = [];
  for (const u of rutas) {
    let ficha;
    try { ficha = await bajar(BASE + u, { segundos: 60 }); }
    catch (e) { fallaron.push(u + " (" + e.message + ")"); continue; }

    const val = (clase) => {
      let t = texto(bloquePorClase(ficha, "field--name-" + clase));
      const r = ROTULO[clase];
      if (r && t.indexOf(r) === 0) t = t.slice(r.length).trim();
      return t;
    };

    const h1 = /<h1[^>]*>([^]*?)<\/h1>/.exec(ficha);
    const n = val("field-most-wanted-name") || (h1 ? texto(h1[1]) : "");
    if (!n) { fallaron.push(u); continue; }

    const pob = val("field-place-of-birth");
    const partes = pob.split(",").map((s) => s.trim()).filter(Boolean);
    // El resumen vive en el .field--name-body de dentro de .mw-summary-wrapper;
    // el de fuera es el pie del sitio.
    const envoltura = bloquePorClase(ficha, "mw-summary-wrapper");
    const img = /<img[^>]+src="([^"]*most_wanted[^"]*)"/i.exec(ficha)
             || /<img[^>]+src="([^"]*\/files\/[^"]+)"/i.exec(bloquePorClase(ficha, "field--name-field-most-wanted-image"));

    items.push({
      slug: u.split("/").filter(Boolean).pop(),
      n: n,
      a: val("field-most-wanted-alias"),
      g: val("field-gender"),
      nat: partes.length ? partes[partes.length - 1] : "",
      pob: pob,
      age: val("field-age"),
      w: val("field-wanted-for"),
      rw: val("field-most-wanted-reward"),
      loc: val("field-last-known-location"),
      phys: unir([
        val("field-height") && "H:" + val("field-height"),
        val("field-weight") && "P:" + val("field-weight"),
        val("field-eyes") && "ojos:" + val("field-eyes"),
        val("field-hair") && "cab:" + val("field-hair"),
        val("field-skin-tone") && "piel:" + val("field-skin-tone"),
      ], " "),
      s: texto(bloquePorClase(envoltura, "field--name-body")).slice(0, 600),
      ph: img ? new URL(img[1], BASE).href : "",
      u: BASE + u,
    });
    await dormir(700);
  }

  // Igual que en USSS: una ficha caida conserva la copia previa en vez de
  // escribir un espejo al que le falta gente.
  if (fallaron.length) {
    throw new Error(fallaron.length + " de " + rutas.length + " fichas no se pudieron leer: " + fallaron.join(", "));
  }
  return {
    source: "U.S. Immigration and Customs Enforcement (ICE) - Most Wanted",
    url: LISTA, captured: hoy(), items: items,
  };
}

module.exports = [{ id: "ICE", file: "ICE.json", cada_dias: 30, minimo: 20, construir: construir }];
