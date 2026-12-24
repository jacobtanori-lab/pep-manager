/*
 * Motor de PAQUETES de fuentes de PEP Manager.
 *
 * Un "paquete" es UNA lista de CAT_Listas (una tarjeta, una tabla de Excel,
 * un espejo data/PAQ_<X>.json.gz) que junta MUCHAS fuentes chicas de la misma
 * categoria: PEPs internacionales, sanciones de otras jurisdicciones,
 * inhabilitados. Existe porque el modelo "una fuente = un adaptador + una
 * tabla + una descarga por busqueda" no escala a las decenas de fuentes del
 * catalogo de OpenSanctions que valen la pena.
 *
 * Agregar una fuente NO requiere codigo: es una entrada en paquetes.json que
 * describe donde esta el dato ORIGINAL (nunca la descarga de OpenSanctions) y
 * como se lee cada campo. Este archivo interpreta esa descripcion.
 *
 * Corre en DOS lugares con el mismo codigo:
 *   - en el GitHub Action (Node 20, via tools/paquetes/armar.js), que es
 *     quien baja las fuentes y arma los paquetes;
 *   - en el navegador, para probar una fuente nueva antes de publicarla.
 * Por eso no toca disco ni red directamente: la descarga entra por un
 * fetchFn que pone quien llama.
 *
 * ---- Mini-lenguaje de las entradas de paquetes.json ----
 * Rutas:      "a.b.c"; los arreglos se aplanan solos ("lists.reference" lee
 *             la referencia de cada elemento de lists); "*" recorre los
 *             valores de un objeto ("offenses.*"); "lista[-1]" toma solo el
 *             ultimo elemento y "lista[0]" el primero; "lista[campo=valor]"
 *             solo los elementos con ese valor. Si un campo se llama
 *             literalmente "a.b", esa ruta lo lee directo.
 * Plantillas: texto con marcas {ruta} o {ruta|mapa}; "Partido: {Partido}".
 *             Si TODAS las marcas de una plantilla salen vacias, la plantilla
 *             entera vale "" (asi "Partido: " no aparece cuando no hay partido).
 *             |mapa traduce el valor con cfg.mapas[mapa] (codigos de cargo,
 *             tipos de sujeto...). {ruta|antes:/} deja solo lo que va antes
 *             del primer "/" (o del separador que se escriba tras "antes:").
 *             {ruta|re:expresion} deja lo que captura el primer grupo de la
 *             expresion regular (sin llaves); sirve para fichas en texto libre.
 *             En "registros", "*" junta los arreglos de un objeto agrupado.
 * Filtros:    "filtro": [{ "campo": "{ruta}", <condicion> }, ...], todas deben
 *             cumplirse. Condiciones: igual, distinto, en (lista), contiene
 *             (sin distinguir mayusculas), no_vacio, coincide y no_coincide
 *             (expresion regular, sin distinguir mayusculas).
 * Listas:     "nombre" y "motivo" aceptan una lista de plantillas; vale la
 *             primera que no salga vacia.
 * Fechas:     dd/mm/aaaa, dd.mm.aaaa, dd-mm-aaaa, aaaa-mm-dd, aaaa/m/d, aaaammdd, /Date(ms)/ de
 *             .NET y en ingles ("June 21, 2022", "21 June 2022"); con
 *             "fechas_mes_primero", mm/dd/aaaa y mm/dd/aa; con "fechas_excel"
 *             tambien el numero de serie de Excel (dias desde 1899-12-30).
 * Formatos:   json, csv, xml, xlsx ("hoja", "saltar_filas", "encabezado";
 *             columnas tambien como "#A", "#B"...) y html (ver htmlAObjetos:
 *             tablas o bloques que reconoce una expresion regular).
 * ZIP:        "zip": nombre del archivo de adentro que se lee (con su formato).
 * Pivote:     "pivote": { ruta, llave, valor } vuelve una lista de campos con
 *             nombre en un atributo (<field name="Name">X</field>) en llaves
 *             del registro. Los alias se separan con ";" o "|", y ademas con
 *             la expresion "alias_partir" si la fuente la declara.
 * ODS:        "zip": "content.xml" + formato xml; "celdas_repetidas":
 *             "table-cell" expande las celdas vacias comprimidas para que
 *             las posiciones ("table-cell[3]") no se corran.
 * Repetidos:  "unico": plantilla; se queda la primera fila de cada valor.
 * Enlace que cambia: "url_desde": { "pagina": ..., "patron": regex } busca
 *             la URL del archivo en esa pagina antes de bajarlo. Con
 *             "todas": true baja TODOS los enlaces que cumplen el patron y
 *             junta sus registros (un informe por año); "con_pagina": true
 *             lee ademas la pagina misma.
 * Paginacion: "paginacion": { "modo": "pagina"|"salto", "param", "tam",
 *             "max" }; en modo pagina, "plantilla" con {n} arma la URL
 *             cuando el numero va en la ruta (WordPress: /page/{n}/).
 * Red:        "ua" y "idioma" (cabecera Accept-Language) los aplica armar.js
 *             en el Action; el navegador no los manda.
 * Limpieza:   "quitar_del_nombre" es una expresion regular que se aplica a
 *             todas las coincidencias (titulos al inicio y al final);
 *             "invertir_coma": true vuelve "Apellidos, Nombre" en
 *             "Nombre Apellidos".
 * Espejo manual: "archivo" (ruta en el repo) se lee en vez de bajar "url";
 *             "capturado" y "max_dias" los vigila armar.js.
 */
(function (raiz, fabrica) {
  if (typeof module === "object" && module.exports) module.exports = fabrica();
  else raiz.MotorPaquetes = fabrica();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ---------------------------------------------------------------- texto

  const NOMBRADAS = {
    amp: "&", quot: "\"", apos: "'", lt: "<", gt: ">", nbsp: " ",
    ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘",
    rdquo: "”", ldquo: "“", hellip: "…",
  };
  function porCodigo(texto, base, original) {
    const n = parseInt(texto, base);
    if (isNaN(n) || n < 1 || n > 0x10ffff) return original;
    try { return String.fromCodePoint(n); } catch (_) { return original; }
  }
  // Entidades HTML: las APIs de WordPress y varios portales las dejan sin
  // decodificar. Numericas primero, para que "&amp;#39;" no termine en comilla.
  function desHTML(s) {
    return s
      .replace(/&#x([0-9a-f]+);/gi, (m, h) => porCodigo(h, 16, m))
      .replace(/&#(\d+);/g, (m, d) => porCodigo(d, 10, m))
      .replace(/&([a-z]+);/gi, (m, n) => {
        const v = NOMBRADAS[n.toLowerCase()];
        return v === undefined ? m : v;
      });
  }
  // Valores que las fuentes usan para decir "no hay": se tratan como vacio.
  const VACIOS = /^(?:[-–—._\s]*|n\/?a|null|none|undefined|sin dato)$/i;
  function limpiar(v) {
    if (v === null || v === undefined) return "";
    // Los espacios de ancho cero (Australia los siembra en nombres y fechas)
    // no se ven pero rompen la busqueda exacta: se quitan.
    const s = desHTML(String(v)).replace(/[\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim();
    return VACIOS.test(s) ? "" : s;
  }
  function unicos(arr) {
    const vistos = new Set();
    return arr.filter((v) => {
      const k = v.toLowerCase();
      if (!v || vistos.has(k)) return false;
      vistos.add(k);
      return true;
    });
  }

  // ---------------------------------------------------------------- rutas

  // Hojas (texto) bajo una ruta. Los arreglos se aplanan en cada paso.
  function valores(obj, ruta) {
    // Algunas APIs nombran sus campos CON punto ("role.role" en Sudafrica): si
    // el objeto trae la ruta completa como un solo campo, se lee ese campo.
    if (obj && typeof obj === "object" && !Array.isArray(obj) &&
        String(ruta).indexOf(".") !== -1 && Object.prototype.hasOwnProperty.call(obj, ruta)) {
      const v = obj[ruta];
      return [].concat(v === null || v === undefined ? [] : v)
        .filter((x) => typeof x !== "object").map(limpiar).filter(Boolean);
    }
    let actuales = [obj];
    for (const parteCruda of String(ruta).split(".")) {
      // "NAME[-1]" toma solo el ultimo elemento (NAME[0], el primero): el
      // Bundestag guarda el historial de nombres y el vigente es el ultimo.
      const mi = /^(.*)\[(-?\d+)\]$/.exec(parteCruda);
      // "mandate[aktiv=true]": solo los elementos cuyo campo vale eso (el
      // Parlamento de Austria trae TODOS los mandatos de cada persona, y el
      // cargo vigente es el que tiene aktiv=true).
      const mc = mi ? null : /^(.*)\[([^\]=]+)=([^\]]*)\]$/.exec(parteCruda);
      const parte = mi ? mi[1] : mc ? mc[1] : (parteCruda.endsWith("[]") ? parteCruda.slice(0, -2) : parteCruda);
      const sig = [];
      for (const a of actuales) {
        if (a === null || a === undefined || typeof a !== "object") continue;
        let vs = (parte === "*") ? Object.values(a) : [a[parte]];
        if (mi) {
          const arr = [].concat(vs[0] === undefined || vs[0] === null ? [] : vs[0]);
          const i = Number(mi[2]) < 0 ? arr.length + Number(mi[2]) : Number(mi[2]);
          vs = (i >= 0 && i < arr.length) ? [arr[i]] : [];
        } else if (mc) {
          vs = [].concat(vs[0] === undefined || vs[0] === null ? [] : vs[0])
            .filter((x) => x && typeof x === "object" && String(x[mc[2].trim()]) === mc[3].trim());
        }
        for (const v of vs) {
          if (Array.isArray(v)) v.forEach((x) => sig.push(x));
          else if (v !== undefined && v !== null) sig.push(v);
        }
      }
      actuales = sig;
    }
    return actuales
      .filter((v) => typeof v !== "object")
      .map(limpiar)
      .filter(Boolean);
  }

  // El objeto (o arreglo) que hay en una ruta, sin aplanar. Para localizar el
  // arreglo de registros dentro de la respuesta.
  function nodo(obj, ruta) {
    if (!ruta) return obj;
    let a = obj;
    for (const p of String(ruta).split(".")) {
      if (a === null || a === undefined) return undefined;
      // "section[1]": un elemento de un arreglo (Malasia publica personas y
      // grupos como dos <section> hermanas del mismo XML).
      // "*": junta los valores de un objeto (Armenia agrupa a sus diputados en
      // un objeto por letra inicial: { "A": [...], "B": [...] }).
      if (p === "*") {
        a = (typeof a === "object") ? Object.values(a).reduce((t, v) => t.concat(v), []) : undefined;
        continue;
      }
      const mi = /^(.*)\[(-?\d+)\]$/.exec(p);
      if (!mi) { a = a[p]; continue; }
      const arr = [].concat(a[mi[1]] === undefined || a[mi[1]] === null ? [] : a[mi[1]]);
      const i = Number(mi[2]) < 0 ? arr.length + Number(mi[2]) : Number(mi[2]);
      a = arr[i];
    }
    return a;
  }

  const RE_MARCA = /\{([^{}|]+)(?:\|([^{}]+))?\}/g;
  function plantilla(obj, tpl, mapas, sep) {
    if (tpl === undefined || tpl === null || tpl === "") return "";
    let marcas = 0, llenas = 0;
    const salida = String(tpl).replace(RE_MARCA, (_, ruta, nombreMapa) => {
      marcas++;
      let vs = valores(obj, ruta.trim());
      // "{campo|antes:/}": solo lo que va antes del primer "/" (Republica
      // Checa escribe "GUNĎAJEV/GUNDYAYEV/ГУНДЯЕВ": la primera variante es el
      // nombre y el campo completo puede ir como alias).
      const antes = nombreMapa && /^\s*antes:(.+)$/.exec(nombreMapa);
      // "{campo|re:Partido:\s*([^<]+)}": lo que captura la expresion (el primer
      // grupo, o todo si no hay grupo). Para fichas que solo traen texto libre o
      // HTML, como las de Angola. La expresion no puede llevar llaves.
      const re = !antes && nombreMapa && /^\s*re:([\s\S]+)$/.exec(nombreMapa);
      if (antes) {
        vs = vs.map((v) => limpiar(v.split(antes[1])[0])).filter(Boolean);
      } else if (re) {
        const rx = new RegExp(re[1], "i");
        vs = vs.map((v) => { const m = rx.exec(v); return m ? limpiar(m[1] !== undefined ? m[1] : m[0]) : ""; }).filter(Boolean);
      } else if (nombreMapa) {
        const m = (mapas || {})[nombreMapa.trim()];
        if (!m) throw new Error("La plantilla usa el mapa '" + nombreMapa + "', que no existe en 'mapas'.");
        vs = vs.map((v) => (Object.prototype.hasOwnProperty.call(m, v) ? String(m[v]) : v)).filter(Boolean);
      }
      vs = unicos(vs);
      if (vs.length) llenas++;
      return vs.join(sep || ", ");
    });
    if (marcas > 0 && llenas === 0) return "";
    return sep ? salida.trim() : limpiar(salida);
  }

  // ---------------------------------------------------------------- fechas

  // A ISO yyyy-mm-dd si se puede; "" si no. Acepta yyyy-mm-dd con o sin hora
  // y dd/mm/yyyy. Lo que no reconoce NO lo inventa.
  // mesPrimero: la fuente escribe mm/dd/aaaa (EE. UU.: la OCC); se declara con
  // "fechas_mes_primero" porque 04/05/2020 no se puede adivinar.
  const MESES_EN = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  // "June", "Jun", "Sept" -> "06"; "" si no es un mes en ingles.
  function mesIngles(s) {
    const k = String(s).toLowerCase();
    const i = MESES_EN.indexOf(k.slice(0, 3));
    if (i < 0) return "";
    const largos = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
    if (k.length > 3 && !largos[i].startsWith(k) && k !== "sept") return "";
    return String(i + 1).padStart(2, "0");
  }
  function fechaISO(s, mesPrimero) {
    const t = limpiar(s);
    let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
    if (m) return m[1] + "-" + m[2] + "-" + m[3];
    m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/.exec(t);
    if (m) return mesPrimero
      ? m[3] + "-" + m[1].padStart(2, "0") + "-" + m[2].padStart(2, "0")
      : m[3] + "-" + m[2].padStart(2, "0") + "-" + m[1].padStart(2, "0");
    m = /^(\d{4})[\/.](\d{1,2})[\/.](\d{1,2})$/.exec(t);
    if (m) return m[1] + "-" + m[2].padStart(2, "0") + "-" + m[3].padStart(2, "0");
    // aaaammdd pegado (Ucrania: "19790320"); solo si es una fecha plausible.
    m = /^((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(t);
    if (m) return m[1] + "-" + m[2] + "-" + m[3];
    // mm/dd/aa (BIS escribe "10/21/26"): solo con mesPrimero; el siglo es el
    // que deja la fecha en el pasado o en el año que entra.
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(t);
    if (m && mesPrimero) {
      const yy = Number(m[3]), hoyYY = new Date().getUTCFullYear() % 100;
      return (yy <= hoyYY + 1 ? "20" : "19") + m[3] + "-" + m[1].padStart(2, "0") + "-" + m[2].padStart(2, "0");
    }
    // En ingles: "June 21, 2022", "Sept. 3, 2021", "21 June 2022".
    m = /^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(t);
    if (m && mesIngles(m[1])) return m[3] + "-" + mesIngles(m[1]) + "-" + m[2].padStart(2, "0");
    m = /^(\d{1,2})\s+([A-Za-z]+)\.?,?\s+(\d{4})$/.exec(t);
    if (m && mesIngles(m[2])) return m[3] + "-" + mesIngles(m[2]) + "-" + m[1].padStart(2, "0");
    // Formato .NET/OData: "/Date(-56678400000)/" (milisegundos desde 1970, UTC).
    m = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(t);
    if (m) return new Date(Number(m[1])).toISOString().slice(0, 10);
    return "";
  }

  // Excel guarda las fechas como numero de dias desde el 30-dic-1899. Solo se
  // convierten si la fuente declara "fechas_excel": un "1979" suelto (Suecia
  // publica solo el año) NO debe volverse 1905.
  function fechaExcel(s) {
    const t = limpiar(s);
    if (!/^\d{4,5}(\.\d+)?$/.test(t)) return fechaISO(t);
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(t)) * 86400000);
    return d.toISOString().slice(0, 10);
  }

  // ---------------------------------------------------------------- CSV

  // RFC 4180: comillas, comillas dobladas y saltos de linea dentro de campo.
  function parseCSV(texto, sep) {
    const filas = [];
    let fila = [], campo = "", enComillas = false;
    for (let i = 0; i < texto.length; i++) {
      const c = texto[i];
      if (enComillas) {
        if (c === "\"") {
          if (texto[i + 1] === "\"") { campo += "\""; i++; } else enComillas = false;
        } else campo += c;
      } else if (c === "\"") enComillas = true;
      else if (c === sep) { fila.push(campo); campo = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && texto[i + 1] === "\n") i++;
        fila.push(campo); filas.push(fila); fila = []; campo = "";
      } else campo += c;
    }
    if (campo !== "" || fila.length) { fila.push(campo); filas.push(fila); }
    return filas.filter((f) => f.some((x) => x.trim() !== ""));
  }

  function csvAObjetos(texto, cfg) {
    let t = texto;
    // Lineas de preambulo antes del encabezado (el Senado frances antepone la
    // consulta SQL con que se genero el archivo, cada linea empieza con %).
    if (cfg.saltar_prefijo) {
      while (t.startsWith(cfg.saltar_prefijo)) {
        const n = t.indexOf("\n");
        t = (n < 0) ? "" : t.slice(n + 1);
      }
    }
    const filas = parseCSV(t, cfg.separador || ",");
    // "saltar_filas": registros de titulo antes del encabezado (la BIS antepone
    // un titulo de varias lineas entre comillas, que cuenta como UNA fila).
    if (cfg.saltar_filas) filas.splice(0, cfg.saltar_filas);
    if (filas.length < 1) throw new Error("El CSV vino vacio.");
    const enc = filas[0].map((h) => h.trim());
    return filas.slice(1).map((f) => {
      const o = {};
      enc.forEach((h, i) => { o[h] = f[i] === undefined ? "" : f[i]; });
      return o;
    });
  }

  // ---------------------------------------------------------------- XML

  // Convierte un XML de DATOS en objetos de JS, para leerlo con las mismas
  // rutas y plantillas que un JSON:
  //   elemento con solo texto          -> "texto"
  //   elemento con hijos o atributos   -> { hijo: ..., "@atributo": ..., "#text": ... }
  //   hijos con el mismo nombre        -> arreglo
  // La raiz queda como primer nivel ({ MemberData: {...} }), los prefijos de
  // espacio de nombres se quitan (<ns:Nombre> -> Nombre), los atributos xmlns
  // se ignoran y xsi:nil="true" vale "". Las entidades se decodifican despues,
  // en limpiar(), como en todo lo demas.
  // No es un parser general: no procesa DTD internos. Basta para listas que se
  // publican como datos (Congreso de EE. UU., Comunes de Canada, Camara de Chile).
  // Se escribe a mano porque Node no trae DOMParser y este archivo corre igual
  // en el Action y en el navegador.
  function xmlAObjeto(texto) {
    const t = String(texto)
      .replace(/<\?[\s\S]*?\?>/g, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>/gi, "");
    const RE = /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.\-:]*)((?:\s+[^\s=\/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
    const RE_ATR = /([^\s=\/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    const local = (n) => { const i = n.indexOf(":"); return i < 0 ? n : n.slice(i + 1); };
    const tiene = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

    const nuevo = (nombre, atrTexto) => {
      const n = { nombre: nombre, hijos: {}, atrs: {}, texto: "", nil: false };
      let a;
      RE_ATR.lastIndex = 0;
      while ((a = RE_ATR.exec(atrTexto || "")) !== null) {
        const k = a[1];
        const v = a[2] !== undefined ? a[2] : a[3];
        if (k === "xmlns" || k.indexOf("xmlns:") === 0) continue;
        if (local(k) === "nil") { if (v === "true") n.nil = true; continue; }
        n.atrs["@" + local(k)] = v;
      }
      return n;
    };
    const valor = (n) => {
      if (n.nil) return "";
      const hayHijos = Object.keys(n.hijos).length > 0;
      const hayAtrs = Object.keys(n.atrs).length > 0;
      if (!hayHijos && !hayAtrs) return n.texto.trim();
      const o = {};
      Object.keys(n.atrs).forEach((k) => { o[k] = n.atrs[k]; });
      Object.keys(n.hijos).forEach((k) => { o[k] = n.hijos[k]; });
      if (n.texto.trim()) o["#text"] = n.texto.trim();
      return o;
    };
    const agregar = (padre, nombre, v) => {
      if (!tiene(padre.hijos, nombre)) padre.hijos[nombre] = v;
      else if (Array.isArray(padre.hijos[nombre])) padre.hijos[nombre].push(v);
      else padre.hijos[nombre] = [padre.hijos[nombre], v];
    };

    const raiz = nuevo("#raiz", "");
    const pila = [raiz];
    let m;
    while ((m = RE.exec(t)) !== null) {
      const actual = pila[pila.length - 1];
      if (m[1] !== undefined) { actual.texto += m[1]; continue; }   // CDATA
      if (m[6] !== undefined) { actual.texto += m[6]; continue; }   // texto
      const nombre = local(m[3]);
      if (m[2] === "/") {
        // Cierre: se tolera un XML con etiquetas mal anidadas cerrando hasta
        // encontrar la que corresponde.
        for (let i = pila.length - 1; i > 0; i--) {
          if (pila[i].nombre === nombre) {
            while (pila.length > i) {
              const n = pila.pop();
              agregar(pila[pila.length - 1], n.nombre, valor(n));
            }
            break;
          }
        }
        continue;
      }
      const n = nuevo(nombre, m[4]);
      if (m[5] === "/") agregar(actual, nombre, valor(n));
      else pila.push(n);
    }
    while (pila.length > 1) { const n = pila.pop(); agregar(pila[pila.length - 1], n.nombre, valor(n)); }
    if (!Object.keys(raiz.hijos).length) throw new Error("El XML vino vacio o no se pudo leer.");
    return raiz.hijos;
  }

  // ---------------------------------------------------------------- XLSX

  // Un .xlsx es un ZIP con XML adentro. Se lee sin bibliotecas para que este
  // archivo siga corriendo igual en el Action y en el navegador: el ZIP se
  // recorre a mano y lo comprimido se infla con DecompressionStream, que
  // traen los navegadores y Node 18+.
  //   hoja          nombre de la hoja (por defecto, la primera)
  //   saltar_filas  filas antes del encabezado (titulos, fecha de corte...)
  //   encabezado    false si no hay fila de encabezado util
  // Cada fila queda como objeto con el texto de su encabezado como llave Y
  // con la letra de columna precedida de # ("#A", "#B"...), para hojas cuyo
  // encabezado viene combinado o desalineado (Dinamarca).
  const u16 = (b, i) => b[i] | (b[i + 1] << 8);
  const u32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + b[i + 3] * 16777216;

  async function inflarRaw(datos) {
    if (typeof DecompressionStream === "function") {
      const flujo = new Blob([datos]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return new Uint8Array(await new Response(flujo).arrayBuffer());
    }
    // eslint-disable-next-line no-undef
    return new Uint8Array(require("zlib").inflateRawSync(datos));
  }

  function abrirZip(bytes) {
    let fin = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (u32(bytes, i) === 0x06054b50) { fin = i; break; }
    }
    if (fin < 0) throw new Error("El archivo no es un XLSX (ZIP) valido.");
    const n = u16(bytes, fin + 10);
    let p = u32(bytes, fin + 16);
    const entradas = {};
    for (let k = 0; k < n; k++) {
      if (u32(bytes, p) !== 0x02014b50) throw new Error("El directorio del XLSX esta danado.");
      const ln = u16(bytes, p + 28), le = u16(bytes, p + 30), lc = u16(bytes, p + 32);
      entradas[new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + ln))] =
        { metodo: u16(bytes, p + 10), comp: u32(bytes, p + 20), local: u32(bytes, p + 42) };
      p += 46 + ln + le + lc;
    }
    return async (nombre) => {
      const e = entradas[nombre];
      if (!e) return null;
      const ini = e.local + 30 + u16(bytes, e.local + 26) + u16(bytes, e.local + 28);
      const datos = bytes.subarray(ini, ini + e.comp);
      if (e.metodo !== 0 && e.metodo !== 8) throw new Error("Compresion " + e.metodo + " no soportada en el XLSX.");
      return new TextDecoder("utf-8").decode(e.metodo === 0 ? datos : await inflarRaw(datos));
    };
  }

  // Texto de un <si> o un <is>: junta todos sus <t> (el texto con formato
  // viene partido en varios). Las entidades las decodifica limpiar().
  const textoDeT = (xml) => {
    let s = "", m;
    const re = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    while ((m = re.exec(xml)) !== null) s += m[1];
    return s;
  };
  const colDe = (ref) => (/^([A-Z]+)/.exec(ref || "") || [])[1] || "";

  async function xlsxAObjetos(bytes, cfg) {
    const leerParte = abrirZip(bytes);
    const libro = await leerParte("xl/workbook.xml");
    if (!libro) throw new Error("El XLSX no trae xl/workbook.xml.");
    const rels = (await leerParte("xl/_rels/workbook.xml.rels")) || "";
    const hojas = [];
    libro.replace(/<sheet\b([^>]*)\/?>/g, (_, a) => {
      const nom = (/\bname="([^"]*)"/.exec(a) || [])[1] || "";
      const rid = (/\br:id="([^"]*)"/.exec(a) || /\bid="([^"]*)"/.exec(a) || [])[1] || "";
      hojas.push({ nom, rid });
      return "";
    });
    const elegida = cfg.hoja ? hojas.find((h) => limpiar(h.nom) === String(cfg.hoja)) : hojas[0];
    if (!elegida) throw new Error("El XLSX no tiene la hoja '" + cfg.hoja + "' (tiene: " + hojas.map((h) => h.nom).join(", ") + ").");
    const rel = new RegExp("<Relationship\\b[^>]*\\bId=\"" + elegida.rid + "\"[^>]*>").exec(rels);
    let destino = rel ? (/\bTarget="([^"]*)"/.exec(rel[0]) || [])[1] : "worksheets/sheet1.xml";
    destino = destino.startsWith("/") ? destino.slice(1) : "xl/" + destino;
    const hojaXml = await leerParte(destino);
    if (!hojaXml) throw new Error("No encontre la hoja " + destino + " dentro del XLSX.");

    const compartidas = [];
    const ss = await leerParte("xl/sharedStrings.xml");
    if (ss) ss.replace(/<si\b[^>]*>([\s\S]*?)<\/si>/g, (_, x) => { compartidas.push(textoDeT(x)); return ""; });

    const filas = [];
    // Excel NO guarda las filas vacias: el numero de fila sale del atributo r,
    // no de la posicion, o "saltar_filas" se comeria el encabezado (Uruguay
    // tiene vacias la 2 y la 4).
    // Ojo con <row r="2"/> vacia y autocerrada: sin la alternativa "\/>" se
    // tragaria el contenido de la fila siguiente.
    const reFila = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
    const reCelda = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    const numFila = {};
    let mf, previa = 0;
    while ((mf = reFila.exec(hojaXml)) !== null) {
      const fila = {};
      const num = Number((/\br="(\d+)"/.exec(mf[1]) || [])[1]) || previa + 1;
      previa = num;
      mf = [mf[0], mf[2] || ""];
      let mc;
      reCelda.lastIndex = 0;
      while ((mc = reCelda.exec(mf[1])) !== null) {
        const atr = mc[1], dentro = mc[2] || "";
        const col = colDe((/\br="([^"]*)"/.exec(atr) || [])[1]);
        if (!col) continue;
        const tipo = (/\bt="([^"]*)"/.exec(atr) || [])[1] || "";
        const v = (/<v>([\s\S]*?)<\/v>/.exec(dentro) || [])[1];
        let val;
        if (tipo === "s") val = compartidas[Number(v)] || "";
        else if (tipo === "inlineStr") val = textoDeT(dentro);
        else val = v === undefined ? "" : v;
        fila[col] = val;
      }
      numFila[filas.length] = num;
      filas.push(fila);
    }
    const datos = filas.filter((_, i) => numFila[i] > (cfg.saltar_filas || 0));
    if (!datos.length) throw new Error("La hoja del XLSX vino vacia.");
    const conLetras = (f) => { const o = {}; Object.keys(f).forEach((c) => { o["#" + c] = f[c]; }); return o; };
    if (cfg.encabezado === false) return datos.filter((f) => Object.keys(f).length).map(conLetras);
    const enc = datos[0];
    return datos.slice(1).filter((f) => Object.keys(f).length).map((f) => {
      const o = conLetras(f);
      Object.keys(enc).forEach((c) => { const h = limpiar(enc[c]); if (h) o[h] = f[c] === undefined ? "" : f[c]; });
      return o;
    });
  }

  // ---------------------------------------------------------------- HTML

  // Paginas que publican la lista como HTML y nada mas (Departamento de
  // Estado, BIS, FINRA, el Distrito de Columbia...). "html": {
  //   desde, hasta  texto que marca donde empieza y donde termina la lista;
  //                 si no aparece, es error: la pagina cambio y conviene
  //                 conservar los registros previos antes que leer basura.
  //   tablas        true (todas) o [indices]: cada <tr> con <td> es un
  //                 registro, con el texto de su encabezado (<th>) como llave,
  //                 "#A", "#B"... por posicion y "_tabla" con el numero de
  //                 tabla (el DC separa personas y empresas en tablas).
  //                 "encabezado": "primera" usa la primera fila aunque no
  //                 sea <th>.
  //   bloque        expresion regular: cada coincidencia es un registro con
  //                 "html" (la coincidencia entera, etiquetas incluidas, para
  //                 sacar campos con {html|re:...}) y "texto" (sin etiquetas).
  //   seccion       expresion regular sobre la coincidencia: las que la
  //                 cumplen son TITULOS, no registros, y su texto queda en el
  //                 campo "seccion" de los registros que les siguen.
  // }
  // Se toleran las etiquetas sin cerrar (<td> sin </td>), comunes en estas
  // paginas: las filas y celdas se cortan por donde abre la siguiente.
  function textoHTML(s) {
    return limpiar(String(s).replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " "));
  }
  function letraColumna(i) {
    let s = "";
    for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return s;
  }
  function htmlAObjetos(txt, cfg) {
    const h = cfg.html || {};
    let t = String(txt).replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
    if (h.desde) {
      const i = t.indexOf(h.desde);
      if (i < 0) throw new Error("No encontre '" + h.desde + "' en la pagina: cambio su formato?");
      t = t.slice(i + h.desde.length);
    }
    if (h.hasta) {
      const j = t.indexOf(h.hasta);
      if (j < 0) throw new Error("No encontre '" + h.hasta + "' en la pagina: cambio su formato?");
      t = t.slice(0, j);
    }
    const regs = [];
    if (h.tablas) {
      (t.match(/<table\b[\s\S]*?<\/table>/gi) || []).forEach((tb, nt) => {
        if (Array.isArray(h.tablas) && !h.tablas.includes(nt)) return;
        let enc = null;
        tb.split(/<tr\b[^>]*>/i).slice(1).forEach((tr, nf) => {
          tr = tr.replace(/<\/tr>[\s\S]*$/i, "");
          const celdas = tr.split(/<t[dh]\b[^>]*>/i).slice(1).map((c) => textoHTML(c.replace(/<\/t[dh]>[\s\S]*$/i, "")));
          if (!celdas.length) return;
          const esEnc = /<th\b/i.test(tr) && !/<td\b/i.test(tr);
          if (enc === null && (esEnc || (nf === 0 && h.encabezado === "primera"))) { enc = celdas; return; }
          if (esEnc) return;
          const o = { _tabla: String(nt) };
          celdas.forEach((c, i) => {
            o["#" + letraColumna(i)] = c;
            if (enc && enc[i] && !Object.prototype.hasOwnProperty.call(o, enc[i])) o[enc[i]] = c;
          });
          regs.push(o);
        });
      });
    } else if (h.bloque) {
      const rx = new RegExp(h.bloque, "gi");
      const rs = h.seccion ? new RegExp(h.seccion, "i") : null;
      let seccion = "", m;
      while ((m = rx.exec(t)) !== null) {
        if (m[0] === "") { rx.lastIndex++; continue; }
        if (rs && rs.test(m[0])) { seccion = textoHTML(m[0]); continue; }
        regs.push({ html: m[0], texto: textoHTML(m[0]), seccion: seccion });
      }
    } else {
      throw new Error("Una fuente html necesita 'html.tablas' o 'html.bloque'.");
    }
    return regs;
  }

  // ---------------------------------------------------------------- descarga

  function extraerRegistros(datos, cfg) {
    const v = nodo(datos, cfg.registros || "");
    const prep = (regs) => expandirRepetidas(pivotear(regs, cfg.pivote), cfg.celdas_repetidas);
    if (Array.isArray(v)) return prep(v);
    if (v && typeof v === "object" && cfg.registros) return prep([v]);
    throw new Error("No encontre el arreglo de registros en '" + (cfg.registros || "(raiz)") +
      "'. Cambio el formato de la fuente?");
  }

  // Campos con nombre en un atributo: <field name="Name">X</field> (Malasia).
  // "pivote": { "ruta": "field", "llave": "@name", "valor": "#text" } los
  // vuelve llaves normales del registro; el nombre se limpia (los "&#10;" de
  // adentro quedan como espacio: "(3) Name").
  // Hojas ODS: las celdas vacias seguidas vienen como UNA con
  // number-columns-repeated="2", y eso corre las posiciones. "celdas_repetidas":
  // "table-cell" las expande (hasta 64; la ultima de cada fila repite 16,000
  // veces solo para llenar la hoja).
  function expandirRepetidas(regs, ruta) {
    if (!ruta) return regs;
    return regs.map((r) => {
      if (!r || typeof r !== "object" || r[ruta] === undefined) return r;
      const celdas = [];
      [].concat(r[ruta]).forEach((c) => {
        const n = Math.min(64, Number((c && c["@number-columns-repeated"]) || 1) || 1);
        for (let i = 0; i < n; i++) celdas.push(c);
      });
      return Object.assign({}, r, { [ruta]: celdas });
    });
  }

  function pivotear(regs, pv) {
    if (!pv) return regs;
    return regs.map((r) => {
      if (!r || typeof r !== "object") return r;
      const o = Object.assign({}, r);
      [].concat(nodo(r, pv.ruta) || []).forEach((c) => {
        if (!c || typeof c !== "object") return;
        const k = limpiar(c[pv.llave]);
        if (k && !Object.prototype.hasOwnProperty.call(o, k)) o[k] = c[pv.valor] === undefined ? "" : c[pv.valor];
      });
      return o;
    });
  }

  function conParam(url, param, valor) {
    const u = new URL(url);
    u.searchParams.set(param, String(valor));
    return u.toString();
  }

  // Baja una fuente completa (siguiendo la paginacion si la declara) y
  // devuelve los registros CRUDOS, aun sin mapear.
  // fetchFn(url) debe resolver a un Response de fetch.
  async function descargarFuente(cfg, fetchFn) {
    const bajar = async (url) => {
      const r = await fetchFn(url);
      if (!r.ok) {
        const e = new Error("HTTP " + r.status + " en " + url);
        e.status = r.status;
        throw e;
      }
      return new Uint8Array(await r.arrayBuffer());
    };
    const leer = async (url, codificacion) => {
      urlLeida = url;
      let txt = new TextDecoder(codificacion || cfg.codificacion || "utf-8").decode(await bajar(url));
      if (txt.charCodeAt(0) === 0xFEFF) txt = txt.slice(1);
      return txt;
    };
    const formato = (cfg.formato || "json").toLowerCase();
    const esCSV = formato === "csv";
    // Si llega una pagina HTML donde se esperaba JSON (portal caido, bloqueo,
    // pagina de error), el mensaje de JSON.parse no dice nada util: se
    // anota de que URL vino y el titulo de la pagina, para diagnosticar desde
    // _mirror_fallas.json sin acceso a los logs del Action.
    let urlLeida = "";
    const interpretar = (txt) => {
      if (esCSV) return csvAObjetos(txt, cfg);
      if (formato === "xml") return extraerRegistros(xmlAObjeto(txt), cfg);
      if (formato === "html") return htmlAObjetos(txt, cfg);
      let datos;
      try { datos = JSON.parse(txt); } catch (e) {
        const titulo = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(txt) || [])[1];
        // El titulo va primero: _mirror_fallas.json recorta a 300 caracteres
        // y hay URLs (Portugal) que por si solas pasan de 400.
        throw new Error("No llego JSON" + (titulo ? " sino la pagina '" + limpiar(titulo).slice(0, 80) + "'" : "") +
          " (empieza con '" + limpiar(txt.slice(0, 60)) + "') desde " + urlLeida);
      }
      return extraerRegistros(datos, cfg);
    };

    // Fuentes cuyo archivo cambia de nombre en cada publicacion (Lista_PEP_V69
    // en Uruguay, /Media/<numero>/ en Dinamarca): "url_desde" dice en que
    // pagina buscar el enlace y con que expresion regular reconocerlo (el
    // primer grupo, si lo hay, es la URL). Asi no hay que editar paquetes.json
    // cada vez que publican una version nueva.
    let urlDatos = cfg.url;
    // "todas": un informe por año (OFAC) o por ejercicio (Depto. de Estado),
    // cada uno en su pagina: se leen todos los enlaces y se juntan.
    if (cfg.url_desde && cfg.url_desde.todas) {
      const pagina = cfg.url_desde.pagina || cfg.url;
      const html = await leer(pagina, "utf-8");
      const rx = new RegExp(cfg.url_desde.patron, "gi");
      const urls = [];
      let m;
      while ((m = rx.exec(html)) !== null) {
        if (m[0] === "") { rx.lastIndex++; continue; }
        const u = new URL(limpiar(m[1] || m[0]).replace(/&amp;/g, "&"), pagina).toString();
        if (!urls.includes(u)) urls.push(u);
      }
      if (!urls.length) throw new Error("No encontre ningun enlace en " + pagina + " con el patron " + cfg.url_desde.patron);
      const todos = cfg.url_desde.con_pagina ? interpretar(html).slice() : [];
      for (const u of urls) interpretar(await leer(u)).forEach((x) => todos.push(x));
      return { crudos: todos, paginas: urls.length + (cfg.url_desde.con_pagina ? 1 : 0), url: pagina };
    }
    if (cfg.url_desde) {
      const pagina = cfg.url_desde.pagina || cfg.url;
      const html = await leer(pagina, "utf-8");
      const m = new RegExp(cfg.url_desde.patron, "i").exec(html);
      if (!m) throw new Error("No encontre el enlace al archivo en " + pagina + " con el patron " + cfg.url_desde.patron);
      urlDatos = new URL(limpiar(m[1] || m[0]).replace(/&amp;/g, "&"), pagina).toString();
    }

    if (formato === "xlsx") {
      if (cfg.paginacion) throw new Error("La paginacion no se soporta en fuentes XLSX.");
      return { crudos: await xlsxAObjetos(await bajar(urlDatos), cfg), paginas: 1, url: urlDatos };
    }

    // Archivo comprimido: "zip" es el nombre del archivo de adentro que se
    // lee (el Bundestag publica MDB_STAMMDATEN.XML dentro de un ZIP).
    if (cfg.zip) {
      if (cfg.paginacion) throw new Error("La paginacion no se soporta en fuentes ZIP.");
      const parte = await abrirZip(await bajar(urlDatos))(cfg.zip);
      if (parte === null) throw new Error("El ZIP no trae el archivo " + cfg.zip + ".");
      return { crudos: interpretar(parte.charCodeAt(0) === 0xFEFF ? parte.slice(1) : parte), paginas: 1, url: urlDatos };
    }

    const pag = cfg.paginacion;
    if (!pag) return { crudos: interpretar(await leer(urlDatos)), paginas: 1, url: urlDatos };
    if (formato !== "json" && formato !== "html") throw new Error("La paginacion solo se soporta en fuentes JSON y HTML.");

    const tope = pag.max || 100;
    const todos = [];
    let paginas = 0;

    if (pag.modo === "pagina") {
      // ?page=1, 2, 3... hasta una pagina vacia, una pagina incompleta (si se
      // declaro tam), o el 400/404 con que WordPress dice "no hay mas".
      let n = (pag.inicio === undefined) ? 1 : pag.inicio;
      for (;;) {
        if (paginas >= tope) throw new Error("Se alcanzo el tope de " + tope + " paginas: el resultado estaria truncado.");
        let txt;
        try {
          txt = await leer(pag.plantilla ? String(pag.plantilla).split("{n}").join(String(n)) : conParam(cfg.url, pag.param, n));
        } catch (e) {
          if (paginas > 0 && (e.status === 400 || e.status === 404)) break;
          throw e;
        }
        const regs = interpretar(txt);
        paginas++;
        if (!regs.length) break;
        regs.forEach((x) => todos.push(x));
        if (pag.tam && regs.length < pag.tam) break;
        n++;
      }
    } else if (pag.modo === "salto") {
      // ?skip=0, tam, 2*tam... hasta el total que declara la respuesta.
      if (!pag.tam) throw new Error("El modo 'salto' necesita 'tam'.");
      let salto = 0, total = Infinity;
      while (salto < total) {
        if (paginas >= tope) throw new Error("Se alcanzo el tope de " + tope + " paginas: el resultado estaria truncado.");
        const datos = JSON.parse(await leer(conParam(cfg.url, pag.param, salto)));
        if (pag.total) {
          const t = Number(nodo(datos, pag.total));
          if (Number.isFinite(t)) total = t;
        }
        const regs = extraerRegistros(datos, cfg);
        paginas++;
        if (!regs.length) break;
        regs.forEach((x) => todos.push(x));
        salto += pag.tam;
      }
    } else {
      throw new Error("Modo de paginacion desconocido: " + pag.modo);
    }
    return { crudos: todos, paginas };
  }

  // ---------------------------------------------------------------- mapeo

  function pasaFiltros(obj, filtros, mapas) {
    for (const f of [].concat(filtros || [])) {
      const v = plantilla(obj, f.campo, mapas);
      if (f.igual !== undefined && v !== String(f.igual)) return false;
      if (f.distinto !== undefined && v === String(f.distinto)) return false;
      if (f.en !== undefined && !f.en.map(String).includes(v)) return false;
      if (f.contiene !== undefined && v.toLowerCase().indexOf(String(f.contiene).toLowerCase()) === -1) return false;
      if (f.no_vacio && !v) return false;
      if (f.coincide !== undefined && !new RegExp(f.coincide, "i").test(v)) return false;
      if (f.no_coincide !== undefined && new RegExp(f.no_coincide, "i").test(v)) return false;
    }
    return true;
  }

  function resolverTipo(obj, def, mapas) {
    if (!def) return "Desconocido";
    if (typeof def === "string") return def;
    const v = plantilla(obj, def.campo, mapas);
    // { campo, lleno, vacio }: el tipo depende solo de si el campo trae algo
    // (Republica Checa: las personas tienen nombre de pila, las entidades no).
    if (def.lleno !== undefined || def.vacio !== undefined) return (v ? def.lleno : def.vacio) || def.defecto || "Desconocido";
    if (def.mapa && Object.prototype.hasOwnProperty.call(def.mapa, v)) return def.mapa[v];
    // Sin distinguir mayusculas (Belgica marca 9 personas con "p"): asi el
    // mapa no necesita "P" y "p", que PowerShell no acepta como llaves.
    if (def.mapa && v) {
      const k = Object.keys(def.mapa).find((x) => x.toLowerCase() === v.toLowerCase());
      if (k !== undefined) return def.mapa[k];
    }
    return def.defecto || "Desconocido";
  }

  const MAX_NOTAS = 4000;

  // Convierte los registros crudos de UNA fuente al esquema de 13 columnas
  // de PEP Manager (COLUMNAS_LISTA, sin fecha_captura, que la pone la app).
  //   paquete     : id del paquete (PAQ_PEP_INT...), va en lista_origen.
  //   infoPaquete : la entrada de paquetes.json -> paquetes[paquete].
  //   hoy         : "yyyy-mm-dd", para decidir que ya vencio.
  function mapearFuente(crudos, cfg, paquete, infoPaquete, hoy) {
    const mapas = cfg.mapas || {};
    const P = (obj, tpl, sep) => plantilla(obj, tpl, mapas, sep);
    const primero = (obj, lista) => {
      for (const t of [].concat(lista || [])) {
        const v = P(obj, t);
        if (v) return v;
      }
      return "";
    };
    // "g": un nombre puede traer titulos al inicio Y al final ("Dra. Ir. ENI
    // SUMARNI, M.Kes."); las expresiones ancladas con ^ o $ siguen igual.
    const reQuitar = cfg.quitar_del_nombre ? new RegExp(cfg.quitar_del_nombre, "gi") : null;
    const reAliasPartir = cfg.alias_partir ? new RegExp(cfg.alias_partir, "i") : null;
    const esPEP = infoPaquete && infoPaquete.tipo === "pep";
    const contexto = cfg.titulo + (cfg.pais ? " (" + cfg.pais + ")" : "");
    const fuenteTxt = "Fuente: " + (cfg.publicador || cfg.titulo) + " — " + (cfg.url_pagina || cfg.url);

    const registros = [];
    const vistos = new Set();
    let filtrados = 0, sinNombre = 0;

    // "unico": plantilla que identifica a la persona cuando la fuente trae
    // varias filas por ella (la HATVP publica una fila por DECLARACION, unas
    // cuatro por diputado). Se queda la primera fila de cada una.
    const yaVistos = new Set();
    crudos.forEach((obj, n) => {
      if (cfg.filtro && !pasaFiltros(obj, cfg.filtro, mapas)) { filtrados++; return; }
      if (cfg.unico) {
        const clave = P(obj, cfg.unico);
        if (clave && yaVistos.has(clave)) { filtrados++; return; }
        if (clave) yaVistos.add(clave);
      }
      let nombre = primero(obj, cfg.nombre);
      if (reQuitar) nombre = limpiar(nombre.replace(reQuitar, ""));
      // "Apellidos, Nombre" (Congreso de Espana) pasa a "Nombre Apellidos";
      // solo si hay UNA coma, para no desarmar nombres con sufijos.
      if (cfg.invertir_coma) {
        const mc = /^([^,]+),\s*([^,]+)$/.exec(nombre);
        if (mc) nombre = limpiar(mc[2] + " " + mc[1]);
      }
      if (!nombre) { sinNombre++; return; }

      const alias = unicos(
        [].concat(cfg.alias || [])
          .map((t) => P(obj, t, "; "))
          .join("; ")
          // ";" y "|" separan alias (Malasia publica "A | B | C").
          .split(/\s*[;|]\s*/)
          // "alias_partir": otra expresion que separa alias dentro de una
          // celda (Kenia los numera: "1. JAY 2. KITETE").
          .flatMap((a) => (reAliasPartir ? a.split(reAliasPartir) : [a]))
          .map(limpiar)
      ).filter((a) => a.toLowerCase() !== nombre.toLowerCase());

      const aFecha = cfg.fechas_excel ? fechaExcel : (s) => fechaISO(s, !!cfg.fechas_mes_primero);
      const fin = aFecha(P(obj, cfg.fecha_fin));
      const vencida = !!fin && fin < hoy;
      const idOrig = P(obj, cfg.id_original);
      let rid = cfg.id + ":" + (idOrig || String(n + 1));
      if (vistos.has(rid)) rid += "#" + (n + 1);
      vistos.add(rid);

      const nacRaw = P(obj, cfg.fecha_nacimiento);
      // Como "nombre", "motivo" puede ser una lista: vale la primera plantilla
      // que no salga vacia (diputado por distrito, o si no, senador por estado).
      const motivo = Array.isArray(cfg.motivo) ? primero(obj, cfg.motivo) : P(obj, cfg.motivo);
      let notas = [
        vencida ? "VIGENCIA TERMINADA el " + fin + ": ya no esta vigente; se conserva como antecedente." : "",
        (fin && !vencida) ? "Vigente hasta " + fin + "." : "",
      ].concat([].concat(cfg.notas || []).map((t) => P(obj, t)), [fuenteTxt])
        .filter(Boolean).join(" | ");
      if (notas.length > MAX_NOTAS) notas = notas.slice(0, MAX_NOTAS - 1) + "…";

      registros.push({
        registro_id: rid,
        lista_origen: paquete + ":" + cfg.id,
        tipo_sujeto: resolverTipo(obj, cfg.tipo_sujeto, mapas),
        nombre_principal: nombre,
        alias: alias.join("; "),
        nacionalidad: P(obj, cfg.nacionalidad) || (esPEP ? (cfg.pais || "") : ""),
        fecha_nacimiento: aFecha(nacRaw) || nacRaw,
        id_original: idOrig,
        // El aviso va al inicio porque programa_motivo SI es columna visible del
        // buscador (estatus no lo es). Ver parseSECO/parseAFDB en index.html.
        programa_motivo: (vencida ? "VENCIDO · " : "") + [motivo, contexto].filter(Boolean).join(" · "),
        fecha_fuente: aFecha(P(obj, cfg.fecha_fuente)),
        estatus: vencida ? "Histórico" : "Activo",
        notas: notas,
      });
    });
    return { registros, leidos: crudos.length, filtrados, sinNombre };
  }

  // Validacion de una entrada de paquetes.json ANTES de bajar nada: atrapa
  // errores de configuracion con un mensaje claro en vez de un fallo raro.
  function validarFuente(cfg, paquetes) {
    const err = [];
    const req = ["id", "paquete", "titulo", "url", "nombre"];
    req.forEach((k) => { if (!cfg[k] || (Array.isArray(cfg[k]) && !cfg[k].length)) err.push("falta '" + k + "'"); });
    if (cfg.id && !/^[a-z0-9_]+$/.test(cfg.id)) err.push("'id' debe ser minusculas, digitos y guion bajo");
    if (cfg.paquete && paquetes && !paquetes[cfg.paquete]) err.push("el paquete '" + cfg.paquete + "' no esta declarado");
    if (cfg.url) { try { new URL(cfg.url); } catch (_) { err.push("'url' no es una URL valida"); } }
    if (cfg.paginacion && !["pagina", "salto"].includes(cfg.paginacion.modo)) err.push("paginacion.modo debe ser 'pagina' o 'salto'");
    if (cfg.url_desde) {
      if (!cfg.url_desde.patron) err.push("url_desde necesita 'patron'");
      else { try { new RegExp(cfg.url_desde.patron); } catch (_) { err.push("url_desde.patron no es una expresion regular valida"); } }
    }
    if (cfg.formato && !["json", "csv", "xml", "xlsx", "html"].includes(String(cfg.formato).toLowerCase())) err.push("formato debe ser json, csv, xml, xlsx o html");
    if (String(cfg.formato).toLowerCase() === "html") {
      const h = cfg.html || {};
      if (!h.tablas && !h.bloque) err.push("una fuente html necesita 'html.tablas' o 'html.bloque'");
      ["bloque", "seccion"].forEach((k) => { if (h[k]) { try { new RegExp(h[k]); } catch (_) { err.push("html." + k + " no es una expresion regular valida"); } } });
    }
    [].concat(cfg.filtro || []).forEach((f) => ["coincide", "no_coincide"].forEach((k) => {
      if (f[k] !== undefined) { try { new RegExp(f[k]); } catch (_) { err.push("filtro." + k + " no es una expresion regular valida"); } }
    }));
    if (cfg.paginacion && cfg.paginacion.plantilla && String(cfg.paginacion.plantilla).indexOf("{n}") < 0) err.push("paginacion.plantilla necesita {n}");
    return err;
  }

  return {
    valores, nodo, plantilla, fechaISO, fechaExcel, limpiar, parseCSV, csvAObjetos, xmlAObjeto, xlsxAObjetos, htmlAObjetos,
    extraerRegistros, descargarFuente, mapearFuente, validarFuente,
  };
});
