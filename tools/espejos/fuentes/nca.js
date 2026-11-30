// Most Wanted de la National Crime Agency (Reino Unido). Open Government
// Licence v3.0. Esquema que espera parseNCA(): {n, w, ph, u}.
"use strict";
const { bajar, texto, hoy } = require("../html.js");

const BASE = "https://www.nationalcrimeagency.gov.uk";
// limit=0 trae todas en una sola pagina. Los corchetes de areas[0] van
// codificados: sin eso, curl los toma por un rango y falla.
const URL = BASE + "/most-wanted-search?searchword=&searchphrase=all&limit=0&areas%5B0%5D=mostwanted";

async function construir() {
  const html = await bajar(URL, { segundos: 90 });
  const items = [];
  const vistos = new Set();
  // Un bloque por ficha: el <a> de la imagen envuelve el h3 con el nombre y el
  // parrafo con el motivo.
  for (const m of html.matchAll(/<a href="(\/most-wanted\/[a-z0-9-]+)">([^]*?)<\/a>/g)) {
    const u = m[1], bloque = m[2];
    const h3 = /<h3>([^]*?)<\/h3>/.exec(bloque);
    if (!h3) continue;                       // enlaces de "leer mas", sin ficha
    const n = texto(h3[1]);
    if (!n || vistos.has(u)) continue;
    vistos.add(u);
    const img = /<img[^>]+src="([^"#]+)/.exec(bloque);   // el src lleva un #joomlaImage que se corta
    const p = /<div class="intro-text">\s*<p>([^]*?)<\/p>/.exec(bloque);
    items.push({ n: n, w: texto(p ? p[1] : ""), ph: img ? img[1] : "", u: BASE + u });
  }
  items.sort((a, b) => a.u.localeCompare(b.u));
  return {
    source: "UK National Crime Agency - Most Wanted",
    url: BASE + "/most-wanted-search?searchword=&searchphrase=all&limit=0&areas[0]=mostwanted",
    captured: hoy(), items: items,
  };
}

module.exports = [{ id: "NCA", file: "NCA.json", cada_dias: 1, minimo: 10, construir: construir }];
