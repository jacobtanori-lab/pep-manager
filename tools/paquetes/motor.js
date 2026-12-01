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
 *             valores de un objeto ("offenses.*"). Si un campo se llama
 *             literalmente "a.b", esa ruta lo lee directo.
 * Plantillas: texto con marcas {ruta} o {ruta|mapa}; "Partido: {Partido}".
 *             Si TODAS las marcas de una plantilla salen vacias, la plantilla
 *             entera vale "" (asi "Partido: " no aparece cuando no hay partido).
 *             |mapa traduce el valor con cfg.mapas[mapa] (codigos de cargo,
 *             tipos de sujeto...).
 * Filtros:    "filtro": [{ "campo": "{ruta}", <condicion> }, ...], todas deben
 *             cumplirse. Condiciones: igual, distinto, en (lista), contiene
 *             (sin distinguir mayusculas), no_vacio.
 * Listas:     "nombre" y "motivo" aceptan una lista de plantillas; vale la
 *             primera que no salga vacia.
 * Red:        "ua" y "idioma" (cabecera Accept-Language) los aplica armar.js
 *             en el Action; el navegador no los manda.
 * Limpieza:   "quitar_del_nombre" es una expresion regular que se aplica a
 *             todas las coincidencias (titulos al inicio y al final).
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
    const s = desHTML(String(v)).replace(/\s+/g, " ").trim();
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
      const parte = parteCruda.endsWith("[]") ? parteCruda.slice(0, -2) : parteCruda;
      const sig = [];
      for (const a of actuales) {
        if (a === null || a === undefined || typeof a !== "object") continue;
        const vs = (parte === "*") ? Object.values(a) : [a[parte]];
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
      a = a[p];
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
      if (nombreMapa) {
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
  function fechaISO(s) {
    const t = limpiar(s);
    let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
    if (m) return m[1] + "-" + m[2] + "-" + m[3];
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
    if (m) return m[3] + "-" + m[2].padStart(2, "0") + "-" + m[1].padStart(2, "0");
    return "";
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

  // ---------------------------------------------------------------- descarga

  function extraerRegistros(datos, cfg) {
    const v = nodo(datos, cfg.registros || "");
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object" && cfg.registros) return [v];
    throw new Error("No encontre el arreglo de registros en '" + (cfg.registros || "(raiz)") +
      "'. Cambio el formato de la fuente?");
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
    const leer = async (url) => {
      const r = await fetchFn(url);
      if (!r.ok) {
        const e = new Error("HTTP " + r.status + " en " + url);
        e.status = r.status;
        throw e;
      }
      let txt = new TextDecoder(cfg.codificacion || "utf-8").decode(await r.arrayBuffer());
      if (txt.charCodeAt(0) === 0xFEFF) txt = txt.slice(1);
      return txt;
    };
    const formato = (cfg.formato || "json").toLowerCase();
    const esCSV = formato === "csv";
    const interpretar = (txt) => {
      if (esCSV) return csvAObjetos(txt, cfg);
      if (formato === "xml") return extraerRegistros(xmlAObjeto(txt), cfg);
      return extraerRegistros(JSON.parse(txt), cfg);
    };

    const pag = cfg.paginacion;
    if (!pag) return { crudos: interpretar(await leer(cfg.url)), paginas: 1 };
    if (formato !== "json") throw new Error("La paginacion solo se soporta en fuentes JSON.");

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
          txt = await leer(conParam(cfg.url, pag.param, n));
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
    }
    return true;
  }

  function resolverTipo(obj, def, mapas) {
    if (!def) return "Desconocido";
    if (typeof def === "string") return def;
    const v = plantilla(obj, def.campo, mapas);
    if (def.mapa && Object.prototype.hasOwnProperty.call(def.mapa, v)) return def.mapa[v];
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
    const esPEP = infoPaquete && infoPaquete.tipo === "pep";
    const contexto = cfg.titulo + (cfg.pais ? " (" + cfg.pais + ")" : "");
    const fuenteTxt = "Fuente: " + (cfg.publicador || cfg.titulo) + " — " + (cfg.url_pagina || cfg.url);

    const registros = [];
    const vistos = new Set();
    let filtrados = 0, sinNombre = 0;

    crudos.forEach((obj, n) => {
      if (cfg.filtro && !pasaFiltros(obj, cfg.filtro, mapas)) { filtrados++; return; }
      let nombre = primero(obj, cfg.nombre);
      if (reQuitar) nombre = limpiar(nombre.replace(reQuitar, ""));
      if (!nombre) { sinNombre++; return; }

      const alias = unicos(
        [].concat(cfg.alias || [])
          .map((t) => P(obj, t, "; "))
          .join("; ")
          .split(/\s*;\s*/)
          .map(limpiar)
      ).filter((a) => a.toLowerCase() !== nombre.toLowerCase());

      const fin = fechaISO(P(obj, cfg.fecha_fin));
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
        fecha_nacimiento: fechaISO(nacRaw) || nacRaw,
        id_original: idOrig,
        // El aviso va al inicio porque programa_motivo SI es columna visible del
        // buscador (estatus no lo es). Ver parseSECO/parseAFDB en index.html.
        programa_motivo: (vencida ? "VENCIDO · " : "") + [motivo, contexto].filter(Boolean).join(" · "),
        fecha_fuente: fechaISO(P(obj, cfg.fecha_fuente)),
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
    return err;
  }

  return {
    valores, nodo, plantilla, fechaISO, limpiar, parseCSV, csvAObjetos, xmlAObjeto,
    extraerRegistros, descargarFuente, mapearFuente, validarFuente,
  };
});
