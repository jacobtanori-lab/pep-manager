# PEP Manager

SPA single-file para gestionar un **repositorio personal de Personas Políticamente Expuestas (PEP) nacionales**, basado en el **Anexo 1 del documento SHCP "Lista de PEP Nacionales 2020"**.

- **Frontend:** un único `index.html` con HTML + [Tailwind CSS](https://cdn.tailwindcss.com) (CDN) + JavaScript vanilla.
- **Auth:** [MSAL.js v3](https://github.com/AzureAD/microsoft-authentication-library-for-js) por CDN, multi-tenant + cuenta MSA personal.
- **Backend:** Microsoft Graph **Workbook API** leyendo/escribiendo un archivo Excel en OneDrive personal.
- **Hosting:** GitHub Pages.

**Repo:** https://github.com/jacobtanori-lab/pep-manager
**URL pública:** https://jacobtanori-lab.github.io/pep-manager/

---

## Arquitectura de datos

Archivo Excel en OneDrive personal: `/Apps/PEP-Manager/database.xlsx`

Endpoint base de Graph:

```
https://graph.microsoft.com/v1.0/me/drive/root:/Apps/PEP-Manager/database.xlsx:/workbook
```

Tablas estructuradas (named tables):

| Tabla              | Descripción                                          |
|--------------------|------------------------------------------------------|
| `tbl_Dependencias` | Catálogo de entes públicos (262 filas)               |
| `tbl_Cargos`       | Catálogo de cargos PEP del Anexo 1 SHCP (431 filas)  |
| `tbl_Personas`     | Tabla viva con nombres concretos                     |

Más una hoja `CAT_Parametros` con celdas de configuración (`anios_remanencia`, etc.).

### Copia rápida de `tbl_Personas` (snapshot en OneDrive)

Leer `tbl_Personas` por Graph cuesta **13 páginas de 5,000 filas**, y es la parte
lenta de arrancar. `pep-tools/snapshot_personas.ps1` deja junto al libro un

```
/Apps/PEP-Manager/personas.snapshot.json.gz
```

con las 23 columnas de `tbl_Personas` más `tbl_Cargos` y `tbl_Dependencias`
—los tres viven en el mismo libro—, y la app lo lee de una sola petición:
**3.2 MB comprimidos**, 40 MB en claro.

De ahí en adelante **la app la mantiene al día ella sola**: cada vez que le toca
una carga lenta por Graph, al terminar sube una copia nueva con lo que acaba de
leer. Como la carga lenta es justo lo que pasa cuando el libro cambió, la copia
se rehace sola después de editar y el script queda solo para el primer arranque,
cuando todavía no hay ninguna. Ver *La app la rehace sola*, más abajo.

Medido en la app, con las 63,900 filas de hoy:

| camino | tiempo |
|---|---|
| las 13 páginas por Graph | **31.7 s** |
| la copia: bajada + parseo | **4.9 s + 0.2 s** |

**No va en este repo a propósito.** El repo es público y lo sirve GitHub Pages,
así que cualquier archivo en `data/` se descarga sin credencial. En OneDrive el
archivo lo protege el mismo sign-in que ya protege el Excel: la app lo pide por
Graph con el token del usuario, sin ningún secreto nuevo ni permiso extra.

Regenerarlo:

```powershell
powershell -ExecutionPolicy Bypass -File pep-tools\snapshot_personas.ps1
```

La app usa la copia **solo si puede probar que es del libro que hay en la
nube**, y ante cualquier duda se va por Graph sin avisar al usuario — una copia
vieja escondería ediciones ya guardadas, que es mucho peor que arrancar lento.

La prueba es un **hash de contenido**: Graph publica el `quickXorHash` de cada
archivo, el script calcula ese mismo hash del libro que leyó y lo guarda en la
copia (`pep-tools/quickxor.js`, validado contra un hash real de Graph). Si los
dos coinciden, el libro de la nube es byte a byte el que armó la copia. Al lado
queda `personas.snapshot.hash.txt`, de unos 30 bytes, solo para no bajar 3.2 MB
antes de descubrir que la copia ya no sirve; el que **decide** es siempre el que
viene dentro de la copia.

Se cae a Graph cuando: no existe el archivo; el hash no coincide; Graph no
publica el hash; faltan columnas; el conteo de filas no coincide con el que la
copia declara; alguna fila viene corta; o falla la descarga, el gunzip o el
parseo. Cuando sí la usa, el reloj de la cabecera lo dice ("copia rápida del
AAAA-MM-DD").

**Por qué un hash y no la fecha o el tamaño.** Se intentaron los dos primero y
los dos estaban mal (medido el 11-dic-2026):

- La **fecha** no servía porque abrir una sesión de Graph con
  `persistChanges: true` hace que Graph vuelva a **guardar** el libro al
  cerrarla, aunque no se haya escrito nada. La carga de personas abría una así,
  de modo que cada arranque de la app reescribía el libro de 9.8 MB en la nube,
  mandaba una versión al historial, obligaba a OneDrive a bajarlo otra vez y
  dejaba la copia vieja. **Una lectura invalidaba la copia.** Las sesiones de
  solo lectura ahora se abren sin persistir.
- El **tamaño** tampoco: el que Graph reporta del libro no es el del archivo
  local del que el script armó la copia. Se midieron 9,844,990 bytes en la nube
  contra 9,896,987 en disco.

Como **editar una persona cambia el libro**, la copia queda vieja en ese momento
y la siguiente carga completa vuelve a Graph. Esa carga es la que la rehace.

**La app la rehace sola.** Al terminar una carga por Graph —y solo por Graph—,
`subirSnapshotPersonas()` arma la copia con las filas que acaba de leer y la
sube a OneDrive, junto con el archivito del atajo. Va sin `await`: el usuario ya
tiene su tabla en pantalla. No toca el libro y no lanza nunca; si algo falla, la
copia se queda como estaba y el siguiente arranque vuelve a ser lento.

Dos cosas que hace a propósito:

- **Vuelve a pedir el hash del libro al terminar** y lo compara con el que tenía
  al empezar. Si el libro cambió a media carga, lo leído es una mezcla de dos
  versiones: la copia diría ser de la versión nueva sin serlo, que es
  exactamente lo que el hash existe para impedir. Entonces no sube nada.
- **Relee los catálogos en esa misma carga** aunque ya estén en memoria. Viven
  en el mismo libro, y si fueran de una versión anterior la copia mezclaría dos
  versiones bajo un solo hash — lo único que el hash no puede detectar. Son
  4 peticiones chicas dentro de la sesión ya abierta.

La copia se sube **antes** que el archivito del atajo, nunca al revés: si fuera
al revés y la copia fallara, el atajo afirmaría que hay una copia buena. En este
orden lo peor que queda es un atajo viejo, y eso solo cuesta una carga lenta.

Esto es lo que elimina la dependencia de OneDrive: el **script** lee el archivo
**local**, así que para usarlo hay que esperar a que OneDrive termine de bajar la
última versión (se midieron ~9 minutos con 9.8 MB) o el hash no empata. La app
no tiene ese problema: los datos son los que acaba de leer de la nube y el hash
es el que Graph publica de esa misma versión.

Detalle que no es cosmético: cada fila lleva su `index` (0..n-1). Guardar una
edición hace `PATCH /rows/itemAt(index=N)` con ese número, así que una fila sin
`index` escribiría en la fila equivocada. Graph numera las filas en el orden de
la tabla y el script las lee en ese mismo orden; está verificado fila por fila
contra el libro.

### Archivo separado: listas internacionales

Las listas de sanciones (OFAC, ONU, UE, etc.) viven en un **segundo archivo Excel**,
separado de `database.xlsx` a propósito: son datos importados en bloque (OFAC por sí
solo puede traer miles de filas) y no queremos que ese volumen infle o ponga en
riesgo el archivo de Personas.

Archivo: `/Apps/PEP-Manager/listas_internacionales.xlsx`

| Tabla           | Descripción                                                        |
|-----------------|---------------------------------------------------------------------|
| `CAT_Listas`    | Configuración: una fila por lista (URL de la fuente, formato, tabla destino, si está activa, última actualización, total de registros) |
| `tbl_<ID>`      | Una tabla destino por lista, con el mismo esquema de 13 columnas (`COLUMNAS_LISTA`) |

Al 26-nov-2026 hay **30 listas** configuradas, de sanciones (OFAC SDN y Consolidated,
ONU, UE, Reino Unido, Suiza, Francia, Canadá, Australia, FinCEN 311, los cinco bancos
multilaterales de desarrollo…), criminales (Interpol, FBI, DEA, US Marshals…),
terrorismo y fiscales (SAT 69-B, SFP). Cada lista nueva agrega una fila en
`CAT_Listas` + su propia tabla `tbl_*` + una entrada en `ADAPTADORES_LISTAS` en el
código; si el formato ya está soportado (p. ej. el CSV "simple" de OpenSanctions),
basta la entrada y **no hace falta código nuevo**.

#### Dos carriles según la licencia de la fuente

| Carril | Cómo se obtiene | Cuándo se usa |
|--------|-----------------|---------------|
| **Espejo** | Un GitHub Action baja la fuente y la commitea comprimida en `data/<ID>.<fmt>.gz`; la app la lee del mismo origen, así que **no hay CORS** | Fuentes de dominio público o con licencia abierta. Las fuentes a espejar se declaran en `sanctions-sources.json` |
| **Espejo raspado** | El mismo Action **lee el sitio y lo transforma** al esquema del adaptador, con `tools/espejos/armar.js` | Fuentes de dominio público que no publican un archivo, solo HTML. Se declaran con `"generado": true` y su `cada_dias` |
| **Espejo manual** | El archivo lo arma una persona raspando el sitio **desde un navegador**; el Action no lo baja | Último recurso: fuentes que **bloquean a propósito** a cualquier cliente que no sea un navegador. Hoy solo `USMARSHALS`. Se declara con `"manual": true` |
| **En vivo** | La app descarga la fuente directo desde el navegador | Fuentes que **no se pueden redistribuir** (OpenSanctions es CC-BY-NC; los términos del AfDB reservan el copyright) y que sí mandan CORS |

Una fuente que ni permite espejo ni manda CORS no sirve por ninguno de los dos
carriles: es la razón de que ADB y EBRD se lean vía OpenSanctions y no de su banco.

El orden de descarga al actualizar es: espejo comprimido → espejo plano → fuente
original → y si todo falla, subida manual del archivo.

#### Espejos raspados: `tools/espejos`

Siete listas no publican un archivo que se pueda copiar: hay que leer su sitio y
armar el JSON. Estuvieron **100 días congeladas** porque nadie lo hacía (se
descubrió el 30-nov-2026, con dos bajas de la NCA sirviendo como falsos
positivos). Desde entonces **seis las arma el Action**:

| Lista | Qué se lee | Peticiones | Cadencia |
|---|---|---|---|
| `CA_TERROR` | XML Atom oficial de Public Safety Canada | 1 | diaria |
| `US_FTO` | tabla de designaciones en state.gov | 1 | diaria |
| `UK_PROSCRIBED` | versión accesible de gov.uk | 1 | diaria |
| `NCA` | listado de most wanted (`limit=0`) | 1 | diaria |
| `USSS` | listado + una página por ficha | ~33 | 30 días |
| `ICE` | 3 páginas de listado + una por ficha | ~38 | 30 días |

Un generador por fuente en `tools/espejos/fuentes/`, los ayudantes comunes en
`tools/espejos/html.js`, y `armar.js` decide a quién le toca **comparando el
campo `captured` del archivo que ya está en `data/` con su `cada_dias`**: no hay
calendario aparte. Para rearmar algo antes de su turno, se lanza el workflow a
mano con el campo `forzar` (`USSS,ICE` o `todo`).

Reglas que trae el corredor, aprendidas a golpes:

- **Si una sola ficha no se puede leer, no se escribe el archivo.** En una lista
  de buscados, perder a una persona en silencio es el error que importa, y los
  guardas de volumen no lo atrapan: la primera corrida escribió 27 de 32 sin
  queja. Se conserva la copia previa y se reintenta al día siguiente.
- Además del mínimo absoluto, se rechaza una corrida que traiga **menos de la
  mitad** que la anterior, o cualquier registro sin nombre.
- Si el contenido sale idéntico al previo, **no se reescribe**, para no generar
  commits diarios espurios (lo mismo que busca el `gzip -n`).

**`USMARSHALS` sigue siendo manual**, y no por falta de ganas: `usmarshals.gov`
responde **403 de Akamai** a cualquier cliente que no sea un navegador. Sortear
ese bloqueo sería evadir un control que el sitio puso a propósito, así que no se
hace. Hay que raspar el sitio desde un navegador y commitear el archivo.

Dos cosas que valen para las siete:

- En `CAT_Listas` su `url_fuente` está **vacía** a propósito. El efecto
  secundario es que **"Actualizar ahora" en la app solo relee el archivo del
  repo**: no hay fuente a la que caer. El botón sirve para que el libro tome lo
  que el Action ya publicó, no para refrescar la fuente.
- Cómo las vigila el paso de frescura **no es igual para las dos clases**, y la
  diferencia importa:
  - Las **raspadas** se juzgan por su falla `ESP:<id>`, con la misma tolerancia
    que las descargas (`MAX_DIAS_SIN_EXITO`, 7 días). **No** por `captured`:
    como el corredor no reescribe un archivo cuyo contenido no cambió,
    `captured` marca el último *cambio de contenido*, no la última corrida
    buena. Vigilarlas por ahí pondría en rojo a `UK_PROSCRIBED` —que no se
    mueve desde nov-2021— mientras el Action la rearma todos los días sin
    problema. Contenido estable no es espejo congelado.
  - El **manual** sí se juzga por `captured` (`MAX_DIAS_CAPTURA`, 30 días,
    ajustable con `max_dias_captura`), porque ahí no hay proceso que pueda
    reportar una falla. Quien arme ese archivo **tiene que escribir
    `captured`**: si falta, el job se pone en rojo a propósito.

#### Cuándo el job se pone en rojo

El espejo conserva la copia previa cuando una fuente falla, así que **fallar no
rompe nada en el acto**: la app sigue sirviendo datos. El riesgo es el opuesto,
que se congele en silencio. Por eso el último paso del Action vigila dos cosas
distintas, y cualquiera de las dos pone el job en rojo:

| Guarda | Qué mira | Tope |
|---|---|---|
| **Antigüedad** | cuántos días lleva *cada* fuente sin una descarga buena (o, en el manual, desde su `captured`) | `MAX_DIAS_SIN_EXITO` 7 d, ajustable por fuente con `max_dias_sin_exito`; `MAX_DIAS_CAPTURA` 30 d con `max_dias_captura` |
| **Cantidad** | cuántas fuentes están caídas **a la vez**, sin importar desde cuándo | `MAX_FALLAS_SIMULTANEAS` 10 |

La segunda existe porque la primera es ciega a un apagón. Los topes por
antigüedad están pensados para **una** fuente que se muere despacio; cuando algo
tumba un tercio del espejo de golpe, todas las caídas son de hoy y ninguna
rebasa su tope. El **17-dic-2026** las fallas pasaron de 5 a 16 en una sola
corrida —Suiza, Australia, tres de Brasil, Corea, Hong Kong, Congo, Qatar y dos
de Ucrania, todas con éxito 90 minutos antes— y el job salió **verde**. Ninguna
copia se perdió, pero nadie se enteró.

Detalles que importan:

- Se cuentan las fuentes con una falla **viva** (su entrada sigue en
  `data/_mirror_fallas.json`), sin mirar la antigüedad. Así la cuenta **no se
  reinicia** al día siguiente: 16 caídas siguen siendo 16 el martes.
- Los espejos **manuales** no suman a esa cuenta: nadie intenta descargarlos, así
  que no producen fallas. A esos los cuida `captured`.
- Tantas fuentes juntas rara vez son tantas fuentes muertas. Lo primero que hay
  que mirar es **la red del runner y los bloqueos por IP**, no las fuentes.
- El tope es absoluto, no un porcentaje: 10 sobre las ~130 vigiladas es el doble
  del ruido normal (3 a 5 timeouts sueltos por corrida). **Si el espejo crece
  mucho hay que revisar el número**, porque no se escala solo.

#### Paquetes: muchas fuentes chicas en una sola lista

Desde el 30-nov-2026 hay además **paquetes** (5 al 24-dic-2026; 35 listas en total). Un paquete es una
sola lista de `CAT_Listas` —una tarjeta, una tabla, un espejo `data/PAQ_<X>.json.gz`—
que junta muchas fuentes chicas de otros países de la misma categoría, cada una leída
de su **fuente original** (nunca de la descarga de OpenSanctions):

| Paquete | Qué junta | Fuentes (al 24-dic-2026) |
|---|---|---|
| `PAQ_PEP_INT` | PEPs: parlamentos y asambleas | Panamá, Honduras, Bolivia, Paraguay, Senado de Argentina, Senado y Cámara de Brasil, Cámara de Diputados de Chile, Comunes y Lores del Reino Unido, Senado de Francia, Parlamento Europeo, Comité Europeo de las Regiones, Estonia, Israel, Corea del Sur, Hong Kong, Congo, Cámara y Senado de EE. UU., Comunes de Canadá, Parlamento de Australia, Bulgaria, Dáil y Seanad de Irlanda, Nepal, DPD de Indonesia, Valonia, Madagascar, las dos cámaras de Uzbekistán, Noruega, Suecia, Parlamento Flamenco, Taiwán, Albania, Marruecos, Asamblea Federal de Suiza, Senado de Italia, Cámara de Luxemburgo, Asamblea de la República de Portugal, Bundestag y Asamblea Nacional de Francia, Sejm de Polonia, Tweede Kamer de Países Bajos, Asamblea Nacional y Senado de Gabón, Congreso y Senado de España, Parlamento de Montenegro, Cámara de Senadores de Bolivia, Consejo Nacional y Consejo Federal de Austria, Asamblea Nacional y Consejo Nacional de Bután, Asamblea Nacional de Armenia, Asamblea Nacional de Angola, Mazhilis de Kazajistán, Eduskunta de Finlandia (14,378) |
| `PAQ_PEP_GOB_INT` | PEPs: altos cargos de gobiernos, sin legisladores (separado de `PAQ_PEP_INT` el 1-dic-2026, cuando ese paquete llegó a 14,526 registros) | *Plum Book* (altos cargos federales de EE. UU.), alcaldes y funcionarios municipales de Sudáfrica, listas oficiales de PEP de Uruguay y Dinamarca, alcaldes y tenientes de alcalde de Luxemburgo, Consejo Federal de Suiza, gobierno federal de Austria, altos funcionarios del Departamento de Estado de EE. UU. (13,385) |
| `PAQ_SANC_INT` | Sanciones nacionales que no están en las listas grandes | Nigeria, Qatar, Lituania, congelamiento de activos de Japón, sanciones a Rusia de Nueva Zelanda, lista de terrorismo de Arabia Saudita, medidas del art. 118 de Polonia, RePET de Argentina (solo designaciones nacionales), lista nacional de terrorismo de Bélgica, lista de terrorismo de Malasia, lista nacional de sanciones de la República Checa, lista nacional de terrorismo de los Países Bajos, lista doméstica de Kenia, designaciones nacionales de terrorismo de Ucrania, lista nacional de Azerbaiyán, designaciones nacionales de la DTTOT de Indonesia, lista nacional de terrorismo de Túnez; de EE. UU., las listas de Cuba del Departamento de Estado (entidades restringidas y alojamientos prohibidos), la *Terrorist Exclusion List*, las restricciones de visa por corrupción y derechos humanos de la sección 7031(c), la lista UFLPA de trabajo forzoso, las órdenes de retención de CBP y la lista de solicitantes de boicot de la BIS; las tres sanciones nacionales de Estonia (Bielorrusia, derechos humanos y seguridad), las organizaciones terroristas listadas por Australia, las entidades designadas por Nueva Zelanda bajo la Resolución 1373, las organizaciones prohibidas en Alemania (BfV), las restricciones de inversión del Reino Unido al régimen de Rusia y los terroristas que designa Singapur (9,208; dos de Estonia y la de Singapur aún no entran porque su sitio rechaza al runner) |
| `PAQ_INHAB_INT` | Inhabilitados en contratación pública, comercio exterior y otros (sin el sector financiero desde el 11-dic-2026) | Filipinas, "Lista Suja" de Brasil, casos de exportación y antiboicot de la BIS de EE. UU., excluidos de contratar con Washington D. C., directores de empresas inhabilitados de Guernsey y de la Isla de Man (1,986) |
| `PAQ_INHAB_FIN_INT` | Inhabilitados, multados o sancionados por reguladores financieros (separado de `PAQ_INHAB_INT` el 11-dic-2026, cuando al sumar FINRA iba a pasar de 15,000 registros) | Banco Central do Brasil, Reserva Federal y OCC de EE. UU., FINRA, multas de OFAC, acciones de FinCEN, sanciones de supervisores financieros de la UE (registro de ESMA), mercado de valores de Turquía, sanciones a auditores de la AOB de Malasia, sanciones administrativas de la CSSF de Luxemburgo (14,483) |

**Agregar una fuente no requiere código**: es una entrada en `paquetes.json` que dice
dónde está el dato (JSON, CSV, XML —incluso con los nombres de campo en un atributo, con `"pivote"`—, XLSX, hojas ODS, páginas HTML —sus tablas, o bloques que reconoce una expresión regular— o un archivo dentro de un ZIP; si el archivo cambia de nombre en cada versión, en qué página buscar su enlace) y cómo se lee cada campo. El mini-lenguaje está documentado al
inicio de `tools/paquetes/motor.js`; para probar una entrada antes de publicarla está
`tools/paquetes/probar.html`. Al hacer push de `paquetes.json`, el Action arma el
paquete solo. Si una fuente falla, o de pronto trae menos de la mitad que antes, se
conservan sus registros previos y la falla queda en la vigilancia de frescura.

**Cómo se rompe una fuente, y por qué casi nunca está muerta.** El mensaje de falla
suele parecer un problema de red cuando no lo es. Los tres casos vistos el
22-dic-2026, que conviene descartar en este orden antes de dar una fuente por
perdida:

- **Un parámetro que el WAF dejó de tolerar.** `apps.occ.gov` empezó a contestar
  302 "Security Redirect" en cuanto la consulta llevaba `Sort`, vacío o no; sin ese
  parámetro devolvía las 6,074 acciones de siempre. Se encuentra **biseccionando la
  query**, parámetro por parámetro, no leyendo el sitio.
- **HTML minificado con los atributos sin comillas.** `ofac.treasury.gov` pasó a
  servir `href=/ruta` sin comillas y el patrón de `url_desde`, que exigía la comilla,
  encontró **cero** de los 23 enlaces. El síntoma engaña: `grep 'href="'` devuelve
  casi nada mientras el texto visible de la página se ve completo. **Hay 19 fuentes
  más con un patrón `href="…"`**, así que esto se va a repetir: la comilla va
  opcional a los dos lados y la clase de caracteres corta en espacio y `>`.
- **La API murió pero el dato sigue publicado.** La de Bélgica (`sifi.minfin.fgov.be`)
  dejó de completar TLS; por **HTTP plano contestaba 503**, que es lo que distingue
  "aplicación caída" de "host bloqueado". El mismo ministerio publica la lista en
  XLSX, y al cambiar la fuente salieron los **mismos 132 designados** con 131 nombres
  idénticos (el que no, era una errata del CSV).

Cuando ninguna de las tres aplica, la prueba que decide es **medir desde varias
redes**: esta máquina por `curl`, el pane del navegador, y el runner. Si el 403 o el
timeout sale igual en todas —y también en un navegador de verdad, como pasa con
`www.parlamento.pt`— entonces no es el User-Agent y el **espejo manual tampoco
sirve**, porque nadie del equipo alcanza la fuente.

**Fuentes de paquete con espejo manual**: el Congreso y el Senado de España están
detrás de Akamai y rechazan a cualquier cliente automático. Sus archivos de datos
abiertos los baja una persona desde el navegador y se guardan en `data/manual/`; la
entrada los declara con `"archivo"` (en vez de bajar `url`) y `"capturado"` (fecha de
la descarga). Pasados `"max_dias"` (30 por defecto) la fuente se marca como falla
en la vigilancia de frescura, pero sus registros se siguen usando. **Las Cortes se
reconstituyen el 23-dic-2026**: ese día hay que volver a bajar los tres archivos y
pasar el filtro del Senado a la XVI legislatura.

**Los nombres de tabla y de columna deben coincidir exactamente** con lo que espera
el código (aunque no importan mayúsculas/acentos en las columnas de este módulo,
sí importa el nombre exacto de la Tabla de Excel: `CAT_Listas`, `tbl_OFAC_SDN`, etc.
— debe ser una Tabla real, creada con Ctrl+T, no solo una hoja con encabezados).

---

## Configuración de Azure (App Registration)

| Parámetro     | Valor                                                        |
|---------------|-------------------------------------------------------------|
| Client ID     | `a5b306a7-4649-4395-b4ac-2b58094510df`                       |
| Authority     | `https://login.microsoftonline.com/common`                  |
| Redirect URI  | `https://jacobtanori-lab.github.io/pep-manager/`            |
| Scopes        | `User.Read`, `Files.ReadWrite`, `offline_access`            |
| Plataforma    | **Single-page application (SPA)** — Auth Code Flow + PKCE   |

> **IMPORTANTE:** se usa `authority = common` (no el tenant específico) para que
> funcione con cuentas **MSA personales**. El tenant específico solo aplicaría en un
> escenario *workplace*.

### Pasos en Azure Portal

1. **Azure Active Directory → App registrations → New registration.**
2. Supported account types: *Accounts in any organizational directory and personal Microsoft accounts*.
3. En **Authentication → Add a platform → Single-page application**, registra **ambos** Redirect URIs:
   - `https://jacobtanori-lab.github.io/pep-manager/` (producción)
   - `http://localhost:5500/` (desarrollo local con Live Server)
4. En **API permissions** agrega los scopes delegados de Microsoft Graph:
   `User.Read`, `Files.ReadWrite`, `offline_access`.

---

## Desarrollo local

No hay build tools: es HTML + JS plano. **No se requiere `npm install`.**

1. Abre la carpeta en VS Code.
2. Instala la extensión **Live Server**.
3. Click en **"Go Live"** (sirve en `http://localhost:5500/`).
4. Asegúrate de que `http://localhost:5500/` esté registrado como Redirect URI SPA en Azure.

---

## Deploy a GitHub Pages

1. Crea el repo `pep-manager` en GitHub y sube los archivos:

   ```bash
   git init
   git add .
   git commit -m "MVP: login MSAL + lectura de tbl_Personas"
   git branch -M main
   git remote add origin https://github.com/jacobtanori-lab/pep-manager.git
   git push -u origin main
   ```

2. En el repo: **Settings → Pages → Build and deployment → Source: Deploy from a branch**, rama `main`, carpeta `/ (root)`.
3. La app queda publicada en `https://jacobtanori-lab.github.io/pep-manager/`.

---

## Estado actual

La app se organiza en cinco pestañas: **Personas**, **Catálogos**, **Listas**,
**Fotos** y **Bitácora**.

### Autenticación
- Landing con login **"Iniciar sesión con Microsoft"** (popup MSAL, con fallback a interacción).
- Tras el login: nombre del usuario + botón **Cerrar sesión** en el header sticky.
- Indicador de carga, estado vacío y manejo de errores de Graph.

### Personas
- Lectura de `tbl_Personas` vía Graph y render en tabla responsiva.
- **CRUD completo:** alta, edición y **baja lógica (soft delete)**.
- Formulario con validación, lógica condicional de dependencia/entidad/municipio
  según el cargo, y campos extra para tipo PEP (Familiar/Asociado).
- Generación automática de `persona_id`, formato forzado `dd/mm/yyyy` en fechas,
  y control de cambios sin guardar (dirty tracking).
- Búsqueda/filtro en vivo.

### Catálogos
- Vista de `tbl_Dependencias` y `tbl_Cargos` con subtabs y búsqueda propia.

### Listas Internacionales
- Configuración vía `CAT_Listas` con una card por lista.
- **30 listas** configuradas, con **29 entradas** en `ADAPTADORES_LISTAS` resueltas por
  **21 adaptadores** distintos (varias listas comparten uno: siete usan el CSV "simple"
  de OpenSanctions y tres el de organizaciones terroristas). La lista restante
  (`AM_LPB`, señales de adverse media de la LPB de la UIF) es de **curación manual** y
  por eso no lleva adaptador ni URL.
- Formatos cubiertos: XML, CSV y JSON, más fuentes que exigen armarse aparte (un XLSX
  que el Action convierte a JSON, y algunos scrapes publicados como espejo estático).
- Descarga con reintento entre candidatos (espejo comprimido, espejo plano, fuente
  original) + respaldo por **subida manual** del archivo; escritura por bloques de 500
  filas a la tabla destino y visor de registros con filtro.
- Buscador de coincidencias que lee los espejos **directo en el navegador**, sin pasar
  por Excel, con ponderación por IDF y caché entre sesiones.
- Las listas que conservan historial (Suiza, AfDB, CSL, SAT 69-B) marcan lo que ya no
  está vigente con `estatus` **"Histórico"** *y* un aviso al inicio de
  `programa_motivo`, porque `estatus` no es una de las columnas que el buscador
  muestra.
- Tolerancia a mayúsculas/acentos en columnas y diagnóstico de la tabla real al
  fallar con 404.

## Próximos pasos (roadmap)

- **Dashboard** (conteos por estatus, vencimientos de remanencia, etc.).
- Joins legibles por nombre en catálogos y filtros avanzados (entidad federativa,
  tipo PEP).
- Más listas: CNBV/CONDUSEF, proveedores sancionados de la SABG y PEPs
  internacionales masivos. **SAT art. 69** quedó investigado y aplazado: sus cinco
  padrones "core" suman 508,239 filas y no caben en la arquitectura actual, porque el
  buscador cachea cada lista completa en el navegador y Excel se escribe de 500 en 500.
- Familiares y asociados de PEPs: el modelo ya existe (`tipo_pep` +
  `persona_id_relacionado`), falta poblarlo; las fuentes medidas hasta ahora dan muy
  pocos vínculos.
- Cobertura de fotografías: ampliar el repositorio de retratos con procedencia y
  licencia verificable (hoy cubre una fracción pequeña de la base).
