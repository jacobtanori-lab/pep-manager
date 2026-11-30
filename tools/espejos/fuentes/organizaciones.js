// Las tres listas de ORGANIZACIONES terroristas. Comparten el esquema que
// espera parseTerrorOrgs() en index.html: {n, a, dt, ds?}.
"use strict";
const { bajar, ent, texto, hoy } = require("../html.js");

// ---------------------------------------------------------------- Canada
// XML Atom OFICIAL. Mejor que raspar crrnt-lstd-ntts-en.aspx, que no trae la
// fecha por entidad (de ahi que las 89 del espejo de ago-2026 la tuvieran
// vacia) y que perdia a ETA.
async function caTerror() {
  const xml = await bajar("https://www.publicsafety.gc.ca/cnt/_xml/lstd-ntts-eng.xml", { segundos: 90 });
  const tag = (b, t) => {
    const m = new RegExp("<" + t + ">([^]*?)</" + t + ">").exec(b);
    return m ? ent(m[1]) : "";
  };
  const items = [];
  for (const m of xml.matchAll(/<entry>([^]*?)<\/entry>/g)) {
    const b = m[1];
    const n = tag(b, "title");
    if (!n) continue;
    const alias = tag(b, "summary");
    items.push({
      n: n,
      a: alias.toUpperCase() === "N/A" ? "" : alias.replace(/\.$/, ""),
      dt: tag(b, "published"),               // fecha en que se listo la entidad
      // 200 caracteres como el espejo anterior: el adaptador manda esto a la
      // columna notas de Excel y el feed trae resumenes de hasta 2,300.
      ds: texto(tag(b, "content")).slice(0, 200),
    });
  }
  items.sort((a, b) => a.n.localeCompare(b.n, "en"));
  return {
    source: "Public Safety Canada - Listed terrorist entities",
    url: "https://www.publicsafety.gc.ca/cnt/_xml/lstd-ntts-eng.xml",
    captured: hoy(), items: items,
  };
}

// ---------------------------------------------------------------- EE. UU.
async function usFto() {
  const html = await bajar("https://www.state.gov/foreign-terrorist-organizations/", { segundos: 90 });
  const i = html.indexOf("Designated Foreign Terrorist Organizations");
  if (i < 0) throw new Error("no aparece el encabezado de la tabla");
  const tabla = /<table[^]*?<\/table>/.exec(html.slice(i));
  if (!tabla) throw new Error("no hay tabla despues del encabezado");
  const items = [];
  for (const m of tabla[0].matchAll(/<tr>\s*<td>([^]*?)<\/td>\s*<td>([^]*?)<\/td>\s*<\/tr>/g)) {
    const dt = texto(m[1]);
    let crudo = texto(m[2]);
    if (!crudo || /^name$/i.test(crudo)) continue;
    // La celda del nombre arrastra el historial de designacion despues de una
    // raya larga ("Abdallah Azzam Brigades - Marwan Hadid Brigades Amendment
    // (November 2, 2017)"). Eso es historia del expediente, no un nombre con
    // el que cotejar, asi que se corta ahi.
    crudo = crudo.split(/\s*—\s*/)[0].trim();
    const p = crudo.split(/,?\s+a\.?k\.?a\.?\s+/i);
    items.push({ n: p[0].replace(/,$/, "").trim(), a: p.slice(1).join(", ").trim(), dt: dt });
  }
  return {
    source: "US State Dept - Foreign Terrorist Organizations (FTO)",
    url: "https://www.state.gov/foreign-terrorist-organizations/",
    captured: hoy(), items: items,
  };
}

// ---------------------------------------------------------------- Reino Unido
// gov.uk sirve el cuerpo dentro de un JSON incrustado y PARTIDO EN 17 TROZOS:
// si se toma solo el mas largo se pierden 14 organizaciones.
async function ukProscribed() {
  const url = "https://www.gov.uk/government/publications/proscribed-terror-groups-or-organisations--2/proscribed-terrorist-groups-or-organisations-accessible-version";
  const crudo = await bajar(url, { segundos: 90 });

  const BS = String.fromCharCode(92);
  const trozos = [];
  const marca = '"text":';
  let p = crudo.indexOf(marca);
  while (p >= 0) {
    const q = crudo.indexOf('"', p + marca.length);
    if (q < 0) break;
    let r = q + 1;
    while (r < crudo.length) {
      if (crudo[r] === BS) { r += 2; continue; }
      if (crudo[r] === '"') break;
      r++;
    }
    let t;
    try { t = JSON.parse(crudo.slice(q, r + 1)); } catch (_) { t = ""; }
    if (t) trozos.push(t);
    p = crudo.indexOf(marca, r);
  }
  const cuerpo = trozos.length ? trozos.join("\n") : crudo;

  const items = [];
  const vistos = new Set();
  const agregar = (crudoN, dt) => {
    const partes = String(crudoN).split(/\s*(?:is\s+)?also known as\s+/i);
    const n = partes[0].replace(/[\s:,.–—-]+$/, "").trim();
    const clave = n.toLowerCase();
    if (!n || vistos.has(clave)) return;
    vistos.add(clave);
    items.push({ n: n, a: partes.slice(1).join(", ").trim(), dt: dt });
  };

  // Un <h3> por organizacion, con el rotulo en tres formas: "Nombre: Proscribed
  // March 2001", "Nombre - Proscription extended November 2021" y
  // "Nombre -proscribed November 2014". Se corta en la palabra proscri y se
  // toma el primer "Mes Año" que venga despues.
  let ultimoH3 = -1;
  for (const m of cuerpo.matchAll(/<h3[^>]*>([^]*?)<\/h3>/g)) {
    ultimoH3 = m.index;
    const titulo = texto(m[1]);
    const corte = /proscri(?:bed|ption)/i.exec(titulo);
    if (!corte) continue;
    const fecha = /([A-Z][a-z]+\s+\d{4})/.exec(titulo.slice(corte.index));
    // La pagina trae tambien un FAQ con <h3> ("What is a proscribed
    // organisation?") que al cortar dejaria basura; una organizacion real
    // siempre trae su mes y año.
    if (!fecha) continue;
    // Se limpia la puntuacion del final ANTES de partir en "also known as":
    // varios rotulos son "Nombre also known as X: Proscribed March 2019" y si
    // se limpia despues, los dos puntos se quedan pegados al alias.
    agregar(titulo.slice(0, corte.index).replace(/[\s:,.–—-]+$/, ""), fecha[1]);
  }
  const bajoLey = items.length;

  // Las 14 de Irlanda del Norte van en un <ul> de puros nombres despues del
  // ultimo <h3>, sin encabezado propio.
  const cola = ultimoH3 >= 0 ? cuerpo.slice(ultimoH3) : "";
  let ni = 0;
  for (const m of cola.matchAll(/<ul>([^]*?)<\/ul>/g)) {
    const lis = [...m[1].matchAll(/<li>([^]*?)<\/li>/g)].map((x) => texto(x[1]));
    const nombres = lis.filter((t) => t && t.length <= 60 && !/\d/.test(t) && t.split(" ").length <= 8);
    if (nombres.length < 10 || nombres.length !== lis.length) continue;
    nombres.forEach((t) => { agregar(t, "Irlanda del Norte (legislacion previa)"); ni++; });
  }
  if (ni === 0) throw new Error("no se encontro la lista de Irlanda del Norte");
  if (bajoLey < 60) throw new Error("solo " + bajoLey + " bajo la Terrorism Act 2000");

  return {
    source: "UK Home Office - Proscribed terrorist organisations",
    url: url, captured: hoy(), items: items,
  };
}

module.exports = [
  { id: "CA_TERROR", file: "CA_TERROR.json", cada_dias: 1, minimo: 80, construir: caTerror },
  { id: "US_FTO", file: "US_FTO.json", cada_dias: 1, minimo: 80, construir: usFto },
  { id: "UK_PROSCRIBED", file: "UK_PROSCRIBED.json", cada_dias: 1, minimo: 80, construir: ukProscribed },
];
