# Lanzamiento comercial — estado por tarea

Registro breve exigido por la regla de código limpio (§1.1 del [plan maestro](PLAN-MAESTRO.md)): diseño antes de implementar y revisión de limpieza al cerrar.

## O1-4 — Con sesión recordada, `/` abre la galería

**Rama:** `local/ola1-20261205` · **Base:** `b5f3ff6`

### Diseño (antes de implementar)

- **Toca:** `src/app/WebExperience.tsx` y su prueba `tests/component-dom/webExperience.test.tsx`.
- **Reutiliza:** `hasRememberedWebSessionMarker()` de `src/features/auth/webSessionBootstrap.ts`, que existía sin ningún uso, y `galleryLocation()`.
- **Sustituye:** el efecto que redirigía los marcadores antiguos `/?bgPage=` después del primer render. Pasa a resolverse antes del primer render, junto con la sesión recordada, en una sola función.
- **Borra:** ese efecto. No se añade ningún módulo.
- **Comportamiento:**
  - `/` con sesión recordada → `/gallery` con `replaceState`, sin pintar la landing.
  - Sesión caducada → el control de acceso existente muestra el inicio de sesión. Se prefiere a la landing porque quien tiene el indicador es un usuario que vuelve. El indicador se borra al fallar, así que no hay bucle.
  - Servidor caído → pantalla de reintento existente.
  - `/privacy` y `/terms` no cambian.
  - Atrás, también desde la caché de páginas del navegador (`pageshow`), no devuelve a la landing mientras haya sesión.

### Cierre

- **Archivos:** `src/app/WebExperience.tsx`, `tests/component-dom/webExperience.test.tsx`.
- **Pruebas (worktree limpio, sin servicios reales):**
  - `vitest run` sobre `webExperience`, `publicStartupLoader`, `webEntryWiring.behavior` y `webGalleryDirectAuthBoundary`: 17/17 PASS (3 pruebas nuevas de comportamiento).
  - `tsc --noEmit`: PASS.
  - `node --test tests/web-platform-entry.test.mjs`: 2/2 PASS.
- **Revisión de limpieza:**
  - `hasRememberedWebSessionMarker` deja de ser un export sin uso.
  - El efecto antiguo de `bgPage` quedó eliminado; no hay dos caminos de redirección.
  - `npx knip` no señala nada en `WebExperience`, `webSessionBootstrap`, `galleryLocation` ni `WebGalleryEntry`.
- **Sin verificar:** navegador real (queda para el recorrido de fin de ola) y producción.
- **Observación para C-4:** knip sin configurar lista 182 archivos y 447 exports sin uso en todo el repositorio, pruebas y herramientas incluidas. Hay que revisarlos uno a uno; no es una lista de borrado.

## O1-8 — Nombres Producer y Studio, y tope interno de beats

**Rama:** `local/ola1-20261205` · **Base:** `05979b6`

### Diseño (antes de implementar)

- **Nombres (D12):** el nombre visible sale de `label` en `cloud-server/plan-definitions.js`; la Web lo pinta tal cual. Solo cambia ese campo: `paid_entry` → «Producer», `highest_paid` → «Studio». Los identificadores internos no cambian (T6).
- **Tope de beats (D11):** `quotas.max_beats` del plan superior sigue en `null` («sin límite comercial»), que es lo que la Web anuncia como «Unlimited beats». El tope contra abusos es una constante aparte, `FAIR_USE_MAX_BEATS = 5000`, que `catalogLimits` (`cloud-server/access-runtime.js`) aplica cuando la cuota comercial es `null`. No cambia la forma del objeto de acceso ni el contrato de facturación.
- **Topes de vídeos (30 al día, 300 al mes):** no se añaden ahora. Nada los consumiría hasta P-7 y serían configuración muerta; entran con esa tarea.
- **Toca:** `plan-definitions.js`, `catalog-assembly.js`, sus pruebas (`plan-definitions.test.cjs`, `catalog-assembly.test.cjs`), los datos de ejemplo de tres pruebas Web de facturación y `docs/GLOSSARY.md`.
- **No toca:** títulos de pruebas y guiones de facturación del Cloud que dicen «Paid Entry» o «Highest Paid». Son el nombre interno del nivel en la política de facturación, no texto de pantalla; el glosario fija la equivalencia.
- **Borra:** nada; no sustituye ninguna pieza.

### Cierre

- **Pruebas (worktree limpio, sin servicios reales):**
  - `node scripts/run-cloud-tests.mjs`: 163/163 PASS, con una prueba nueva del tope (cuota `null`, acceso sin cuotas y acceso ausente → 5.000).
  - `vitest run` sobre `billingPortalSettings`, `billingPresentation` y `billingSettings`: 15/15 PASS.
- **Cambio de comportamiento a tener presente:** un acceso sin cuotas, que antes dejaba el catálogo sin techo, ahora también queda en 5.000.
- **Revisión de limpieza:**
  - `FAIR_USE_MAX_BEATS` tiene un único consumidor; no hay constantes ni campos sin uso.
  - Los nombres antiguos ya no aparecen en `src/` ni en las pruebas Web.
  - Comentarios de `plan-definitions.js` y `catalog-assembly.js` actualizados al comportamiento nuevo.
- **Pendiente fuera del código:** renombrar los productos en Polar (tarea del propietario) y los topes de vídeos (P-7).
- **Sin verificar:** navegador real y producción.

## O1-10 (primera parte) — Un solo texto legal

**Rama:** `local/ola1-20261205` · **Base:** `95d509e`

### Diseño (antes de implementar)

- **Toca:** `src/components/SettingsPanel.tsx`, `src/features/design/LANDING/LandingPage.tsx`, `src/features/design/LANDING/LegalPage.tsx` y `tests/component-dom/billingSettings.test.tsx`.
- **Sustituye:** las secciones «Privacy Policy» y «Terms of Service» de Settings por dos enlaces a `/privacy` y `/terms`, que se abren en otra pestaña para no cerrar la galería ni cortar la reproducción.
- **Borra:** la copia antigua de los textos (agosto de 2026, con «[Developer or company name]» y un correo personal), su tipo, su fecha y su función de pintado. Y la frase de la landing que decía que se puede entrar con Google.
- **Añade:** la frase de uso razonable en los términos (D11), con su fecha actualizada.
- **Queda para el final de la ola:** nombrar a PostHog y a Polar y describir el canal recordado. Esos textos deben publicarse junto con las funciones que describen, no antes.

### Cierre

- **Pruebas (worktree limpio):** `tsc --noEmit` PASS; `vitest run` sobre las 11 suites que tocan Settings, la landing o la página legal: 61/61 PASS, con una prueba nueva de los enlaces.
- **Revisión de limpieza:**
  - `SettingsPanel.tsx` baja de 706 a 651 líneas; no queda ninguna referencia a los textos borrados.
  - No hay más menciones a entrar con Google en `src/`.
  - `npx knip` no señala nada en los archivos tocados.
- **Sin verificar:** navegador real y producción.

## O1-1 y O1-3 (primera parte) — PostHog: embudo de entrada y errores

**Rama:** `local/ola1-20261205` · **Base:** `d7cb77a`

### Diseño (antes de implementar)

- **Pieza nueva única:** `src/features/analytics/analytics.ts`. Expone `track`, `identifyAccount`, `forgetAccount` y `reportError`. Carga `posthog-js` de forma diferida y solo en producción (`beatgaler.com`); en desarrollo y en pruebas no carga nada ni envía nada.
- **Configuración (T15):** `persistence: 'memory'` y todas las capturas automáticas desactivadas de forma explícita. Sin carga de scripts externos.
- **Eventos de esta parte:** `landing_viewed` (con UTM y dominio de procedencia), `create_gallery_clicked`, `login_clicked`, `signup_started`, `signup_completed`, `login_completed`, `beat_added`.
- **Identidad:** al confirmarse la cuenta se llama a `identifyAccount(id)`. Solo viaja el identificador de la cuenta; nunca correo, nombre de usuario ni nombres de beats.
- **Errores (O1-3):** la pantalla de error y los errores no capturados llaman a `reportError`. La pantalla deja de decir «BeatVault crashed».
- **Navegación sin recarga:** los botones «Create Galer» y «Log in» de la landing pasan por `src/app/inAppNavigation.ts`. Sin esto, el visitante anónimo y la cuenta nueva no quedan enlazados (T15).
- **Toca:** `LandingPage.tsx` (solo comportamiento, sin cambio visual), `AuthExperienceGate.tsx` (solo llamadas de medición), `catalogImportSession.ts` y `useCatalogGalleryScope.ts` (puerto `onImported`), `main.tsx`, `package.json`.
- **No toca todavía:** `beat_limit_reached`, `plans_viewed` y `checkout_started`. Se añaden con O1-5 a O1-7, que reescriben esos caminos; así no se toca Settings dos veces.
- **Borra:** nada.
- **Región:** la primera clave recibida era de Estados Unidos. El propietario creó un proyecto en la UE el 2026-12-05 y el código usa su clave y `eu.i.posthog.com` (comprobado contra el servicio: la UE acepta la clave y Estados Unidos la rechaza).

### Cierre

- **Archivos nuevos:** `src/features/analytics/analytics.ts`, `src/app/inAppNavigation.ts`, `tests/component-dom/analytics.test.ts`.
- **Archivos tocados:** `LandingPage.tsx`, `AuthExperienceGate.tsx`, `catalogImportSession.ts`, `useCatalogGalleryScope.ts`, `main.tsx`, `package.json` (dependencia `posthog-js` 1.457.11) y la prueba de importación.
- **Pruebas (worktree limpio, sin servicios reales):**
  - `tsc --noEmit`: PASS.
  - `vitest run tests/component-dom tests/integration`: 142 suites, 975 PASS, 1 omitida (ya lo estaba). 9 pruebas nuevas de medición y navegación, y 2 comprobaciones nuevas en la importación.
  - `node scripts/run-unit-tests.mjs`: PASS.
  - Compilación de producción: PASS. La biblioteca queda en un archivo aparte que se pide después de pintar la página (404 kB, 137 kB comprimido); la entrada no crece por ella.
- **Revisión de limpieza:**
  - Retiradas cuatro reexportaciones sin uso de `useCatalogGalleryScope.ts` y tres `export` innecesarios (`IMPORT_NO_FILE_NOTICE`, `BULK_TAGS_MODE_NOTICE`, `SEARCH_DEBOUNCE_MS`) y el de `CatalogTagRename`. Dos pruebas importan ahora `importFailureMessage` de su módulo real.
  - `npx knip` no señala nada en los archivos nuevos ni en los tocados, salvo un aviso sobre el tipo `React` en `useCatalogGalleryScope.ts` anterior a esta tarea y sin relación con ella.
- **Sin verificar:**
  - Que los eventos lleguen a PostHog: la medición solo se enciende en `beatgaler.com`, así que se comprueba tras publicar.
  - Navegador real.
- **Observación:** esta versión de `posthog-js` no ofrece una variante ligera. Si el peso en móvil resulta un problema, la alternativa es enviar los eventos directamente a su API sin la biblioteca.
- **Falta de O1-1 a O1-3:** eventos de límite, planes y pago (con O1-5 a O1-7), y la compra desde el servidor (O1-2).

## O1-5, O1-6, O1-7 y O1-11 — Una pantalla de planes, pago encima de la página y menú de perfil

**Rama:** `local/ola1-20261205` · **Base:** `2b0570d`

### Diseño (antes de implementar)

- **Módulo único de compra:** `src/features/billing/`.
  - `usePlans.ts`: plan actual, catálogo de planes y disponibilidad del portal. Lo crea la galería una sola vez y se lo pasa a Settings; deja de haber dos copias del plan.
  - `checkout.ts`: abre el pago de Polar encima de la página con la pieza oficial `@polar-sh/checkout/embed` (4 kB, carga diferida). Si no carga en 15 s o la dirección no es de Polar, redirige como hasta ahora. También resuelve la vuelta del pago por redirección (`?billing=`), que antes solo se atendía con Settings abierto (T8).
  - `PlansView.tsx`: la pantalla de planes, extraída de `SettingsPanel`. Es la sección «Plan» de Settings; no existe una segunda pantalla.
  - `billingPresentation.ts` y `billingPortal.ts` se mueven aquí desde `src/components/`.
- **Entradas a la pantalla (O1-7):** menú de perfil («Upgrade», solo si el plan no es el superior), límite de beats, bloqueo de PROJECT, vuelta del pago y la sección de Settings. Todas abren Settings en la sección «Plan».
- **Límite de beats (O1-5, D1):** al rechazar el servidor la importación por cupo se abre la pantalla de planes con el motivo y, si la papelera tiene beats, el botón «Empty trash» (reutiliza el vaciado existente de Settings). La revisión del beat sigue abierta debajo con el archivo en memoria. Al activarse un plan o vaciarse la papelera, la importación se reintenta sola.
- **Bloqueo de PROJECT:** se comprueba antes de subir nada, con el plan que la galería ya conoce. Si el plan no incluye PROJECT se abren los planes. Si el plan aún no se conoce, decide el servidor como hasta ahora.
- **Pago (O1-6):** el servidor añade `embed_origin` (el origen de la Web ya validado) al crear la sesión. Tras el pago, la Web consulta el plan hasta que el servidor lo confirma (el acceso lo sigue concediendo el webhook) y lo muestra sin pulsar nada. Cerrar el pago devuelve a los planes.
- **Eventos (O1-1):** `beat_limit_reached`, `plans_viewed` (con el origen) y `checkout_started` (con el plan).
- **Menú de perfil (O1-11):** «Help & feedback» abre un correo a `support@beatgaler.com`.
- **La caja de beat pendiente (T1) pasa a O2-1:** con el pago encima de la página no hay recarga y el archivo no se pierde. La caja solo hace falta para el invitado.
- **Desviación consciente:** el botón Upgrade «visible junto al perfil» no se añade a la barra superior. Esa barra es un lienzo WebGL con lentes calculadas; una lente nueva es un trabajo de diseño que corresponde a Studio (O2-6). En esta ola Upgrade va en el menú de perfil.
- **Sustituye y borra:** todo el estado y el pintado de planes de `SettingsPanel`, su lectura de `?billing=` y su redirección de pago.

### Cierre

- **Archivos nuevos:** `src/features/billing/checkout.ts`, `usePlans.ts`, `PlansView.tsx`; pruebas `billingCheckout.test.ts`, `galleryPlansEntry.behavior.test.tsx` y el montaje compartido `settingsHost.tsx`.
- **Movidos:** `billingPresentation.ts` y `billingPortal.ts` a `src/features/billing/`.
- **Cambio respecto al diseño:** la compra y la confirmación del pago viven en `usePlans` (estado de la galería), no en la pantalla. Cerrar Settings con el pago abierto ya no corta la confirmación.
- **Corrección incluida:** si el servidor ya había cerrado una petición de compra recordada (caducada o completada), la Web quedaba sin poder abrir el pago hasta borrar los datos del navegador. Ahora olvida ese identificador y pide una sesión nueva.
- **Servidor:** `billing-polar-sandbox.js` envía `embed_origin` al crear la sesión.
- **Dependencia:** `@polar-sh/checkout` 0.6.0. Solo se empaqueta su entrada `embed` (4,3 kB, archivo aparte que se pide al pulsar «Choose plan»). El instalador añade al archivo de bloqueo sus dependencias de Stripe y `date-fns`, que no llegan al paquete del navegador.
- **Pruebas (worktree limpio, sin servicios reales):**
  - `tsc --noEmit`: PASS.
  - `vitest run tests/component-dom tests/integration`: 144 suites, 999 PASS, 1 omitida (ya lo estaba). 24 pruebas nuevas de comportamiento.
  - `node scripts/run-cloud-tests.mjs`: 163/163 PASS.
  - `npm run test:node`, `test:regressions:v1` y `test:unit:ts`: PASS.
  - Compilación de producción: PASS.
- **Revisión de limpieza:**
  - `SettingsPanel.tsx` baja de 651 a 559 líneas: sin estado de planes, sin lectura de `?billing=` y sin redirección de pago propia.
  - Retiradas cinco exportaciones sin uso: `planName`, `formatProjectBytes`, `BillingReturn`, el `export default` duplicado de `CatalogAppShell` y el `export type { React }` de `useCatalogGalleryScope` (este último venía de antes).
  - `npx knip` no señala nada en los archivos nuevos ni en los tocados.
  - No queda ninguna referencia a `src/components/billing*`.
- **Sin verificar:**
  - El pago real encima de la página (sandbox de Polar): 3DS, móvil y que Polar acepte el dominio. Todo lo anterior está probado con dobles.
  - Navegador real y producción.
- **Pendiente:** la compra registrada desde el servidor (O1-2) y el aspecto final de la pantalla (O2-6).

## O1-12 — Interfaz solo en inglés

Rama `local/ola1-20261205`.

### Diseño (antes de implementar)

- **Alcance:** todo texto que el usuario puede ver o que lee un lector de pantalla en `src/` (avisos, errores, etiquetas y títulos). El servidor ya responde en inglés. Los comentarios y los nombres de las pruebas siguen en español.
- **Sin sistema de traducciones:** hay un solo idioma (T11). Cada mensaje sigue junto al comportamiento que describe.
- **Problema encontrado:** el tono de un aviso (éxito, error, progreso o información) se deduce hoy del texto con tres expresiones regulares en español (`FloatingNotice.tsx`). Traducir un mensaje cambiaría en silencio cuánto dura en pantalla y cómo se anuncia, y la importación decide con ese tono si un aviso tapa a otro.
- **Solución:** el aviso lleva su tono. Tipo `Notice { tone, text }` y cuatro constructores en `src/lib/notice.ts`. Quien publica el aviso dice el tono. `FloatingNotice` deja de deducirlo.
- **Orden de trabajo:**
  1. Tono explícito con los textos aún en español y un guardia temporal que compara cada tono con el que deducían las expresiones regulares. Toda diferencia se revisa una a una.
  2. Traducción de los textos y de las pruebas que los comprueban. Se retira el guardia.
- **Sustituye y borra:** `noticeTone` y sus tres expresiones regulares; los textos repetidos del estado de la biblioteca (`catalogComposition.ts` y `CatalogVirtualGallery.tsx`), que quedan en un solo sitio.

### Cierre

- **Archivo nuevo:** `src/lib/notice.ts` (tipo `Notice` y constructores `successNotice`, `errorNotice`, `progressNotice`, `infoNotice`).
- **Avisos con tono propio:** importación, edición, selección y lotes, descargas, reproducción y navegación publican `Notice`. `FloatingNotice` ya no deduce nada del texto y pinta directamente el aviso recibido (sin copia interna).
- **Comprobación del paso 1:** con los textos aún en español, el guardia temporal recorrió toda la batería. Solo hubo diferencias en un sentido: errores reales que antes se mostraban como información y desaparecían a los 6 s (por ejemplo «Could not reach BeatGaler Cloud», operación bloqueada, archivo de importación no encontrado) y descargas terminadas que no contaban como éxito. Ahora son error y éxito. Ningún aviso pasó de error a otro tono. El guardia se retiró.
- **Otros cambios de tono decididos:** un lote a medias (parcial o cancelado) es un error; antes contaba como éxito por contener «confirmados». Al reanudar subidas tras recargar: todo completado es éxito, algo sin terminar es error, solo pendientes es información.
- **Traducción:** unos 110 textos en 30 archivos de `src/`. Las comillas «…» pasan a "…".
- **Etiqueta de las operaciones recordadas:** guardaba «Importar «X»» y luego se le quitaba el verbo con una expresión regular. Ahora guarda solo el nombre del beat.
- **Retirado:**
  - `noticeTone` y sus tres expresiones regulares.
  - La rama «modo de tags no soportado» de la edición en lote (los tipos ya la hacían imposible) y su prueba.
  - La propiedad `statusCopy` de `CatalogVirtualGallery`, que nadie pasaba.
  - Los textos repetidos del estado de la biblioteca: quedan en `LIBRARY_BLOCKED_COPY` (`catalogComposition.ts`).
  - 21 exportaciones que solo se usaban dentro de su archivo y dos `export default` duplicados (`FloatingNotice`, `CatalogVirtualGallery`).
- **Pruebas (worktree limpio, sin servicios reales):**
  - `tsc --noEmit`: PASS.
  - `vitest run tests/component-dom tests/integration`: 144 suites, 997 PASS, 1 omitida (ya lo estaba). Dos pruebas menos: la de `noticeTone` y la de la rama retirada. Las pruebas de avisos comprueban ahora el tono además del texto.
  - `npm run test:node` (88/88), `test:regressions:v1` y `test:unit:ts`: PASS.
  - Compilación de producción: PASS.
- **Revisión de limpieza:** búsqueda de texto en español en literales y JSX de `src/`: 0 resultados. Sin referencias a lo retirado.
- **Queda fuera:**
  - El andamiaje de demostración de `StudioToolbarCandidate` (controles de fondo y texto de ayuda, ocultos en la galería) se tradujo pero sigue ahí. Retirarlo toca la barra WebGL y va con O2-6.
  - `knip` sigue señalando exportaciones sobrantes en otros archivos del catálogo que esta tarea no modificó en su comportamiento (por ejemplo las constantes `BG_*` de `catalogNavigation.ts`). Pasan a la limpieza continua.
- **Sin verificar:** navegador real.

## O1-2 — La compra se cuenta desde el servidor

Rama `local/ola1-20261205`.

### Diseño (antes de implementar)

- **Dónde:** el trabajador que procesa la bandeja duradera de webhooks (`billing-lifecycle-runtime.js`) ya recibe cada evento una sola vez, cuando queda `PROCESSED`. Ahí se añade un aviso opcional `onProcessed`. Un webhook repetido no vuelve a procesarse, así que no vuelve a avisar.
- **Pieza nueva:** `cloud-server/billing-purchase-analytics.js`. Convierte un `order.paid` procesado en el evento `purchase_completed` y lo envía a PostHog (UE) por HTTPS, sin biblioteca.
- **Qué viaja:** identificador de la cuenta (el mismo que usa la Web, para unir el embudo), plan, motivo del cobro (alta o renovación) y entorno de Polar. Nada más: ni correo, ni importe, ni datos del cliente de Polar.
- **Identificador fijo (T16):** derivado del pedido y de su fecha. PostHog no documenta la deduplicación entre envíos para este punto de entrada; la garantía real sigue siendo la bandeja.
- **Nunca estorba al cobro:** el envío ocurre después de confirmar la transacción, fuera de ella, con límite de 5 s, sin reintentos y sin propagar errores. Si falla, se pierde ese evento de medición y el acceso del usuario no cambia.
- **Solo en producción:** se enciende con `BEATGALER_DEPLOYMENT_ENV=production`. En pruebas, CI y laboratorio no hay red.
- **Clave pública:** la misma `phc_` de la Web, como constante (la Web y el Cloud no comparten módulos).
- **Borra:** nada.

### Cierre

- **Archivos nuevos:** `cloud-server/billing-purchase-analytics.js` y su prueba `cloud-server/tests/billing-purchase-analytics.test.cjs`.
- **Tocados:** `billing-lifecycle-runtime.js` (aviso `onProcessed`), `server.js` (conexión) y `docs/operations/DEPLOY-AWS.md` (una línea sobre la salida a `eu.i.posthog.com`).
- **Punto de entrada de PostHog:** `POST https://eu.i.posthog.com/i/v0/e/` con `api_key`, `event`, `distinct_id`, `timestamp`, `properties` y `uuid`. Los cinco primeros están documentados; `uuid` no aparece en la documentación de este punto de entrada, así que no se cuenta con que PostHog deduplique. La garantía contra duplicados es la bandeja.
- **Pruebas (worktree limpio, sin red):**
  - 6 pruebas nuevas de comportamiento: un pedido pagado y procesado produce un solo evento sin datos personales; el identificador es fijo por pedido y fecha; lo que no es una compra confirmada no envía nada; fuera de producción no sale nada; un fallo del servicio se anota y no se propaga; el trabajador avisa una vez por evento y un webhook repetido no vuelve a avisar.
  - `node scripts/run-cloud-tests.mjs`: 164/164 PASS.
  - `npm run test:regressions:v1` y `npm run test:node` (88/88): PASS.
- **Revisión de limpieza:** nada sustituido ni duplicado; el módulo nuevo exporta solo lo que usan `server.js` y su prueba.
- **Sin verificar:** que el evento llegue a PostHog. Se comprueba en la publicación de la ola 1 con una compra de prueba (junto con el pago encima de la página).
- **Límite conocido:** si el servidor se detiene entre confirmar el pago y enviar el evento, ese evento de medición se pierde. El acceso del usuario no depende de él.

## O1-10 (segunda parte) — Los textos legales nombran a PostHog y a Polar

Rama `local/ola1-20261205`.

### Diseño (antes de implementar)

- **Toca:** solo `src/features/design/LANDING/LegalPage.tsx` (texto) y la prueba de la página legal.
- **Privacidad:** apartado nuevo de medición (PostHog en la UE, sin cookies, qué eventos y qué no viaja nunca; la IP llega con cada petición y PostHog puede deducir país y ciudad). El apartado de pagos nombra a Polar como vendedor oficial: los datos de tarjeta van a Polar y BeatGaler solo recibe el estado del pedido. Fecha: 5 de diciembre de 2026.
- **Términos:** los pagos nombran a Polar.
- **Comprobado en la documentación (2026-12-05):** Polar se declara vendedor oficial («Merchant of Record») y recauda impuestos. PostHog recibe la IP con cada evento y enriquece la ubicación aunque la IP se descarte al guardar.
- **No se añade todavía:** el canal de YouTube recordado. Se publica con la función (P-6).
- **Borra:** las dos frases genéricas sobre «proveedores de pago» que sustituye.

### Cierre

- **Tocados:** `LegalPage.tsx` (texto y fecha única, 5 de diciembre de 2026) y `tests/component-dom/webExperience.test.tsx`.
- **Pruebas (worktree limpio):** `tsc --noEmit` PASS; las 3 suites que cubren la página legal, Settings y la barra: 31/31 PASS. La prueba comprueba ahora que cada página nombra a sus proveedores y que no quedan las frases genéricas. `test:regressions:v1`: PASS.
- **Revisión de limpieza:** solo texto; nada sin uso.
- **Recomendación para el propietario (no hecha):** la política no nombra dónde se guardan los archivos (Telegram) ni el alojamiento (AWS). Conviene nombrarlos igual que a Polar y a PostHog.
- **Pendiente de O1-10:** el canal de YouTube recordado, con P-6.
- **Sin verificar:** navegador real.

## O1-9 — Revisión de la aplicación en tamaño de teléfono

Rama `local/ola1-20261205`.

### Diseño (antes de ejecutar)

- **Qué es:** una revisión, no una reparación. Entrega una lista de fallos ordenada por gravedad, con capturas. Las reparaciones son O2-5.
- **Cómo:** la aplicación completa en local con `scripts/prueba-manual.cjs` (correo, X, Telegram y cobro falsos; base PostgreSQL de usar y tirar) y Chrome emulando un teléfono de 390×844 con pantalla táctil.
- **Añade:** `scripts/prueba-manual/sonda-movil.mjs`, la sonda que recorre las pantallas y guarda las capturas fuera del repositorio. Se conserva porque O2-5 la repite para comprobar cada reparación.
- **Tres fuentes, etiquetadas por separado:** (1) lo que se ve en las capturas emuladas (tamaños, recortes, desbordes, cosas inalcanzables sin ratón); (2) lo que se comprueba leyendo el código con la guía `mobile-native` (altura de pantalla, zoom al escribir, estados de ratón, zonas seguras); (3) lo que solo puede confirmar un teléfono real.
- **Límite:** no hay teléfono real. La emulación no reproduce el teclado, la barra del navegador ni el tacto. La lista lo dice en cada punto.
- **No toca:** código de la aplicación.

### Cierre

- **Entregado:** [O1-9-MOVIL.md](O1-9-MOVIL.md) (19 fallos: 3 que impiden usar la aplicación, 7 graves, 9 medios o menores, más la lista de lo que solo confirma un teléfono real) y una página privada para el propietario con las capturas principales (artefacto «Fallos en el teléfono»). Capturas completas en `BeatGaler-plan-backups/o1-9-movil-20261205/`.
- **Lo más grave:** el registro con correo no se puede terminar en la altura real de un teléfono (el botón queda fuera y la página no se desliza); Ajustes y Planes salen partidos.
- **Tamaños revisados:** 390×664, 390×844, 360×640 y 844×390, con Chrome 152 emulando pantalla táctil. Servicios falsos y base desechable; nada real.
- **Archivos:** `scripts/prueba-manual/sonda-movil.mjs` (nuevo), `docs/operations/PRUEBA-MANUAL.md` (cómo lanzarla), `O1-9-MOVIL.md`.
- **Hallazgo aparte, corregido:** `scripts/prueba-manual.cjs` fallaba al arrancar con WSL apagado (`ECONNREFUSED 127.0.0.1:54329`): el puerto de la base tarda unos segundos en verse desde Windows y el script no esperaba. Ahora espera hasta 30 s (`waitListening`) y, si no llega, se niega con un mensaje claro. Prueba de comportamiento nueva en `cloud-server/tests/prueba-manual.test.cjs` (7/7 PASS) y arranque en frío comprobado a mano: llega a «Abre la app» y para limpio.
- **Otro hallazgo, sin corregir:** `scripts/catalog-lab/lab.cjs` ya no arranca con el código actual (el Cloud exige `BEATGALER_SIGNUP_PEPPER`). Queda para la limpieza continua (C-4): repararlo o retirarlo junto con las sondas que dependen de él.
- **Revisión de limpieza:** la sonda no duplica nada (reutiliza `localChromeOptions` y `sleep` de `catalog-lab/browser-common.mjs`); `waitListening` solo lo usan el script y su prueba. Sin cambios en `src/`.
- **Sin verificar:** teléfono real. La lista lo marca punto por punto.

## P-1 — El Publisher vuelve al código actual, solo en desarrollo

Rama `local/ola1-20261205` · Origen: `local/youtube-publisher@3d7cce9` (rama archivada).

### Diseño (antes de implementar)

- **Desvío respecto al plan, a propósito:** no se recupera `UploadModal.tsx`. Son 2172 líneas más cuatro módulos que `main` borró con la aplicación de escritorio, y P-4 lo sustituye entero por PublisherV3. Recuperarlo sería traer unas 3000 líneas para borrarlas. Se recupera la **lógica** y se añade un panel mínimo de desarrollo para un beat. El criterio de aceptación no cambia: el flujo actual (lento) funciona en desarrollo con la galería PostgreSQL.
- **Módulos nuevos en `src/features/publishing/`**, uno por responsabilidad (lo que pide P-4):
  - `publisherSwitch.ts`: el interruptor. Encendido solo en un build de desarrollo y con `VITE_PUBLISHER_DEV=true`.
  - `youtubeAccess.ts`: conectar, leer el canal y revocar (de `webYouTubeOAuth.ts`). El permiso vive solo en la memoria del navegador.
  - `realtimeVideoEngine.ts`: el motor actual, que graba en tiempo real (de `renderWebBeatVideo`). Es la referencia del benchmark P-2.
  - `youtubeUpload.ts`: la subida directa a Google (de `uploadWebBeatVideo`).
  - `publisherSources.ts`: saca del catálogo el audio y la portada del beat.
  - `publishSession.ts`: el estado de una publicación, sin interfaz: generar, conectar, publicar, cancelar. Si la subida falla, el vídeo generado se conserva.
  - `PublisherDevPanel.tsx`: la presentación mínima. Se carga solo con el interruptor encendido.
- **Entrada:** «Upload to YouTube» en el menú de la tarjeta, visible solo con el interruptor. `BeatCard` recibe un permiso opcional; sin él no cambia nada.
- **Reglas que se respetan:** nada se sube antes de pulsar publicar; el permiso de Google no llega a los servidores de BeatGaler; las peticiones a Google no llevan la sesión ni el CSRF de BeatGaler (comprobado en `webFetchBoundary` y `webCsrfFetchCoordinator`).
- **Borra:** los tipos antiguos de subida de `src/types/index.ts`, que ya no usa nadie (`UploadMode`, `VisualType`, `Visibility`, `UploadTemplate`, `BeatUploadJob`, `YouTubeChannel`, `YouTubeUploadPayload`, `YouTubeUploadResult`). Cada módulo nuevo declara lo suyo.
- **No cambia:** la capacidad `youtubePublishing` sigue apagada y producción no incluye el Publisher.
- **Pruebas:** comportamiento con dobles para acceso, subida, origen de archivos y estado de la publicación. La generación del vídeo necesita un navegador real: se comprueba con una sonda sobre la prueba manual.
- **No se puede probar aquí:** Google real (hace falta el identificador de cliente y permiso del propietario).

### Cierre (2026-12-05)

- **Hecho:** el Publisher funciona en desarrollo sobre la galería PostgreSQL. Desde el menú de la tarjeta se abre un panel que genera el vídeo del beat con su portada (o con una imagen elegida), lo enseña, conecta el canal y publica.
- **Ajustes al diseño durante la implementación:**
  - El motor recibe la imagen como archivo y crea él mismo lo que necesita para grabar. Así el estado de la publicación lo llama sin adaptadores.
  - Conectar carga por sí mismo el servicio de Google. El panel lo precarga al abrirse para que el navegador no bloquee la ventana de Google.
  - `BeatCard` no recibe un permiso aparte: la entrada «Upload to YouTube» aparece cuando se le da la acción (`onUpload` pasa a ser opcional). Antes dependía de un permiso de la aplicación de escritorio.
- **Herramienta de prueba:** `scripts/prueba-manual.cjs` acepta `--publisher` (enciende el Publisher) y `--cliente-google <id>` (lo conecta al Google real). Sonda nueva `scripts/prueba-manual/sonda-publisher.mjs`, que servirá de base al benchmark P-2. Documentado en `docs/operations/PRUEBA-MANUAL.md`.
- **Comprobado en un Chrome real** (sin ventana) sobre la prueba manual con servicios falsos:
  - Beat con portada propia: vídeo de 1280×720 generado en 8 s para un audio de 8 s.
  - Beat sin portada: el panel pide una imagen; con ella genera igual.
  - Sin canal conectado, «Publish» está apagado. Sin cliente de Google, conectar se niega y no carga nada de Google.
- **Producción:** un build de producción con `VITE_PUBLISHER_DEV=true` no contiene el Publisher (ni la dirección de subida de Google, ni su servicio de acceso, ni los textos del panel).
- **Pruebas:** 26 nuevas de comportamiento (`publishSession.test.ts`, `publisherGoogle.test.tsx`) y una más en `catalogBeatCardsProps.test.tsx`. Resultado: tipos sin errores; Web 146 archivos, 1024 pruebas PASS; Cloud 164/164 PASS; `test:node` 88/88; `test:regressions:v1` PASS; `test:unit:ts` PASS; `prueba-manual.test.cjs` 7/7.
- **Revisión de limpieza:** búsqueda de usos y `knip` sobre lo tocado. Retirados tres `export` que nadie más usaba. Borrados los ocho tipos antiguos de subida. Lo demás que `knip` señala en `src/types/index.ts` ya estaba antes y queda para C-1.
- **Archivos:** `src/features/publishing/` (7 nuevos), `BeatCard.tsx`, `CatalogBeatCards.tsx`, `CatalogAppShell.tsx`, `src/types/index.ts`, `scripts/prueba-manual.cjs`, `scripts/prueba-manual/sonda-publisher.mjs`, `docs/operations/PRUEBA-MANUAL.md` y las pruebas.
- **Sin verificar:** Google real. Ni la ventana de permisos, ni la lectura del canal, ni la subida se han probado contra Google: hace falta el identificador de cliente y el visto bueno del propietario. Las pruebas de esa parte usan un Google de mentira.
- **Límites conocidos del flujo actual** (los resuelven P-3 y P-5): generar tarda lo que dura el beat y exige la pestaña visible; solo Chrome o Edge; la subida va en un único envío, sin reanudar.

## P-2 — Benchmark del Publisher

Rama `local/ola1-20261205`.

### Diseño (antes de implementar)

- **Qué se entrega:** una medición que cualquiera puede repetir con una orden, y una tabla de tiempos por etapa guardada en el repositorio (`P-2-BENCHMARK.md`).
- **Dónde vive:** `scripts/publisher-bench/`. Es una herramienta, no parte de la aplicación: no se publica con ella.
  - `bench.mjs`: prepara los archivos de prueba, abre la página de medición en un navegador real y escribe los resultados.
  - `bench.html` y `benchPage.ts`: la página que ejecuta cada motor y mide sus etapas.
  - `candidateEngine.ts`: el motor candidato (WebCodecs + MP4). Es un prototipo para medir. Si gana, P-3 lo convierte en el motor del producto dentro de `src/features/publishing/` y borra el prototipo.
- **Motor actual:** se mide el de verdad, `realtimeVideoEngine.ts`, sin copiarlo.
- **Motor candidato:** imagen fija a 1920×1080 codificada en H.264 con muy pocos fotogramas (1 por segundo), y el audio de dos formas: recodificado a AAC, y copiado tal cual cuando el original es MP3. Empaquetado en MP4.
- **Dependencia nueva, solo de desarrollo:** `mediabunny` (escribe MP4 en el navegador; licencia MPL-2.0; sin dependencias de ejecución). Se elige en vez de escribir un empaquetador propio: es la pieza con más riesgo de errores sutiles. Si P-3 confirma el motor, pasa a dependencia del producto.
- **Archivos de prueba:** se generan con `ffmpeg` fuera del repositorio (audio de 1, 3 y 6 minutos en MP3 y WAV; imágenes de 1000, 3000 y 6000 píxeles de lado). Cada vídeo resultante se comprueba con `ffprobe` (duración, medidas, pistas).
- **Qué se mide:** lectura de la imagen, decodificación del audio, fotogramas y codificación, empaquetado, total, tamaño del resultado, memoria máxima y fluidez de la página mientras genera (mayor parón entre fotogramas de pantalla). También 5 vídeos seguidos y un equipo modesto simulado (procesador frenado 4 veces).
- **Lo que este equipo no permite medir, y queda escrito como pendiente:** Edge, Firefox y Safari (solo hay Chrome instalado); un equipo modesto de verdad; la subida y el procesamiento de YouTube (hace falta el Google real); la descarga del beat desde Telegram real.
- **Reglas:** nada real. La página se sirve en local y no sale a Internet.

### Cierre (2026-12-05)

- **Entregado:** [P-2-BENCHMARK.md](P-2-BENCHMARK.md) con la conclusión, lo aprendido para P-3, lo pendiente y las tablas por etapa. Herramienta en `scripts/publisher-bench/` (`bench.mjs`, `bench.html`, `benchPage.ts`, `candidateEngine.ts`).
- **Resultado:** un beat de 6 minutos tarda 362 s con el motor actual y entre 2,9 y 7,5 s con el candidato, según el ajuste. Se elige el candidato (T13).
- **Hallazgo principal para P-3:** el codificador de la tarjeta gráfica, que Chrome elige por defecto aquí, tarda el doble que el de software y deja archivos más grandes. Hay que pedir el de software y pocos fotogramas.
- **Medido:** Chrome 152 sin ventana en un Athlon 3000G. 36 casos en la pasada completa; todos los vídeos comprobados con `ffprobe` y reproducidos enteros con `ffmpeg`.
- **Cambio respecto al diseño:** se añadió `--filtro <texto>` para repetir un solo caso, y una fila de referencia con la página en reposo, necesaria para interpretar la fluidez.
- **Dependencia nueva de desarrollo:** `mediabunny` 1.66.5 (`package.json` y `package-lock.json`).
- **Comprobaciones:** tipos de la aplicación sin errores; `test:node` 88/88. Los dos archivos TypeScript de la herramienta quedan fuera de `tsconfig.json` (solo incluye `src`); se comprobaron aparte con `tsc --noEmit` y sin errores.
- **Revisión de limpieza:** `knip` marca como «sin uso» los archivos de la herramienta y `mediabunny`, igual que al resto de `scripts/`: no los conoce como puntos de entrada. No hay código duplicado: la página usa el motor actual real, no una copia.
- **Sin verificar:** todo lo de la tabla «Lo que no se pudo medir aquí» del documento. Lo más importante es que YouTube acepte estos vídeos (S7): depende del Google real.

## P-3 — Motor nuevo de imagen fija

Rama `local/ola1-20261205`.

### Diseño (antes de implementar)

- **Qué cambia para quien publica:** generar el vídeo pasa de tardar lo que dura el beat a tardar unos segundos, sale a 1080p y no exige dejar la pestaña a la vista.
- **Un solo motor.** `stillVideoEngine.ts` sustituye a `realtimeVideoEngine.ts`, que se borra. No queda motor de reserva: donde el navegador no pueda codificar vídeo, el Publisher lo dice y no genera. Mantener dos motores sería el doble de código para un caso que el plan no pide.
- **Piezas, en `src/features/publishing/`:**
  - `stillVideoEngine.ts`: lo que usa el resto de la aplicación. Misma forma que el motor anterior (audio, imagen, cancelación, progreso → vídeo), así `publishSession` no cambia. Arranca el trabajo en segundo plano, reenvía el progreso y lo detiene al cancelar.
  - `stillVideoWorker.ts`: el trabajo en sí, fuera del hilo principal. Dibuja la portada en 1920×1080, la codifica en H.264 a 1 fotograma por segundo con el codificador por software, decodifica el audio por trozos y lo codifica en AAC, y empaqueta en MP4.
- **Decisiones que salen del benchmark P-2:** codificador por software; 1 fotograma por segundo; el audio se decodifica y codifica por trozos para no tener el beat entero descomprimido en memoria.
- **Audio siempre en AAC, por ahora.** Copiar el MP3 tal cual ahorraría 1–2 segundos, pero nadie ha comprobado que YouTube lo procese bien (S7). H.264 con AAC en MP4 es el formato que YouTube recomienda. La copia directa se añade cuando S7 esté comprobada; no se deja código apagado esperando.
- **Calidad de la imagen:** se elige con una medida, no a ojo. La herramienta de medición compara un fotograma del vídeo con la portada dibujada y da un índice de parecido (SSIM).
- **Dependencia:** `mediabunny` pasa de dependencia de desarrollo a dependencia del producto.
- **Borra:** `realtimeVideoEngine.ts` y el prototipo `scripts/publisher-bench/candidateEngine.ts`. La herramienta de medición pasa a medir el motor del producto y pierde los casos del motor antiguo; sus cifras quedan en `P-2-BENCHMARK.md`.
- **Pruebas:** el arranque, el progreso, la cancelación y los errores del motor, con un trabajo en segundo plano de mentira. La codificación necesita un navegador real: se comprueba con la sonda del Publisher y con la herramienta de medición, incluida la pestaña en segundo plano y la fluidez de la página.
- **No cambia:** el Publisher sigue solo en desarrollo; producción no lo incluye.

### Cierre (2026-12-05)

- **Entregado:** `stillVideoEngine.ts` y `stillVideoWorker.ts` en `src/features/publishing/`. Resultados y tabla en [P-3-MOTOR.md](P-3-MOTOR.md).
- **Resultado frente a los criterios del plan:** un beat de 6 minutos se genera en 4,9–6,3 s (antes, 362 s); con la pestaña oculta todo el tiempo, en 6,1 s; el mayor parón de la página mientras genera es de 18–36 ms, y en reposo de 18 ms.
- **Borrado:** `realtimeVideoEngine.ts` y `scripts/publisher-bench/candidateEngine.ts`. La herramienta de medición (`bench.mjs`, `benchPage.ts`) se reescribió para medir solo el motor del producto.
- **Cambios respecto al diseño:**
  - El parecido de la imagen se mide con PSNR sobre el brillo, usando `ffmpeg` fuera de la página, y no con SSIM dentro de ella. La medida dentro de la página mezclaba la pérdida normal de color del vídeo y daba cifras engañosas.
  - `CatalogAppShell.tsx` repite la comprobación de «build de desarrollo» junto a la carga del panel. Sin eso, el build de producción dejaba suelto el archivo del trabajo en segundo plano (566 KB que nadie cargaba).
  - `vite.config.ts` declara `mediabunny` para el servidor de desarrollo. Sin eso, la primera generación tras arrancar recargaba la página.
- **Arreglo encontrado por el camino:** las imágenes de ejemplo de la prueba manual y de su sonda eran archivos PNG dañados. El motor anterior los toleraba; el nuevo responde «The image could not be read». Ahora se generan válidas con `scripts/prueba-manual/png.cjs`.
- **Dependencia:** `mediabunny` 1.66.5 pasa a dependencia del producto. No entra en producción mientras el Publisher sea solo de desarrollo.
- **Comprobaciones:** tipos sin errores (aplicación y herramienta de medición); pruebas de componentes e integración 147 archivos, 1029 pruebas; Cloud 164/164; `test:node` 88/88; unitarias y guardas V1 en verde; prueba manual 7/7. Sonda del Publisher en Chrome real, desde caché vacía: con portada propia y con imagen elegida, vídeo de 1920×1080. Medición completa: 22 casos, todos los vídeos correctos según `ffprobe` y reproducidos enteros con `ffmpeg`.
- **Producción:** build con el interruptor puesto a propósito: ni panel, ni trabajo en segundo plano, ni `mediabunny` en el resultado.
- **Revisión de limpieza:** sin referencias al motor borrado fuera de este historial. `knip` solo marca los archivos de `scripts/`, que no conoce como puntos de entrada.
- **Sin verificar:** que YouTube procese bien estos vídeos (S7); Edge, Firefox y Safari (S6); un equipo más modesto; beats de más de 6 minutos.

## P-8 — Renderización anticipada

**Cierre (2026-12-05): descartada**, por la regla del plan. El beat más largo medido (6 minutos) se genera en unos 6 segundos, por debajo del umbral de 10. No se escribe código. Se reabre solo si los fondos de vídeo en loop (P-9) cambian estos tiempos.

## P-5 — Subida reanudable por trozos

Rama `local/ola1-20261205`.

### Diseño (antes de implementar)

- **Qué cambia para quien publica:** el vídeo se sube por trozos y se ve el avance. Si la red se corta, la subida espera, pregunta a YouTube cuánto recibió y sigue desde ahí. Si aun así falla o se cancela, al pulsar **Publish** otra vez continúa donde se quedó: ni se genera el vídeo de nuevo ni se empieza la subida de cero.
- **Una sola pieza, `youtubeUpload.ts`.** `createYouTubeUpload(detalles, vídeo)` devuelve una subida con una única acción, `send`. Llamarla otra vez tras un fallo continúa la misma subida. Sustituye a `uploadYouTubeVideo` (un solo envío), que se borra.
- **Protocolo:** el reanudable de Google, directo desde el navegador (D4). Trozos de 2 MB. Antes de continuar tras un fallo siempre se pregunta a YouTube qué tiene: si el vídeo ya llegó entero y solo se perdió la respuesta, se recoge su enlace y no se duplica.
- **Reintentos:** ante un corte de red o un fallo temporal de YouTube, hasta 5 esperas crecientes (1, 2, 4, 8 y 16 s). El contador vuelve a cero cada vez que la subida avanza. Agotadas, se informa y queda lista para continuar a mano.
- **Lo que no se reintenta:** permiso caducado (se pide reconectar; la subida se conserva), subida que YouTube ya no reconoce o rechaza (se descarta y la siguiente empieza de nuevo), cupo agotado.
- **`publishSession`:** guarda la subida pendiente mientras el vídeo y los datos (título, descripción, visibilidad…) sean los mismos. Si cambian los datos o se genera otro vídeo, empieza una subida nueva: los datos viajan al abrirla. El avance de la subida usa el mismo campo de progreso que la generación.
- **Sin cambios:** nada se sube antes de **Publish**; el permiso solo viaja a la dirección de subida de Google; el Publisher sigue solo en desarrollo.
- **Pruebas:** con un YouTube de mentira que sigue el protocolo: trozos y avance, corte a mitad y continuación, respuesta final perdida sin duplicar, reintentos agotados, permiso caducado, subida caducada, cancelación, y continuación al publicar de nuevo desde `publishSession`.
- **No se puede comprobar aquí:** el Google real. En particular, que el navegador pueda leer de la respuesta de Google cuánto se ha recibido. El ejemplo oficial de Google para navegador lo hace así.

### Cierre (2026-12-05)

- **Entregado:** `createYouTubeUpload` en `youtubeUpload.ts`; `publishSession` conserva la subida pendiente y publica su avance; el panel de desarrollo lo muestra («Uploading 40%»).
- **Borrado:** `uploadYouTubeVideo` (un solo envío) y sus pruebas, sustituidas por `tests/component-dom/youtubeUpload.test.ts`.
- **Criterio del plan:** cortar la red a mitad no obliga a generar de nuevo ni a empezar la subida de cero. Comprobado con un YouTube de mentira que sigue el protocolo: corte a mitad de un trozo, respuesta final perdida (no duplica el vídeo), reintentos agotados y continuación al publicar otra vez, permiso caducado, subida caducada y cancelación.
- **Comprobado en Chrome real, en local:** el navegador entrega la respuesta «sigue» de este protocolo (código 308) con el dato de cuánto se recibió, también entre orígenes distintos. Era la duda técnica principal.
- **Comprobaciones:** tipos sin errores; pruebas de componentes e integración 148 archivos, 1038 pruebas; sonda del Publisher en Chrome real sin cambios (vídeo 1920×1080, Publish apagado sin canal).
- **Revisión de limpieza:** `knip` sin avisos en `src/features/publishing/`. Sin referencias a la función borrada.
- **Sin verificar:** el Google real. En concreto, que Google permita al navegador leer ese dato de avance (su ejemplo oficial para navegador lo usa), y el comportamiento con una subida real cortada.
- **Pendiente para P-4:** los mensajes de error de la subida son provisionales; la interfaz definitiva decidirá cómo se muestran.

## P-4 — Interfaz PublisherV3 conectada a la lógica real

Rama `local/ola1-20261205`.

### Diseño (antes de implementar)

- **Qué se entrega:** el Publisher con el diseño aprobado (D5): Beats → Visual → Metadata → Publish, para uno o varios beats elegidos en la galería, generando y subiendo de verdad. Sigue solo en desarrollo hasta la aprobación visual del propietario.
- **Piezas, en `src/features/publishing/`** (presentación, estado, renderizado y subida separados):
  - `ui/PublisherV3.tsx`, `ui/PublisherV3Controls.tsx`, `ui/publisher-v3.css`: la presentación, traída de Studio. Recibe los beats, el canal y el avance desde fuera; no sabe nada de Google ni del catálogo.
  - `publishPlan.ts`: el estado de lo que se va a publicar, sin interfaz: título, descripción y etiquetas por beat, variables (`Beat title`, `BPM`, `Key`, `@Username`), fechas e intervalo, y su conversión a los datos que pide YouTube.
  - `publishQueue.ts`: genera y sube los beats uno tras otro. Cada beat es independiente: si uno falla, los demás siguen, y el fallido se reintenta sin repetir lo ya hecho (ni se genera otra vez un vídeo que ya existe, ni se sube dos veces uno publicado). Sustituye a `publishSession.ts` (un solo beat), que se borra.
  - `PublisherPanel.tsx`: une la galería con lo anterior. Sustituye a `PublisherDevPanel.tsx`, que se borra.
  - Sin cambios: `stillVideoEngine`, `youtubeUpload`, `youtubeAccess`, `publisherSources`.
- **Diferencias con el diseño de Studio, a confirmar por el propietario en la aprobación visual.** El diseño enseña cosas que la aplicación aún no tiene:
  1. **Variable «Beat link».** BeatGaler no tiene hoy una página pública por beat. Se retira la variable y la línea «Purchase / Download» de la descripción por defecto.
  2. **Fuente «Video file».** Los fondos de vídeo son la segunda fase (P-9). Se oculta la opción.
  3. **«Custom image».** Abre el selector de archivos del equipo, en vez de una lista de imágenes de ejemplo.
  4. **Presets de metadatos.** Se guardan en este navegador, por cuenta. No viajan a los servidores.
  5. **«Edit selection».** Permite quitar y volver a poner beats de los que se trajeron de la galería; no busca en toda la biblioteca.
  6. **Fecha y hora.** Se interpretan en la hora local del equipo. Un vídeo público con fecha futura se programa; con fecha pasada se publica al momento. Unlisted y Private se suben al momento.
  7. **Pantalla de avance.** El diseño termina en un aviso de maqueta. Hace falta una pantalla nueva con el avance y el resultado por beat (generando, subiendo, publicado con su enlace, fallido con reintento), con las mismas piezas visuales.
- **Varios beats:** se publican los beats seleccionados que la galería tiene cargados en pantalla, más el del clic.
- **C-1, lo mínimo para esta tarea:** Studio importa el Publisher desde el checkout vecino de BeatGaler (T10) y borra su copia. El resto de piezas de C-1 (tokens, BeatCard, reproductor, barra) queda como trabajo aparte. Se hace cuando esta rama esté en `main`: hasta entonces el checkout vecino no tiene estos archivos.
- **Pruebas:** `publishPlan` y `publishQueue` con dobles (fallos parciales, reintento, cancelación, permiso caducado, sin duplicados). La interfaz, en Chrome real con la prueba manual y su sonda, más capturas para el propietario.
- **No cambia:** nada se sube antes de pulsar publicar; el permiso de Google solo vive en memoria; producción no incluye el Publisher.

### Cierre (2026-12-05)

- **Hecho:** el Publisher con el diseño aprobado funciona dentro de la aplicación, solo en desarrollo: uno o varios beats, imagen propia, metadatos con variables y presets, canal, visibilidad, fechas e intervalo, generación y subida con avance por beat, cancelar y reintentar.
- **Añadido al diseño inicial:** con varios beats seleccionados, el menú de la tarjeta es el de lote; ahí se añadió «Upload to YouTube» (antes era una entrada de la app de escritorio retirada, «Upload to YouTube (bulk)», que no aparecía nunca). Un beat sin portada se muestra en listas y calendario con la imagen elegida. El fondo tras el Publisher se oscureció (de 22 % a 50 %) porque sobre la galería real el del diseño dejaba ver demasiado.
- **Borrado:** `PublisherDevPanel.tsx`, `publishSession.ts` y su prueba; la entrada de lote antigua de `BeatCard` y su dependencia de `canUseLocalHelper`; `onBulkUpload` deja de ser un relleno inerte.
- **Comprobaciones:** tipos sin errores; componentes e integración 149 archivos, 1049 pruebas (1 omitida de antes); guardas V1, unitarias y `test:node` en verde; build de producción sin rastro del Publisher.
- **En Chrome real** (`sonda-publisher.mjs` con `google-falso.mjs`, un Google de mentira local): un beat sin portada pide imagen, se conecta el canal y se publica; tres beats seleccionados (uno con portada) se publican una vez cada uno con fechas correlativas; el vídeo recibido mide 1920×1080; una subida cortada a medias continúa sola. 4 subidas, todas completas.
- **Revisión de limpieza:** `knip` sin avisos nuevos en `src/features/publishing/` (se retiraron dos exportaciones de tipos sin uso). Sin referencias a lo borrado.
- **Sin verificar:** Google real (permiso, canal, subida, programación con `publishAt`); otros navegadores; teléfono. La imagen del avatar del canal bajo la política de contenido de producción.
- **Pendiente del propietario:** aprobación visual con las capturas y las 7 diferencias del diseño. C-1 mínimo, cuando la rama esté en `main`.

## Decisiones del propietario tras la revisión de P-4 (2026-12-05)

1. **Presets en PostgreSQL**, por cuenta y sincronizados entre dispositivos. Sustituye a la diferencia 4 del diseño de P-4.
2. **Fondo del Publisher al 22 %**, como en Studio. Revertido.
3. **Programación:** confirmado que no hay programador propio. El vídeo se sube en el momento y YouTube lo publica en la fecha (`publishAt`); no hace falta dejar la aplicación abierta.
4. **Pruebas reales de YouTube autorizadas** con el canal de prueba del propietario, sin publicar nada en público por accidente. Falta el identificador de cliente de Google.
5. **Polar:** los productos ya se llaman Producer y Studio.
6. **O1-13 autorizado**, confirmando antes el coste y sin parar producción. Correo de avisos: el que indicó el propietario.
7. **Móvil:** no se pulen pantallas que se van a rediseñar. Los 19 fallos se clasifican en tres grupos y siguen como criterios de aceptación ([O1-9-MOVIL.md](O1-9-MOVIL.md)). Todo diseño de Studio contempla escritorio y móvil.

## P-4b — Presets del Publisher en PostgreSQL

### Diseño (antes de implementar)

- **Qué se entrega:** los presets de metadatos se guardan en el servidor, uno por biblioteca, y se ven igual en cualquier dispositivo de la cuenta.
- **Datos:** tabla nueva `catalog_publisher_presets` (migración `0048`, aditiva): un documento de texto por usuario con sus presets y un número de versión. Texto y no `jsonb`, por la regla D-08 del catálogo. Se borra con la biblioteca.
- **Límites:** 50 presets; nombre hasta 80 caracteres, título 500, descripción 5000, etiquetas 500.
- **Servidor:** módulo `cloud-server/catalog/publisher-presets.js` y dos rutas, `GET` y `PUT /catalog/v1/publisher/presets`. El usuario sale de la sesión, nunca del cliente. Guardar exige era y época del catálogo y la versión que el cliente leyó: si otro dispositivo guardó antes, responde conflicto y no pisa nada.
- **Web:** `publisherPresets.ts` deja de usar el navegador y pasa a hablar con esas rutas. Ante un conflicto relee, aplica encima solo el cambio de este dispositivo y reintenta una vez. Si guardar falla, el Publisher lo dice.
- **Se borra:** el guardado en el navegador (`localStorage`) y el paso de la cuenta al panel, que ya no hace falta.
- **Pruebas:** rutas con dobles; reglas de validación; el almacén de la Web con un servidor falso (conflicto incluido); una prueba con PostgreSQL para la CI; y la sonda en Chrome, que guarda un preset y lo vuelve a leer tras recargar.
- **Riesgo:** añade una migración después de `0047`. Varias pruebas dan por hecho que `0047` es la última: se ajustan sin relajar lo que comprueban. Cloud y worker deben desplegarse juntos (ya es así).

### Cierre (2026-12-05)

- **Hecho:** los presets del Publisher se guardan en PostgreSQL (`catalog_publisher_presets`, migración `0048`) y se leen y guardan por `GET`/`PUT /catalog/v1/publisher/presets`. Fondo del Publisher de vuelta al 22 %.
- **Borrado:** el guardado en el navegador y el paso de la cuenta al panel.
- **Comprobaciones locales:** tipos sin errores; Web 150 archivos, 1053 pruebas; catálogo `unit` y `faults` en verde; Cloud 164/164; guardas V1 y `test:node` en verde.
- **En Chrome real, con PostgreSQL efímero** (la prueba manual aplica la migración y exige el esquema exacto al arrancar): se guarda un preset, se recarga la página y sigue ahí.
- **Arreglo de paso:** una prueba del catálogo (`catalog-metadata-rules`) seguía esperando el mensaje en español del límite de nombre, traducido en O1-12; fallaba desde entonces sin que se viera porque esa suite no se había vuelto a pasar.
- **Revisión de limpieza:** `knip` sin avisos nuevos; sin restos de `localStorage` en el Publisher.
- **Sin verificar hasta que corra la CI (hace falta push):** la prueba nueva con PostgreSQL (`catalog-publisher-presets.integration.cjs`) y las pruebas de integración a las que se les actualizó el número de migraciones, incluida la de la migración `0047`, que ahora se limita a las migraciones hasta la `0047`.
- **Para el despliegue:** la migración `0048` se aplica sola al arrancar el Cloud; Cloud y worker van juntos, como siempre.

## O1-13 — Aviso de caídas

### Diseño (antes de crear nada)

- **Estado hoy (consultado en solo lectura):** la cuenta no tiene ningún vigilante, alarma ni tema de avisos. `beatgaler.com` y `api.beatgaler.com` apuntan a la misma máquina.
- **Qué se vigila:**
  - la Web pública: `https://beatgaler.com/` debe responder bien;
  - el servidor de verdad: `https://api.beatgaler.com/readyz`, que solo responde bien si el Cloud está en marcha **y** llega a PostgreSQL.
- **Piezas (Route 53, CloudWatch y SNS; nada dentro de la máquina):** dos vigilantes de Route 53 que preguntan cada 30 segundos desde varias regiones; dos alarmas de CloudWatch; un tema de SNS con el correo del propietario.
- **Contra falsas alarmas:** el vigilante solo da por caído el sitio tras 3 fallos seguidos vistos desde varias regiones a la vez, y la alarma espera 2 minutos seguidos en ese estado. Un fallo momentáneo no avisa. El aviso llega unos 3 o 4 minutos después de una caída real.
- **Avisos:** uno al caer y otro al recuperarse, por cada vigilante, diciendo cuál.
- **Coste:** unos 2 USD al mes (dos vigilantes HTTPS a 1 USD; alarmas y correos dentro de la capa gratuita). Como mucho 5,50 USD si AWS los factura como destinos externos.
- **Prueba sin parar producción:** se invierte un momento el vigilante del servidor (pasa a dar por caído lo que funciona), se comprueba que llega el correo de caída, se deja como estaba y se comprueba el de recuperación.
- **Reversible:** se borran las cinco piezas y no queda nada.
- **Límite conocido:** no detecta que el worker del catálogo esté parado si el Cloud sigue en pie (las subidas no terminarían). Queda apuntado como mejora.
- **Pendiente del propietario:** confirmar el coste y, después, pulsar el enlace del correo de suscripción de AWS.

## O1-9 — Móvil, grupo 1 (2026-12-05)

Diseño: lo mínimo para que se pueda usar, sin tocar el aspecto en escritorio ni Gallery. Tres cambios: `auth-ui.css` (la pantalla de entrada tiene la altura de la pantalla y se desliza), `settings-panel.css` nuevo con una sola regla para menos de 640 px (Ajustes y Planes en una columna) y el «×» del botón de cerrar de `Drawer.tsx`, que estaba vacío.

Cierre: rama `local/ola1-20261205`. tsc, vitest (150 archivos, 1053 pruebas) y guardas V1 en verde. Sonda de teléfono 390×664 completa, incluido `cuenta-nueva`. Sin verificar: apaisado (C6) y teléfono real. Detalle en `O1-9-MOVIL.md`.

### O1-13 — Creado (2026-12-05)

Autorizado por el propietario con coste de unos 2 USD al mes (máximo 5,50). Creados en la cuenta de producción: tema SNS con suscripción de correo, dos comprobaciones de Route 53 (web y `/readyz`) y dos alarmas en `us-east-1`. Las comprobaciones van por nombre de dominio, no por IP. Ambas alarmas en OK. Descripción en `docs/operations/DEPLOY-AWS.md`. Pendiente: que el propietario confirme el correo de suscripción y la prueba de caída y recuperación simuladas.

## P-4c — Correcciones del propietario al Publisher (2026-12-05)

Diseño:
- **Portada visual y recurso del vídeo, separados.** `cover` es la imagen que representa al beat en listas y calendario: su portada o, si no tiene, la que genera Gallery (`getProceduralBeatBackgroundDataUrl`). `visual` es de lo que se hace el vídeo: la imagen elegida o la portada propia; una imagen generada nunca lo es.
- **Sin imagen no se pasa de Visual**, ni con «Continue» ni por la barra de pasos: se muestra el primer beat incompleto y el pie dice cuáles faltan.
- **Fechas.** Los días anteriores a hoy salen desactivados y no se pueden elegir. `publishTiming` (en `publishPlan.ts`) decide: día ya pasado → hay que elegir otro; público y aún futuro → lo programa YouTube con `publishAt`; el resto, incluida una hora de hoy ya pasada → se publica al subirlo, y el pie lo avisa antes. El reloj se revisa cada 20 s y otra vez al pulsar publicar.
- **Barra de la lista**: fina, redonda, sin pista, tenue en reposo y más visible al apuntar o desplazar; su ancho vive en el margen de la lista.

Cierre: pruebas nuevas `publisherSteps.test.tsx` y caso de `publishTiming`; sonda en Chrome real con el recorrido completo (bloqueo, imagen generada, 4 días pasados desactivados, vídeo 1920×1080). Sin verificar a la vista: la barra con una lista larga. Las mismas correcciones están en Studio (`a18332d`, local).

## CI de la rama (2026-12-05)

Subida como `local/limpieza-ola1-20261205` con main (`bda3214`) integrado. Dos fallos corregidos: la prueba de presets no activaba su entorno, y el trinquete de métricas (H1, H2, E3). Para este: la lógica de planes sale a `useGalleryPlans`, el Publisher queda con un solo interruptor (`VITE_YOUTUBE_OAUTH_CLIENT_ID` en compilación de desarrollo; se retira `VITE_PUBLISHER_DEV`) y dos subidas de una unidad quedan justificadas en el baseline. Verde en `773977a`.

## P-6 y P-7 — Fiabilidad y límites del Publisher

### Decisiones del propietario (2026-12-05)

Publisher aprobado tras su revisión (portadas, fechas, imágenes generadas, programación real en YouTube comprobada por él). El rendimiento del render es suficiente: **renderización anticipada, en segundo plano y más optimización quedan para después del lanzamiento** (P-8 se cierra así; P-9 no se empieza).

### Diseño (antes de implementar)

Las dos tareas comparten una pieza: el servidor apunta qué beat se mandó a publicar y cuándo. Con eso se cuentan los límites (T12) y se avisa de duplicados desde cualquier dispositivo. No guarda ningún dato de Google (D4).

- **Servidor.** Tabla `catalog_publish_permits` (migración 0049): usuario, beat, fecha. Módulo `catalog/publish-permits.js`: `status` (qué beats se publicaron y cuándo, uso y límites) y `grant` (concede permisos para una lista de beats o responde 409 `PUBLISH_LIMIT` con la ventana agotada y cuándo reintentar; todo o nada). Ventanas móviles de 24 horas y 30 días. Límites de `plan-definitions.js`; el plan sin límite comercial usa los topes de uso razonable de D11 (30 al día, 300 al mes). Rutas `GET`/`POST /catalog/v1/publisher/permits`.
- **Web.** Al pulsar «Generate & Upload» se piden permisos para los beats que aún no los tienen en esa sesión; si el plan no da más, el Publisher lo dice (con la hora en que vuelve a haber sitio) y ofrece ver los planes. El permiso se gasta al pedirlo, aunque la subida falle después: reintentar ese beat no gasta otro.
- **Duplicados.** Si un beat elegido ya se publicó, el pie lo dice con su fecha y hay que pulsar otra vez para publicarlo igualmente.
- **Canal recordado (D4).** El navegador guarda, por cuenta, el nombre y la imagen del canal (nunca el permiso). Al volver, el botón del canal lo muestra y un clic lo reconecta sin elegir cuenta. «Disconnect» lo olvida. S4 se comprueba con Google real.
- **Zona horaria visible** junto a la hora. La fecha programada es la hora local elegida (prueba a ambos lados de un cambio de horario).
- **Fallos parciales**: ya resuelto en la cola de P-4 (cada beat es independiente y reintentar repite solo lo que falta); se añade solo la prueba del criterio «falla 1 de 5».
- **Estado tras subir**: la fila dice si quedó programado (con su fecha), público, oculto o privado. No se consulta a YouTube el procesado: no cambia nada que el usuario pueda hacer.

### Cierre (2026-12-05, noche)

- Hecho según el diseño: permisos en servidor (migración 0049, `GET/POST /catalog/v1/publisher/permits`, 30 al día y 300 cada 30 días), aviso de duplicados con segunda pulsación, canal recordado por cuenta en el navegador, zona horaria junto a la hora, estado final por fila y botón «See plans» cuando el plan no da más.
- «Falla 1 de 5»: lo cubre la prueba de la cola que ya existía (un beat falla, los demás siguen y reintentar repite solo lo que falta); no se duplicó.
- Pruebas (fakes): tsc; vitest Web 1004 (los 10 archivos de mtcute se ejecutan en `predespliegue`); `catalog-check unit` y `faults`; Cloud 165/165; `test:node`; guardas V1; trinquete de métricas PASS; knip sin restos nuevos.
- Sin verificar: la integración con PostgreSQL de los permisos (solo corre en CI) y el flujo en pantalla con un canal real (canal recordado y aviso de límite).
- En pantalla (entorno local con Google de mentira, 2026-12-05): `sonda-publisher` PASS con los escenarios nuevos — canal recordado tras recargar, aviso de duplicado con segunda pulsación, «Scheduled for…» en la fila, aviso de límite del plan gratuito (3 al día) sin subir nada y salto a los planes. `sonda-movil` sin desbordes ni zoom; el botón de reproducir y el menú de la tarjeta se ven y se pulsan en táctil (B5, C9).
- CI: la primera subida falló solo por una expectativa equivocada de la prueba de integración nueva (sin era responde 400 `CATALOG_ERA_REQUIRED`); corregida.

## O2-1 — Galería de invitado

### Diseño (antes de implementar, 2026-12-06)

- **Entrada.** «Create Galer» de la landing deja de llevar al registro y abre `/create`: la galería de invitado. Con sesión recordada se va directo a `/gallery`, como hoy. «Log in» no cambia. La landing no cambia de aspecto.
- **Caja local (T1).** Módulo `src/features/guest/guestBeatBox.ts`, base IndexedDB propia `beatgaler-guest-box` con la utilidad `catalogIdb.ts` (misma convención que las cachés: fábrica inyectable y respaldo en memoria). Guarda como máximo dos beats (el segundo solo espera al registro, O2-2): archivo, metadatos, orden, clave de idempotencia fija para la migración (O2-3) y la cuenta a la que se asignó (vacía hasta entonces). Sin espacio o sin IndexedDB: el beat sigue en memoria durante la sesión y la caja lo dice (`persisted: false`).
- **Vista (T3, T4).** `GuestGallery`: vista local sencilla con las piezas reales — `BeatCard`, `Player` con `useAudio` (reproduce el archivo local), `Drawer` de edición con `onWebSave` que guarda en la caja, y `AddBeatModal` con el lector de ID3 actual. No usa `CatalogAppShell` ni simula el catálogo. Sin estados nuevos: hay o no hay beat en la caja.
- **Nada sale del navegador:** la vista no importa ningún cliente del catálogo ni de la sesión; una prueba lo comprueba con el `fetch` global espiado.
- **Fuera de esta tarea:** pedir registro con el segundo beat (O2-2), migración y regla límite + 1 (O2-3), onboarding (O2-4), eventos (O2-7).

### Avance (2026-12-06) — O2-1 hecha y O2-2 adelantada, en la rama local `local/limpieza-ola2-20261206` (sin subir)

- **Hecho:** caja local (`guestBeatBox.ts`), pantalla de invitado en `/create` (`GuestGallery.tsx`) con la tarjeta, el reproductor y el panel de edición reales, y sonda de navegador `scripts/prueba-manual/sonda-invitado.mjs`. Con dos beats en la caja, «Add beat» pide crear la cuenta o iniciar sesión; «Not now» y volver atrás dejan la galería intacta (O2-2).
- **Cambio respecto al diseño:** el botón «Create Galer» de la landing sigue llevando al registro. Se cambiará a `/create` cuando exista la migración (O2-3); antes, un invitado se quedaría sin forma de llevarse su beat. La ola 2 va en rama aparte para no mezclarse con la publicación de la ola 1.
- **Pruebas:** unitarias de la caja (recarga, dos beats, sin espacio); de la pantalla (vacía, con beat, petición de cuenta, sin llamadas de red); de la ruta. En Chrome real: añadir, reproducir, recargar, segundo beat y ninguna petición fuera de la propia página — PASS.
- **Pendiente:** O2-3 (importar los beats tras entrar, regla límite + 1 en servidor, casos de 8.1), O2-4 (zona para soltar y mensajes), O2-7 (eventos). Editar un beat de invitado no admite todavía añadirle WAV ni PROJECT: pide crear la cuenta.

## O2-3 — Migración del invitado

### Diseño (antes de implementar, 2026-12-06)

Hecho comprobado en el código: hoy una importación interrumpida no se reanuda (tras recargar solo se informa de que sigue pendiente) y repetirla sin más falla en las partes ya recibidas. La migración necesita reanudar, así que:

- **Importación reanudable** (`catalogMutations.importBeat`, opción `resume: { idempotencyKey, guest }`): usa la clave fija de la caja. El servidor devuelve la misma operación; si ya está confirmada, se da por hecha sin subir nada; las partes ya recibidas o verificadas se saltan; las demás se piden al servidor, que es quien decide si un envío es incierto (C7.8: sin reenvío a ciegas, no cambia). El import normal no cambia.
- **Bytes idénticos en cada intento:** la caja guarda el MP3 ya convertido cuando el origen es WAV (convertir otra vez puede dar otros bytes y otra huella) y el WAV original aparte.
- **Módulo `guestMigration.ts`** (sin interfaz): recorre la caja en orden 1.º → 2.º (T2). Antes de enviar anota la cuenta en el beat; un beat anotado para otra cuenta no se toca. Solo borra de la caja con la operación confirmada. Límite del plan: el beat se queda y se abren los planes. Nombre repetido: se renombra con un sufijo y se reintenta. Operación terminada sin beat (fallida o cancelada): clave nueva. Lo demás (red, Telegram, incierto, en espera): se queda en la caja y se reintenta con espera creciente y la misma clave.
- **Una pestaña a la vez:** bloqueo del navegador (`navigator.locks`); sin esa API se ejecuta igual, y la clave de idempotencia evita el duplicado.
- **Enganche:** una vez por cuenta al abrir la galería (cuando ya no es provisional), y de nuevo cuando cambia la capacidad (compra o papelera vaciada).
- Al terminar esto, «Create Galer» de la landing pasa a `/create`.

### Cierre de O2-3 (2026-12-06), rama local `local/limpieza-ola2-20261206` (sin subir)

- **Hecho según el diseño:** regla límite + 1 en el servidor (`guest: true` en el intent, comprobada al reservar, al confirmar y al readmitir), importación reanudable (`resume`), la caja guarda el MP3 ya convertido y el WAV original, módulo `guestMigration.ts` y su enganche. «Create Galer» abre ya `/create`.
- **Cambio respecto al diseño:** el enganche vive en `useGalleryPlans` (la pieza que ya decide qué pasa cuando el plan admite o no más beats), no en `useCatalogGalleryScope`; así ese archivo no crece.
- **El servidor de mentira de las pruebas** repite ahora una operación con su estado actual y detecta la misma clave con otro contenido, como el real.
- **Pruebas (fakes):** casos de 8.1 — corte y reanudación sin reenviar lo recibido, beat ya confirmado sin borrar de la caja, cuenta llena (entra uno y el otro espera con aviso), otra cuenta, una pestaña a la vez, nombre repetido, operación terminada sin beat, reintentos con espera. Suite Web 1022, Cloud 165/165, `catalog-check unit` y `faults`, guardas V1, trinquete y knip en verde.
- **En Chrome real (prueba manual local, Telegram de mentira):** invitado añade dos beats (uno desde WAV), inicia sesión en la cuenta de ejemplo, los dos aparecen en su galería (con su WAV), la caja queda vacía y siguen ahí tras recargar — `sonda-invitado.mjs --clave` PASS.
- **Sin verificar:** la prueba de PostgreSQL de límite + 1 (solo corre en CI y la rama no está subida); registro nuevo con código de correo desde `/create` (se probó con inicio de sesión); recarga a mitad de una subida en navegador real (cubierto solo con dobles); teléfono real; proveedor real.
- **Pendiente de la ola 2:** O2-4 (zona para soltar y mensajes), O2-5 (móvil), O2-6 (rediseño, espera a C-1), O2-7 (eventos del embudo).

## O2-7 — Eventos del embudo de invitado (2026-12-06)

- **Qué mide:** `guest_gallery_opened` (abre `/create`), `guest_beat_added` (con la posición 1 o 2), `guest_second_beat_attempted` (aparece «Create your account»), `guest_migration_completed` (beats pasados a la cuenta) y `guest_migration_failed` (una sola vez por sesión, con motivo `plan_limit` o `pending`). Sin nombres de beats ni datos personales.
- **Dónde:** `analytics.ts` (lista de eventos), `GuestGallery.tsx`, `useGuestMigration.ts`. Prueba en `guestGallery.test.tsx`.
- **Resultado:** tsc limpio; vitest 1022 pasan (los 10 archivos que fallan son los de mtcute de este worktree, ajenos); trinquete PASS.
- **Sin verificar:** llegada real de los eventos a PostHog.

## O2-4 — Primer beat sin ayuda (2026-12-06)

- **Diseño:** la galería de invitado usa el mismo mecanismo de soltar archivos que la galería real (`useCatalogFileDrop` + `routeDrop`), sin copia propia. El aviso «Drop here to add it as a new beat» pasa a un componente compartido (`CatalogDropHint`) que usan las dos.
- **Comportamiento:** un MP3 o WAV soltado en `/create` abre el alta con ese archivo; con la caja llena pide crear la cuenta; soltado sobre un beat explica que eso requiere cuenta. El estado vacío dice «Drop an MP3 or WAV here, or choose a file. No account needed.». Todo se alcanza con teclado (botón «Add beat»).
- **Pruebas:** vitest 1023 pasan (los 10 archivos que fallan son los de mtcute de este worktree); trinquete PASS; en Chrome, `sonda-invitado.mjs` añade el segundo beat soltándolo (aviso visible, beat guardado y migrado).
- **Aplazado al rediseño (O2-6, decisión del propietario de esperar al Design System):** la zona grande para soltar como elemento visual y las indicaciones contextuales de la primera subida.

## O2-5 — Publisher en el teléfono (2026-12-06)

- **Comportamiento:** en pantallas de 760 px o menos, «Upload to YouTube» no abre el Publisher: avisa «Publishing to YouTube is available on a computer.». La decisión vive en `publisherSwitch.ts` (`publisherFitsScreen`) y la aplica `CatalogAppShell`.
- **Pruebas:** `publisherSwitch.test.ts`; suite completa y trinquete en verde. Sin verificar en teléfono real.
- **Resto de O2-5:** los arreglos sin cambio visible ya estaban hechos (grupos 1 y 2 de `O1-9-MOVIL.md`). Lo que queda cambia el aspecto de Gallery en el teléfono o pertenece a pantallas que se rediseñan: espera a la variante móvil en Studio y al Design System (C-1 / O2-6), y a la aprobación del propietario en su teléfono.

## C-5 — Reglas para agentes (2026-12-06)

- `AGENTS.md` gana dos secciones: **Pruebas** (worktree limpio, qué repetir, trinquete y knip, sondas de navegador, decir lo no verificado) y **Publisher** (nada sale antes de publicar, el permiso de Google no llega al servidor, capas y reintentos). Solo documentación.

## Ola 2 subida y entorno de prueba para el teléfono (2026-12-06)

- **Rama subida** con autorización del propietario: `local/limpieza-ola2-20261206`. CI en verde en los dos flujos (incluye la prueba de PostgreSQL de límite + 1).
- **Los 10 archivos de prueba que fallaban** eran del enlace de dependencias del worktree `ola1-fix`, no del código: con dependencias reales pasan los 156 archivos (1087 pruebas). El enlace se sustituyó por una instalación real; ya no falla ninguno ahí.
- **Modo teléfono** (`node scripts/prueba-manual.cjs --telefono`): una puerta HTTPS en la red local (`scripts/prueba-manual/puerta-telefono.cjs`) reenvía a la Web local y al Telegram falso. Hace falta HTTPS porque fuera de 127.0.0.1 el navegador solo da almacenamiento local y bloqueos a páginas seguras. Nada sale a Internet.
- **Registro desde la galería de invitado:** `sonda-invitado.mjs --registro` por la puerta HTTPS: dos beats sin cuenta, cuenta nueva con código de correo, los dos beats en la galería, caja local vacía, siguen tras recargar. PASS.
- **Sin verificar:** un teléfono real por la puerta (solo se comprobó desde el PC por la dirección de red local); PostHog (la medición solo envía desde `beatgaler.com`, así que se comprueba tras desplegar); compra en Polar Sandbox (la prueba local no tiene cobro).

## O1-13 — Prueba de caída y recuperación (2026-12-06, 03:48–03:54 UTC)

- Suscripción de correo confirmada por el propietario. Caída simulada invirtiendo la comprobación de la web (producción no se tocó): la alarma `beatgaler-web-caido` pasó a ALARM a los 3 minutos y envió el aviso; al deshacer la inversión volvió a OK en otros 3 minutos y envió el de recuperación. Las dos alarmas quedan en OK y la comprobación sin invertir.
- **Sin verificar por mí:** la llegada de los dos correos a la bandeja del propietario. La alarma del backend no se probó aparte: usa el mismo tema y la misma configuración.

## Correcciones tras la prueba manual del propietario (2026-12-06)

- **O1-13 aprobado** por el propietario: recibió los dos correos (ALARM y OK).
- **Varias reproducciones a la vez.** Causa: al salir de la galería de invitado el reproductor (`useAudio`) quitaba sus escuchas pero no detenía el elemento de audio; un elemento que suena sigue sonando aunque nadie lo guarde, y al volver se creaba otro. Ahora, al desmontarse, lo detiene y lo vacía. Vale también para la galería con cuenta, que usa el mismo reproductor.
- **Un solo beat a la vista (decisión del propietario).** La galería de invitado enseña y reproduce un beat. El segundo se revisa y se guarda en la caja local sin enseñarse, y sale la petición de cuenta. La caja sigue admitiendo dos. El selector de archivos solo deja elegir uno; soltar varios a la vez da el aviso «Drop one file at a time».
- **Orden de subida (decisión del propietario):** la migración sube primero el último beat añadido y después el primero.
- **Petición de cuenta** centrada en la pantalla, con fondo oscurecido, y nombra el beat que espera.
- **«No llega el código».** No es un fallo ni usa Resend: en la prueba manual el correo es falso y los códigos aparecen en la bandeja local, no en el buzón real (el intento del propietario estaba en ella). Ahora el arranque lo dice con claridad y la bandeja se abre también desde el teléfono (`/__correo` en la puerta).
- **Pruebas:** vitest 156 archivos y 1088 pruebas en verde; trinquete y guardas V1 en verde. En Chrome, `sonda-invitado.mjs --registro` por la puerta HTTPS: al salir a la portada no queda ningún reproductor sonando, un beat a la vista y dos guardados, aviso centrado, cuenta nueva con código, los dos beats en la galería y la caja vacía. PASS.
- **Sin verificar:** teléfono real.

## Segunda tanda de decisiones del propietario (2026-12-06)

- **Aprobado por el propietario:** registro y migración desde invitado; la aplicación en su teléfono (lo visual pendiente va con el rediseño móvil, no antes); O1-13 terminado.
- **Un beat de invitado y nada más (sustituye a la decisión anterior).** Con un beat en la galería de invitado, querer otro (botón o archivo soltado) pide la cuenta sin abrir el selector, sin leer el archivo y sin guardarlo. La caja local guarda uno. Mensaje: «Create your account to add more beats · It's free.».
- **La galería de una cuenta nueva no se ve vacía.** El beat del invitado tiene su tarjeta desde que se abre la galería (la misma tarjeta provisional de una subida en curso) y se sustituye por la real cuando PostgreSQL la confirma. `useGuestMigration` entrega esas tarjetas; `useCatalogGalleryScope` las une a las de las subidas en curso.
- **Publisher:** «Upload to YouTube» no salía en la prueba porque el Publisher solo se enciende arrancando con `--publisher` (y nunca en pantallas de teléfono); no es un fallo. La barra de la lista ya se corrigió en P-4c. Los fondos de vídeo en bucle (P-9) siguen sin empezar, por decisión del propietario. La verificación de Google es tarea personal del propietario y no bloquea nada.
- **Polar.** Las olas no tocan los avisos de Polar (webhooks) ni la activación de suscripciones (solo se añade un observador que cuenta la compra y no puede detener el proceso). Sí cambian el pago: la Web lo abre encima de la página en vez de redirigir, y el servidor envía a Polar el origen de la página (`embed_origin`) al crear la sesión. También cambian los permisos de plan en un punto: topes de vídeos de YouTube por plan. Por la regla del propietario («si nada cambió, se elimina la compra manual»), la compra manual **no** se elimina: queda reducida a comprobar tras desplegar que el pago se abre y se completa.
- **PostHog.** No hay eventos reales que comprobar todavía: la medición llega con la ola 1 y no está en `main` ni en producción. Se verifica al desplegar.
- **Pruebas:** vitest 156 archivos y 1089 pruebas en verde; trinquete en verde. En Chrome, `sonda-invitado.mjs --registro`: el segundo archivo no abre la revisión ni se guarda, aviso centrado, cuenta nueva con código, la primera vista de la galería ya tiene la tarjeta del beat, el beat queda guardado y la caja vacía. PASS.

## Cierre de la fase 1 (2026-12-06)

- **Integrado:** las olas 1 y 2 están en `main` (`0630418`, PR #163, con todas las comprobaciones en verde). Las ramas temporales `local/limpieza-ola1-20261205` y `local/limpieza-ola2-20261206` se borraron de GitHub tras integrarse.
- **NO desplegado.** Producción sigue en `f40bd95` (la versión anterior), sana (`/readyz` listo). El despliegue autorizado por el propietario no se pudo hacer: la sesión de AWS caducó y renovarla (`aws login`) exige al propietario.

### Para terminar (en este orden)

1. El propietario ejecuta `aws login`.
2. Copia de seguridad de la base (instantánea de RDS) antes de desplegar: el despliegue aplica las migraciones `0048` y `0049`, y la versión anterior no arranca sobre una base con migraciones que no conoce.
3. `bash scripts/aws/deploy.sh` desde `main` actualizado, con `npm install` hecho en la raíz (la ola 1 añade dependencias).
4. Comprobar producción: `/readyz`, que la Web sirve el mismo commit, la portada, `/create` y el inicio de sesión.
5. **PostHog:** abrir `beatgaler.com` y ver en PostHog (eventos en vivo) `landing_viewed`; después `guest_gallery_opened` al abrir `/create`.
6. **Polar:** comprobar que «Choose plan» abre el pago encima de la página y que una compra se completa y activa el plan. Motivo: las olas cambiaron cómo se abre el pago y un dato que el servidor envía a Polar al crear la sesión; los avisos de Polar y la activación de suscripciones no cambiaron.

### Pendientes que siguen abiertos

- Verificación de Google para el Publisher: tarea personal del propietario; no bloquea. El Publisher sigue sin incluirse en producción.
- Correcciones visuales de móvil: con el rediseño de la versión móvil.
- Fondos de vídeo en bucle (P-9) y renderización anticipada: aplazados por el propietario.
- Recurso de SES y demás pendientes de `PENDIENTES-POST-LIVE` y de `CLAUDE.md` §4, sin cambios.

### Siguiente fase (no empezada, por orden del propietario)

Design System con el Publisher y el reproductor de `/gallery2` como referencias visuales; después limpieza de Studio, actualización visual, Settings y Planes, conversión a pago, versión móvil y limpieza de código. BeatGaler Studio no se ha tocado.

## Fase 2 — C-1: Studio toma prestadas las piezas oficiales (2026-12-06)

Decisiones del propietario (2026-12-06): se mantiene D8. C-1 no cambia nada visible en producción. El Publisher definitivo es el de BeatGaler (fase 1), no el de Studio. `/gallery2` es la referencia para consolidar la galería, sin dar por aprobadas todas sus piezas. Studio se organiza en tres espacios: Design System (piezas oficiales de BeatGaler), Pages (interfaces consolidadas) y Experiments (variantes en evaluación). Antes de borrar versiones antiguas de Studio se inventaría qué merece conservarse.

### Acuerdo de reconstrucción de Studio (sesión de preguntas con el propietario, 2026-12-06)

Sustituye a la idea anterior de tres espacios y a la conservación de versiones antiguas.

- **Se reconstruye Studio limpio**, conservando el repositorio y su historial. Solo se conserva: la Landing actual de BeatGaler, Gallery2 de Studio, el Publisher de BeatGaler y el ajuste de portadas (reales o sin portada). Se levanta la regla que impedía borrar `archive/`, con respaldo previo.
- **Dos espacios:** Design System y Pages. «Experimental» es un estado, no una sección.
- **Dos marcas independientes:** *oficial* (existe hoy en BeatGaler) o *experimental* (solo en Studio); y *aprobado* (diseño definitivo para el propietario). Hoy solo el Publisher está aprobado.
- **Aprobación:** solo explícita, tras ver la pieza en contexto en ordenador y teléfono; se anota en `APROBADO.md` de Studio, única fuente. Aprobar mueve el código a BeatGaler y borra la copia de Studio. Aprobar un diseño no autoriza desplegarlo.
- **Design System:** por categorías (salen de un inventario rápido, sin construir un espejo de lo actual). Cada ficha: pieza base, estados funcionando, usos reales en BeatGaler y enlace «ver en contexto». Se diseña directamente el sistema definitivo con Gallery2 y el Publisher como referencias. Una categoría se termina cuando una pantalla real la usa.
- **Pages:** Landing (oficial), Gallery (oficial, sobre el catálogo simulado que ya usan las pruebas), Gallery2 Visual (candidata: la Gallery oficial con seis mejoras visuales de Gallery2), Gallery2 Experimental (la actual, completa y congelada como laboratorio de funciones futuras), Publisher; después Settings y Planes.
- **Gallery2 Visual arranca con:** reproductor nuevo, barra de tags pequeña, datos del beat al pasar el ratón, tono gris de barra y reproductor, botón «···» siempre visible y menús de fondo sólido. Fuera: navegación lateral, carpetas, People y galería pública.
- **Gallery2 Experimental:** no recibe mejoras visuales; cuando una de sus funciones se construya de verdad, se rehace sobre la Gallery oficial y se retira de ahí.
- **Cómo se siente:** como BeatGaler con datos ficticios; reproducir, menús, editar, ordenar, filtrar y arrastrar funcionan en memoria. Sin PostgreSQL, Telegram, YouTube, cuentas ni pagos.
- **Condición para BeatGaler:** no entra ningún interruptor ni variante que solo sirva a Studio.
- **Navegación de Studio:** barra lateral que plegada ocupa cero píxeles; interruptores globales de portadas y de pantalla (ordenador o teléfono de 390 px); una dirección por ficha y por página. Sin buscador, panel de propiedades ni editor de tokens.
- **Orden:** 1) Studio limpio; 2) Gallery oficial en Studio; 3) inventario y categorías; 4) bases (color, texto, espacios, cristal, movimiento); 5) Gallery2 Visual; 6) botones y menús; 7) Settings y Planes; 8) resto de categorías según las pida cada pantalla.
- **Decisiones del ejecutor:** cada página se muestra en su propio marco (documento aparte), para que los estilos de Studio no alteren la página y el modo teléfono sea un ancho real de 390 px. Respaldo externo con SHA-256 de `archive/` y de `liquid-glass-studio/lab-ig/` (esta carpeta no está en ningún git). Las pruebas de texto fuente de Studio se retiran con el código que revisan y se sustituyen por comprobaciones en Chrome real, incluida la comparación de capturas de Gallery2 antes y después.

### Autorización de subidas para toda la fase 2 (propietario, 2026-12-06)

1. **Studio:** el ejecutor puede subir ramas y también `main` cuando sus comprobaciones pasen, sin preguntar.
2. **BeatGaler, ramas de trabajo `local/limpieza-*`:** puede subirlas sin preguntar, para que corra el CI.
3. **BeatGaler, integrar en `main`:** se pide cada vez, con todo en verde, diciendo qué entra y si cambia algo visible.
4. **Desplegar a producción:** solo con autorización expresa.

No cubre force-push, rebase ni borrado de ramas o tags. Termina al cerrar la fase 2.

### Nota de diseño (antes de escribir código)

- **Mecanismo (T10):** en Studio, un alias `@beatgaler` (Vite y TypeScript) apunta a `src/` del checkout vecino de BeatGaler (`../BeatGaler`, carpeta fija; el CI de Studio clona BeatGaler al lado). `react` y `react-dom` se resuelven una sola vez, desde Studio. Sin paquetes ni versiones.
- **Regla de partida:** lo oficial es lo que producción muestra hoy. Lo más nuevo de Studio queda como experimento hasta su aprobación.
- **Orden:** Publisher → tokens → BeatCard → reproductor → barra superior. Cada copia de Studio se borra en la misma tarea en que se sustituye.
- **Primera pieza, Publisher:** `ui/PublisherV3` ya es solo presentación (recibe todo por propiedades; de la lógica solo usa `publishPlan`, sin red). Studio lo monta con un adaptador de demostración (beats ficticios y una cola simulada) y borra su copia `DESIGN/MASTER/PublisherV3*.tsx` y `publisher-v3.css`. En BeatGaler no cambia ningún archivo de código.
- **BeatCard y reproductor:** en producción dependen de servicios (`platform`, `playTrace`, estado de subida). Se separa la presentación para que Studio la use con datos ficticios, sin cambio visual y con pruebas; nota propia cuando se aborde.
- **Qué toca en BeatGaler:** por ahora solo este registro.

### C-1, primera pieza: Publisher (hecho en local, sin subir)

- **Studio:** rama local `local/c1-20261206` @ `b4e5fdf`. Archivos: `DESIGN/vite.config.ts` y `DESIGN/tsconfig.json` (alias), `DESIGN/shared/OfficialPublisher.tsx` (adaptador con beats ficticios y cola simulada), `MasterPage.tsx` y `GalleryPage.tsx` (lo montan), `DESIGN/publisher-browser-check.mjs` (nuevo), CI y `AGENTS.md` (regla 8). Borrados: `DESIGN/MASTER/PublisherV3.tsx`, `PublisherV3Controls.tsx`, `publisher-v3.css`.
- **BeatGaler:** ningún archivo de código cambia.
- **Comprobado:** `vite build` correcto; `node DESIGN/publisher-browser-check.mjs` PASS en Chrome real (el Publisher de producción se ve en MASTER con sus cuatro etapas y sin errores de página).
- **Fallos anteriores al cambio, sin tocar:** `tsc` da 4 errores en `PublisherRefined.tsx` y `npm test` falla 3 de 77 (pruebas de texto fuente sobre BeatCard, Gallery y People). Ninguno toca al Publisher; se resuelven al reorganizar Studio, no se dan por buenos.
- **Sin verificar:** el CI de Studio con el clon de BeatGaler (necesita subir la rama).
- **Revisión de limpieza:** búsqueda de usos de `PublisherV3` y `publisher-v3` en Studio: solo quedan el adaptador y la nota de `PUBLISHER.md`, reescrita.

### Inventario de versiones antiguas de Studio (solo lectura)

- **`archive/`** (7 copias): solo `studio-bench-local-20261102` tiene algo que no existe hoy: el banco de cuatro respuestas al pulsar la barra de cristal (`StudioToolbarBench.tsx`, su CSS y su nota) y un ajuste exportado por el propietario (`studio-preset-2026-11-02.json`). Las otras seis son versiones anteriores de lo que ya está en `DESIGN/`. Todo sigue en el historial de git de Studio.
- **Fuera de git:** `liquid-glass-studio/lab-ig/` (172 archivos, ~15 MB: ajuste de la barra tipo Instagram y su informe) no está guardado en ningún repositorio.
- **Dentro de `DESIGN/`:** Publisher «Anterior» y «Nuevo», la comparación de tres motores de cristal, la Toolbar V1, `/gallery3` (solo unas reglas de estilo) y cinco ajustes de cristal sin uso son candidatos a retirar; requieren decisión del propietario.

### Paso 1 del acuerdo: Studio limpio (2026-12-06)

- **Studio:** rama `local/c1-20261206` @ `de7888d`, subida. Estructura nueva: `src/shell/` (barra lateral, interruptores de portadas y pantalla, una dirección por página), `src/official/` (marco de piezas oficiales: Landing y Publisher de BeatGaler), `src/gallery2-experimental/` (Gallery2 congelada, con carpetas, People y galería pública), `src/demo/` (datos ficticios), `checks/browser-check.mjs`, `APROBADO.md`, `AGENTS.md` y `README.md` reescritos.
- **Borrado:** `archive/`, `BLUEPRINT/`, las copias congeladas de producción (`src/` antiguo), MASTER y sus variantes (Publisher «Anterior» y «Nuevo», motores de cristal, Toolbar V1, ajustes sin uso), `/gallery` y `/gallery3`, la Landing de Studio, las pruebas de texto fuente y `liquid-glass-studio/` (carpeta sin seguimiento). De 760 archivos versionados quedan unos 150.
- **Respaldo:** `E:\777\app\BeatGaler-plan-backups\20261206-studio-reconstruccion\` con `studio-archive.tar` y `lab-ig.tar` (SHA-256 en `SHA256SUMS.txt`), el commit anterior de Studio (`studio-HEAD.txt`) y las capturas de Gallery2 de antes y después.
- **Gallery2 no cambió:** comparación píxel a píxel de las capturas de antes y después, en ordenador (1440×1000) y teléfono (390×844), con portadas reales y sin portada. Única diferencia: la fila de enlaces del laboratorio antiguo, retirada a propósito. La primera comparación detectó 4 px de desplazamiento en el texto del reproductor: Gallery2 dependía de `master.css` y `toolbar.css`, que cargaba la página MASTER; se conservan y se cargan en el mismo orden. Solo se compararon los estados de reposo; menús, carpetas y People no tienen comparación automática.
- **Marco de piezas oficiales:** toma los estilos base del `index.html` de BeatGaler al compilar (sin copiarlos) y los globales de `src/styles/design-foundations.css`.
- **Comprobado en local:** `npm run check` (29 pruebas de comportamiento, tipos y compilación) y `npm run check:browser` en Chrome real: cada página en ordenador y teléfono sin errores, el Publisher con sus cuatro etapas, una dirección por página, y la barra plegada deja la página ocupando la ventana exacta.
- **BeatGaler, único cambio de código:** `publisher-v3.css` tenía un selector cortado (`.pv3-tags-field)::-webkit-scrollbar-corner`), regla inválida que el navegador ignoraba; se restaura el selector completo. Lo detectó la compilación de Studio. Solo afecta a la esquina de las barras de desplazamiento del Publisher.
- **Revisión de limpieza:** recorrido de imports desde las tres entradas: no queda ningún archivo sin uso en `src/` salvo pruebas y licencias.

### Paso 2 del acuerdo: Gallery oficial en Studio (2026-12-06)

- **Diseño:** la página «Gallery» de Studio monta el `CatalogGalleryWorkspace` de producción con los servicios reales (`createCatalogServices`) y, como único exterior, los dobles que ya usan las pruebas de BeatGaler (`tests/helpers/catalogFakeApi` y `catalogFakeCommands`). **BeatGaler no cambia**: ni interruptores ni variantes para Studio.
- **Lo que Studio añade** (`src/official/simulatedCatalog.ts`, ~90 líneas): un solo estado (el doble de comandos manda y el de lecturas se refresca desde él tras cada cambio), las portadas de demo servidas como archivo de portada, un bucle de audio sintetizado por beat (`demoAudio.ts`; `dev-beats/*.mp3` son marcadores de 14 bytes) y un sustituto mínimo de `Buffer` para los cursores del doble de lecturas. `noNetwork.ts` hace fallar toda petición que no sea a los archivos de Studio.
- **Trampas resueltas:** `catalog-gallery.css` solo se carga al importar `CatalogGalleryWorkspace` (montar `CatalogAppShell` directo apila las tarjetas); los keyframes y esqueletos globales viven en el `<style>` de `src/main.tsx` y Studio los toma de ahí al compilar, igual que los de `index.html`; los dobles no pasan el compilador estricto de Studio, así que Studio declara solo la superficie que usa (`beatgaler-tests.d.ts`); los alias privados de mtcute se resuelven como en el `vite.config.ts` de BeatGaler.
- **Comprobado en Chrome real** (`npm run check:browser`): Gallery en ordenador y teléfono con portadas reales cargadas; sin portadas no hay imágenes; tarjetas en columnas; el reproductor toma el beat y el audio se decodifica (9,8 s); filtrar por tag y limpiar; menú «···» y quitar un beat en memoria (24 → 23); ninguna petición sale de Studio y no hay errores de página. `npm run check`: 29 pruebas, tipos y compilación.
- **Sin probar todavía:** subida de archivos, Settings, planes y cierre de sesión dentro de Studio (sin red fallan como sin conexión; son del paso 7). El sonido no se comprobó de oído: Chrome sin interfaz bloquea la reproducción automática.
- **Studio:** rama `local/gallery-oficial-20261206` @ `5726e71`.
