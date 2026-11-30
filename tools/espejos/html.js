// Ayudantes compartidos por los generadores de tools/espejos/fuentes/.
//
// Por que a mano y no con una libreria: este repo no tiene package.json ni
// dependencias; el Action solo corre `node <archivo>`. Node tampoco trae
// DOMParser, asi que para leer HTML hay un recortador de bloques por clase
// (abajo) que basta para el markup de Drupal y Joomla de estas fuentes.
//
// Nada de esto disfraza al cliente. El User-Agent identifica al proyecto; la
// forma "Mozilla/5.0 (compatible; ...)" es la convencion de siempre para un bot
// (asi se anuncian Googlebot y compania) y es la que ya usa el paso de DFAT,
// porque state.gov y dfat.gov.au filtran por patron de UA, no por robot.
"use strict";

const UA = "Mozilla/5.0 (compatible; pep-manager-mirror/1.0; +https://github.com/jacobtanori-lab/pep-manager)";

async function bajar(url, opciones) {
  const o = opciones || {};
  const intentos = o.intentos || 3;
  let ultimo = null;
  for (let i = 1; i <= intentos; i++) {
    try {
      const ctrl = new AbortController();
      const reloj = setTimeout(() => ctrl.abort(), (o.segundos || 60) * 1000);
      let r;
      try {
        r = await fetch(url, { headers: { "user-agent": UA, "accept-language": "en" }, signal: ctrl.signal });
      } finally {
        clearTimeout(reloj);
      }
      if (!r.ok) throw new Error("HTTP " + r.status);
      const t = await r.text();
      if (!t || t.length < (o.minimo || 500)) throw new Error("respuesta de " + t.length + " caracteres, demasiado corta");
      return t;
    } catch (e) {
      ultimo = e;
      if (i < intentos) await new Promise((s) => setTimeout(s, 1500 * i));
    }
  }
  throw new Error("no se pudo bajar " + url + ": " + (ultimo && ultimo.message));
}

// Entidades HTML, incluidas las NUMERICAS: state.gov manda los apostrofos y las
// rayas como &#8217; / &#8212; y si no se decodifican entran tal cual al nombre,
// con lo que ningun registro vuelve a empatar con el de la corrida anterior.
const NOMBRADAS = {
  nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", amp: "&",
  rsquo: "\u2019", lsquo: "\u2018", ldquo: "\u201c", rdquo: "\u201d",
  ndash: "\u2013", mdash: "\u2014", hellip: "\u2026", deg: "\u00b0",
};
function ent(s) {
  return String(s == null ? "" : s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => {
      const v = NOMBRADAS[n.toLowerCase()];
      return v === undefined ? m : v;
    })
    .replace(/\s+/g, " ")
    .trim();
}

// Texto visible de un trozo de HTML. Se tiran primero <script> y <style>
// completos: varias fichas de ICE llevan un <style> dentro del cuerpo y, sin
// esto, el CSS termina pegado al final del resumen.
function texto(html) {
  return ent(
    String(html == null ? "" : html)
      .replace(/<(script|style)\b[^>]*>[^]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    // Quitar etiquetas deja un espacio donde no habia ninguno: el HTML
    // "Лефтеров<span>,</span> “Alipako”" se volvia "Лефтеров , “Alipako”".
    // Se pega la puntuacion de vuelta a la palabra anterior.
    .replace(/\s+([,;.:!?%)\]])/g, "$1")
    .replace(/([(\[])\s+/g, "$1");
}

// Recorta el contenido del elemento que empieza en `desde`, contando aperturas
// y cierres de ese mismo tipo de etiqueta hasta equilibrar. Hace falta porque
// el markup de Drupal anida divs y un regex simple se pasa de largo.
function cuerpoDelElemento(html, desde, tag) {
  const abre = new RegExp("<" + tag + "\\b", "gi");
  const cierra = new RegExp("</" + tag + "\\s*>", "gi");
  let i = desde, prof = 1;
  while (prof > 0 && i < html.length) {
    abre.lastIndex = i;
    cierra.lastIndex = i;
    const a = abre.exec(html);
    const c = cierra.exec(html);
    if (!c) return html.slice(desde);                        // sin cierre: lo que haya
    if (a && a.index < c.index) { prof++; i = a.index + a[0].length; }
    else { prof--; i = c.index + c[0].length; if (prof === 0) return html.slice(desde, c.index); }
  }
  return html.slice(desde);
}

// TODOS los elementos cuya etiqueta de apertura lleva `clase`. Una pagina puede
// traer varios con la misma clase (las fichas del Secret Service tienen cuatro
// `field--name-body`, y solo uno es el de los datos), asi que quien llama
// escoge. Antes esto devolvia uno solo y buscaba "el de mas cerca", que en 5 de
// las 32 fichas recortaba el div equivocado y las tiraba.
function bloquesPorClase(html, clase, etiqueta) {
  const tag = etiqueta || "div";
  const re = new RegExp("<" + tag + "\\b[^>]*class=\"[^\"]*" + clase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[^\"]*\"[^>]*>", "gi");
  const salida = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    salida.push(cuerpoDelElemento(html, m.index + m[0].length, tag));
    re.lastIndex = m.index + m[0].length;
  }
  return salida;
}

// El primero, para los campos que aparecen una sola vez.
function bloquePorClase(html, clase, etiqueta) {
  const t = bloquesPorClase(html, clase, etiqueta);
  return t.length ? t[0] : "";
}

// Lee campos rotulados dentro de un texto plano: dada la lista COMPLETA de
// rotulos que la pagina puede traer, el valor de cada uno es lo que va desde su
// rotulo hasta el siguiente que aparezca. Asi se leen las fichas del Secret
// Service, que escriben "<strong>ALIASES:</strong> valor" en linea corrida.
function camposRotulados(plano, rotulos) {
  const pos = {};
  rotulos.forEach((r) => {
    // El rotulo puede venir "ALIASES:", "ALIASES :" o pelon. Lo segundo pasa
    // cuando el HTML trae "<strong>ALIASES</strong>:" y los dos puntos quedan
    // FUERA de la etiqueta: al pasar a texto plano aparece un espacio de por
    // medio. Cinco de las 32 fichas del Secret Service estan asi.
    let i = plano.indexOf(r + ":");
    if (i < 0) i = plano.indexOf(r + " :");
    if (i < 0) i = plano.indexOf(r);
    pos[r] = i;
  });
  const valor = (r) => {
    const i = pos[r];
    if (i < 0) return "";
    let desde = i + r.length;
    while (desde < plano.length && plano[desde] === " ") desde++;
    if (plano[desde] === ":") desde++;
    let hasta = plano.length;
    rotulos.forEach((o) => { if (pos[o] > i && pos[o] < hasta) hasta = pos[o]; });
    return ent(plano.slice(desde, hasta));
  };
  const primero = (...rs) => { for (const r of rs) { const v = valor(r); if (v) return v; } return ""; };
  return { valor, primero };
}

const hoy = () => new Date().toISOString().slice(0, 10);
const unir = (partes, sep) => partes.filter(Boolean).join(sep === undefined ? "; " : sep);
const dormir = (ms) => new Promise((s) => setTimeout(s, ms));

module.exports = { UA, bajar, ent, texto, bloquePorClase, bloquesPorClase, camposRotulados, hoy, unir, dormir };
