# Arquitectura del catálogo PostgreSQL — mapa técnico (M8.5)

Mapa de la rama de integración de la limpieza V1. [Glosario](../../GLOSSARY.md) · [decisiones de interfaces M3–M4](../../adr/0001-interfaces-m3-m4.md) · [ADR 0002–0004: autoridad PostgreSQL, contexto de arranque, proceso único](../../adr/) · [estado](ESTADO.md) · [evidencia](EVIDENCIA.md).

> El cierre productivo del 20 de noviembre de 2026 registra PostgreSQL **LIVE**, Cloud `native-0e86aa42`, Web `native-1ceb9c39` y el worker `beatgaler-catalog-worker.service` habilitado. [Cierre con evidencia AWS/SQL](CIERRE-LIVE-2026-11-20.md) · [deuda post-live](PENDIENTES-POST-LIVE-2026-11-20.md).

## Principios (vigentes)

- **PostgreSQL es la única autoridad** de metadatos y estado. Telegram guarda **solo medios**. El catálogo nativo no lee ni escribe INDEX.
- **Ningún byte de archivo del catálogo pasa por el Cloud**: todo archivo (MP3, WAV, portada, PROJECT, MAIN) viaja navegador ↔ Telegram por **Direct B**; el Cloud solo emite capacidades y confirma metadatos.
- **MAIN único por biblioteca**, construido en el navegador (prefijos para arranque y streaming). **Cachés persistentes** en IndexedDB: primer bloque de metadatos, prefijos MP3, portadas originales.
- **Eliminación definitiva** = salida del catálogo (PURGED) en SQL; la limpieza física en Telegram es posterior, durable e independiente.
- Integridad de envío **C7.8** (identidad persistida antes de cualquier envío, sin reenvío a ciegas). Temas de Telegram: cancelados.

## Servidor — `cloud-server/catalog/`

| Módulo | Responsabilidad |
| --- | --- |
| `contract.js` | Constantes y validadores compartidos (estados, roles, ids). Sin dependencias. |
| `authority.js` | Autoridad nativa: provisión explícita, era/época/revisión, `requireLibraryForMutation` (lock de biblioteca), guardas fail-closed. |
| `cursor.js`, `queries.js` | Lecturas: listado por keyset firmado, facetas, búsqueda (`search_text`, 0037–0039), conjuntos, navegación legacy de enlaces. Solo lectura. |
| `metadata-rules.js`, `name-uniqueness.js` | Reglas de metadatos y nombre único bajo lock. |
| `beat-projection.js` | Proyecta el documento a columnas SQL y arma DTO de lectura. Escribe filas, tags y deltas de facetas con el cliente SQL del llamador (M4.2). |
| `commands.js` | Mutaciones de metadatos: PATCH, trash/restore, bulk, rename de tag, eventos. |
| `facets.js` | Proyecciones derivadas: grupos por tag y facetas por delta; reconstrucción completa (`rebuildDerivedProjections`) solo para cargas masivas/reparación. |
| `operations.js` | Transferencias C7 (IMPORT/REPLACE): intención, reservas de cuota, partes, recibos y commit. Dueño del ciclo de vida de la cola. |
| `direct.js` | Direct B: sesión del navegador, tickets/recibos de envío, lectura directa; nunca transporta bytes. |
| `prefix-packs.js` | Coordinación del MAIN (tickets de construcción, manifiesto); los bytes los sube el navegador. |
| `publisher-presets.js` | Presets de metadatos del Publisher: un documento por biblioteca con versión (`GET`/`PUT /publisher/presets`). No es catálogo ni toca beats. |
| `publish-permits.js` | Permisos de publicación del Publisher: qué beat se mandó a publicar y cuándo, para los límites de vídeos del plan y el aviso de duplicados (`GET`/`POST /publisher/permits`). Sin datos de Google. |
| `media.js`, `playback.js` | Acceso a medios por concesión; rondas Shuffle y vecinos de orden. |
| `purge.js` | Eliminación definitiva: fase de catálogo (TRASH→PURGED + manifiesto) y limpieza física por objeto (DELETED / conservado / diferido / REJECTED / UNCERTAIN). |
| `worker.js` | Ejecutor de jobs con lease y fencing (verificación, commit, reconciliación, conjuntos, purga). Transporte inyectado. |
| `transport-gateway.js` | Adaptador MTProto del Cloud (verificación, búsqueda, borrado y prueba de ausencia). SDK inyectado; sin bytes de archivos. |
| `backup.js` | Backup/restore SQL cifrado (G4); los medios no se copian aquí. |
| `flush-quarantine.js` | Cuarentena del control-plane. El cerco `legacy-fence.js` se retiró en M6.2. |
| `native-cli.js` | CLI de operador (`inspect`/`activate`/`reset`/`allow-bots`), dry-run por defecto. |
| `routes.js`, `api-manifest.json` | Router HTTP `/catalog/v1` (único módulo con express) y su contrato publicado. |

El router delega en los módulos de dominio, que usan `authority` y `contract`. La prueba `catalog-contract.test.cjs` inspecciona las importaciones de transporte y red.

### Ensamblado y gates (M4.1)

`cloud-server/catalog-assembly.js` concentra el ensamblado HTTP y del worker. HTTP configura autoridad con pool y control-plane PostgreSQL, y ensambla antes de que `server-core.js` monte el router. Direct y el gateway exigen en producción G2 aprobado o la excepción de riesgo aceptado. El ensamblado HTTP valida esa excepción con autoridad nativa habilitada y activación SQL `REUSED_UNROTATED`. El worker prepara el cutover, rechaza autoridad distinta de PostgreSQL o catálogo nativo apagado y comprueba disponibilidad antes de arrancar. Si falta el gateway, el worker reintenta verificación y reconciliación y MAIN devuelve 503 en operaciones que requieren verificador.

`cloud-server/catalog-boot.js` (M4.1b) y `cloud-server/cloud-boot.js`: `server.js` prepara el arranque (`prepareCloudBoot`/`prepareCloudCatalog`) y `server-core.js` lo consume una sola vez (`takeCloudBoot`) para montar el router con `mountCatalog(app, authenticate)` (sin servicios: 503 `CATALOG_UNAVAILABLE`). La autoridad no es singleton (`createCatalogAuthority`) y ya no hay pares `configure*/current*`: el catálogo viaja por cloud-boot. Guardas, contención/antiabuso, Direct (temp-auth/capacidades), sesión/CSRF, ciclo de vida, alta pendiente y reauth D8 reciben un contexto por instancia (`createGuardContext`; `install*(ctx)`), sin estado colgado de `express.application`. Las cuentas se componen una sola vez en `server.js` (corte U1, 8e391d6): ya no existen el puente de identidad `server-core-identity-bridge.js` ni el cargador `server-core-auth-bridge-loader`. El cambio de correo vive en `account-email-routes.js` → `identity-accounts.js`.

### Transacción de biblioteca y cola (M4.3–M4.4)

`library-tx.js` concentra la política en una sola tabla `INTENTS`. El llamador elige la intención y, como mucho, sus plazos. El callback contiene el SQL de dominio. Hay una sola traducción de errores SQL, y el texto de PostgreSQL solo va al log.

| Intención | Qué aplica | Llamadores |
| --- | --- | --- |
| `read` | instantánea de solo lectura, cuarentena, contexto de la biblioteca | lecturas de Gallery (2 s en total), selección, vista previa de renombrado de tags, cambios, medios, manifiesto MAIN (5 s), vecino de reproducción, Publisher |
| `status` | instantánea sin cuarentena ni contexto | estado de operaciones, purgas y rondas (D13.4) |
| `deriveWrite` | escritura sin lock de la biblioteca, con cuarentena | conjuntos de consulta (D13.6) |
| `mutate` | lock de la biblioteca con era/época, cuarentena, rechazo de biblioteca congelada | resto de mutaciones (commands, direct, operations, purge, MAIN, Publisher) |
| `continuePurge` | como `mutate`, pero admite una biblioteca congelada | pasos del worker de purga |
| `round` | igual que `continuePurge` | rondas de Shuffle (D13.3) |

D13.1/2 unifican las reglas SQL nativas en 409. D13.5 y D13.6 aplican cuarentena al manifiesto MAIN y a la escritura de conjuntos de consulta. D13.7 registra el mensaje interno de PostgreSQL en el servidor y lo omite del 503. D13.3 conserva Shuffle sin bloqueo por congelación. D13.4 conserva las lecturas de estado de transferencias, purgas y rondas durante la cuarentena; el resto de lecturas (Gallery, selección, cambios, vecino) se bloquea, como la Gallery (Ola 1, 2026-12-15). D13.8 conserva los presupuestos: MAIN 5 s por sentencia, 1 s por defecto y 2 s en total para la lectura de Gallery.

`tx.enqueue` inserta en `catalog_jobs` con el cliente de la transacción. La identidad `job_id` sostiene la deduplicación. `operations.js` reclama, renueva, completa y reprograma trabajos con lease y fencing. `worker.js` ejecuta los handlers y conserva la consulta SQL cruda de métricas. El worker también encola continuaciones por `operations.enqueueJob` en autocommit mediante `library-tx.js`. El INSERT de reconciliación en autocommit de `direct.js:57` queda fuera del envoltorio de encolado.

## Cliente — `src/features/library/catalog/`

| Grupo | Módulos |
| --- | --- |
| Composición | `catalogComposition` (resuelve `/context`: catálogo o estado bloqueado; sin flag ni modo legacy desde la Ola 1), `LibraryCompositionGate`, `catalogLibraryProvider` (crea `CatalogServices`), `catalogServiceLifecycle` (C12: preconexión Direct, MAIN y caché de conjuntos con `dispose`; orden de teardown fijo). |
| Datos | `catalogApi`/`catalogCommandsApi` (HTTP), `catalogQueryIdentity` (identidades de consulta con nombre: filtros, conjunto y filtros de reproducción), `catalogQueryStore` (bloques residentes, sin cargar la biblioteca entera), `catalogFirstBlockCache`, `catalogInteractionStore` (selección, edición, bulk). |
| Sesiones de Gallery | `catalogQuerySession` (navegación, borrador de búsqueda aplicado a los 250 ms, facetas e invalidación tras mutaciones), `catalogImportSession` (revisión, progreso, provisionales y operaciones pendientes), `catalogPlaybackLink` (enlace entre la sesión de reproducción y `useAudio`, comandos de Playbar y cola). |
| Gallery | `CatalogAppShell` (pantalla), `CatalogBeatCards` (`CatalogBeatCard` y `ProvisionalBeatCard`: fijan las props inertes de `BeatCard`), `src/app/galleryLocation.ts` (ubicación de Gallery fuera del ciclo de importación), `useCatalogGalleryScope` (composición, suscripciones y estado de vista), `catalogGalleryCards` (DTO conocidos acotados, ordinales y portadas perezosas), `CatalogVirtualGallery` + `useCatalogVirtualRows` + `catalogRowGeometry` (rejilla virtual; `leadCards` = tarjetas de subida en curso). |
| Mutaciones y archivos | `catalogMutations` (PATCH/import/replace/purga), `catalogTransfer` (C7 por partes), `catalogFilePrep`, `catalogImportPlan`, `catalogBeatEditor` (guardado, reemplazo, papelera y lectura del resultado; sustituye a los adaptadores `catalogAudioReplace`, `catalogArtworkReplace` y `catalogDrawerSave`, retirados en C2), `catalogProjectMerge`, `catalogDropKinds`/`catalogDropRouting`/`useCatalogFileDrop`, `catalogUploadProgress`, `catalogDownloads` (ID3 al descargar; `createGalleryDownloadsStore`, almacén observable de descargas por beat), `catalogFileKinds` (único normalizador de data URL → File, portada validada y detección de MASTER MP3). |
| Direct B y medios | `catalogDirectCore`/`catalogDirectPort`/`catalogDirectTypes` (Worker MTProto; reanudable), `catalogLabDirectPort` (doble del LAB), `catalogMediaClient`, `catalogPrefixCache`, `catalogArtworkCache`, `catalogMainPack`, `catalogStreamSource` (MSE), `catalogLocalCaches` (Settings). |
| Reproducción y papelera | `catalogPlaybackSession`, `catalogPlaybackSets`, `catalogTrashSource`. |

### Editar un beat

`Drawer` → `CatalogAppShell` → `useCatalogGalleryScope` → `catalogBeatEditor`. El editor decide entre PATCH de metadatos y REPLACE de archivos. Al quitar la portada con archivos pendientes, confirma primero el PATCH y relee la versión para el reemplazo. Para fusionar un archivo DAW, lee el PROJECT vigente por el cliente de medios.

**PATCH:** `catalogMutations` → `catalogCommandsApi` → `PATCH /catalog/v1/beats/:id` → `commands.patchBeat`. La transacción comprueba idempotencia y versión esperada. Si cambia el documento, escribe con `beat-projection.js`. Si cambia el documento o se desvincula la portada, actualiza la revisión y emite un evento. **REPLACE:** `catalogMutations.replaceBeat` usa el flujo de transferencia de abajo con beat y versión esperada. El commit actualiza los archivos y aplica los metadatos con el mismo escritor cuando procede. `catalogBeatEditor` interpreta el resultado y `catalogQuerySession` invalida la consulta y las facetas cuando corresponde.

### Subir un beat

`AddBeatModal` → `CatalogAppShell` → `catalogImportSession`. La sesión administra revisión, resolución de archivos, progreso y tarjetas provisionales. Al confirmar llama a `catalogMutations.importBeat` → `catalogTransfer`.

1. `POST /catalog/v1/operations` → `operations.createOperation` registra intención IMPORT, reserva y partes.
2. Por parte, `catalogTransfer` pide `send-ticket`. `direct.js` persiste la identidad del envío antes de devolver el ticket. Direct B envía los bytes a Telegram y la Web entrega `direct-receipt` al Cloud. `operations.putReceipt` registra el candidato y encola `TRANSFER_VERIFY`.
3. La Web pide `commit` y consulta la operación si sigue en curso. Si quedan partes por verificar, Cloud encola `TRANSFER_COMMIT` y devuelve 202. El worker verifica con el gateway y también puede encolar el commit cuando todas las partes están listas. `operations.commitOperation` confirma en PostgreSQL y usa `beat-projection.js` para insertar el beat de una IMPORT.
4. La sesión refresca Gallery. Si mostró una tarjeta provisional, la retira cuando el beat confirmado llega al bloque residente.

## Compatibilidad tras T25

La composición Web requiere el catálogo PostgreSQL. `LibraryCompositionGate` muestra el estado `legacy-retired` cuando la composición queda deshabilitada. Las rutas retiradas responden como inexistentes; `http-containment.js` solo conserva `installationOwner` en `/events/ticket` y `/telegram/connect/*` (Ola 1). M6.2 retiró el Direct antiguo del Cloud (emisión y vista de capacidades, runtime de membresía, rutas y pruebas asociadas); se conserva la revocación de capacidades al cerrar sesión, cambiar la contraseña o borrar la cuenta (D21), dentro de las transacciones de identidad (`identity-accounts.js`, `identity-account-auth.js`). La Ola 1 retiró `direct-capability-boundary.js`, que se preparaba en el arranque pero nadie consumía.

### Cuentas y guardas HTTP (M7.2–M7.3, X69)

- `cloud-server/account-route-guards.js`: **tabla única** de guardas de cuentas y seguridad (prefijo y sufijo de rutas). `server-core.js` la monta sobre la instancia con `mountAccountRouteGuards(app)`; no se reasigna `express.application.use/post/get`.
- `accountLifecycle.api` (`cloud-server/account-lifecycle.js`): interfaz agrupada del ciclo de vida de cuentas; `provide()` registra las implementaciones al instalar los módulos, sin lecturas de `_test` en producción.
- Cuando la durabilidad no está disponible, el 503 de las rutas de sesión no emite cookies (X69).
- `cloud-server/auth-helpers.js` (M7.8): ayudantes únicos (email, bearer, sha256); las variantes que difieren conservan nombre propio.
- (Retirado en X80-C E6 (2026-12-02, unión 2 · U3a): el puerto P9-B lee cada fila en PostgreSQL; ver `identity-authority.js`.) `cloud-server/identity-store.js` (M7.4a/b): índice en memoria del almacén de identidad en modo PostgreSQL (archivo virtual), reconstruido solo al confirmar el `rename`; cada lector recibe copia. Lo usan `session-security`, `account-lifecycle` y `http-containment`. En modo json se sigue leyendo el disco. Cada proceso tiene su propio almacén (X87). Contrato de bytes idénticos con el modo archivo: flush con filas memoizadas (M7.4c), filtro de ciclo de vida entregado ya filtrado (M7.4e) y filtro de registro que copia solo usuarios previos conservados (M7.4f). La idempotencia de instalación usa WeakSet de módulo (B8), no marcas `__beatgaler*`.
- **Un solo Cloud por autoridad PostgreSQL (M7.4d):** invariante impuesto por `cloud-server/single-cloud-guard.js` (advisory lock `0x424753434c4f5544` en cliente dedicado; segundo Cloud → `STOP-ENV CLOUD_AUTHORITY_ALREADY_HELD` tras 30 s; pérdida del lock → drena y sale con 1; el worker no lo toma). SQL de identidad hecho fuera del Cloud (SQL manual, `native-cli --reset`) con el Cloud vivo no se ve hasta reiniciarlo; con dos procesos la contraseña antigua seguiría valiendo (X110). X87 queda **acotada**, no cerrada: la solución completa (lectura por fila) es M7.5n-n5. Requisitos de despliegue (no verificados): [DEPLOY-AWS.md](../../operations/DEPLOY-AWS.md#un-solo-cloud-por-autoridad-postgresql-m74d).
- (Retirado en la Ola 1: los filtros de persistencia B8/B8b vivían en `auth-public-registration-hardening.js`, que ningún camino de producción cargaba.)
- `cloud-server/runtime-env.js` (E2/E2b): nombra las variables de entorno; las fábricas reciben `env` explícito del compositor (`requiredEnv` lanza si falta).
- `server-core.js` no escucha al importarse: `server.js` llama a `listenCloudServer()` tras el require (M7.5a), que encadena rutas, `listen`, configuración HTTP y apagado; el parche de prototipo de `listen` fue retirado (B2).
- Web: `src/features/auth/webFetchBoundary.ts` (M7.7b) es el **único** reemplazo de `window.fetch` (coordinador CSRF → frontera de credenciales solo Web → nativo; contrato X86 fijado en `webFetchPatchChain.contract.test.ts`); `webSession.ts`/`webSignIn.ts` (M7.7a) concentran la sesión Web.

### Conexión del transporte en la instalación LIVE

- Ola 2 (S8): ninguna cuenta tiene grupo propio. `catalog/drawers.js` elige el cajón compartido OPEN (`writeDrawerFor`) y los arriendos de bot por sesión web (`direct_session_leases`: reserva, vínculo, relevo, cierre); el alta de la biblioteca solo comprueba que haya cajón y bot elegible (`assertReady`, si no `503 DRAWERS_NOT_READY`). El gateway resuelve los bots de un chat con `memberBotsForChat`.
- Ola 3 (S5): packs y enlaces. `shared-media.buildDoors` arma con el anillo los tokens de puerta, `share-store` (rutas del dueño en `/catalog/v1`: `/shares`, `/packs…`, `/beats/:id/link`, `/links/:id`) y, con los arriendos VISITOR de `visitor-direct`, `share-public`. `catalog-boot.mountShare` monta `/share/v1` (`share-routes.js`) en `server-core.js` antes del resolutor de sesión, sin cookie ni CSRF. Bandera `BEATGALER_DOORS_ENABLED`; ADR-0006.
- Ola 4 (S8): perfiles, carpetas, foto de perfil, denuncias y galería pública. `catalog-assembly.assemblePublicSide` los arma sobre las puertas (`profiles`, `folders`, `public-gallery`, `moderation`, `profile-images`) y `catalog/public-routes.js` monta sus rutas en el router de `/catalog/v1`: las del dueño con sesión y `/public/profiles/:handle…` con sesión opcional, límite de peticiones en memoria y un único 404. `server.js` arranca `moderation-mail.js` con el notificador de correo de cuentas. Misma bandera; ADR-0007.
- `drawer-operator.js`: la membresía de los bots en los cajones. El Cloud arranca el monitor (`startMembershipMonitor`, cada 10 min, sesión MASTER propia y cerrada en cada pasada; nunca dentro de una petición) y `operator/drawers-cli.js` crea cajones y añade bots. `direct-transport-control.js` queda con el pool de bots y sus tokens gestionados (`managedBots`); `native-transport-provisioning.js` y `direct-vault-assignment.js` se borraron (el reparto por vault y la invitación de MASTER por chat ya no existen).
- `catalog-worker.js` y `catalog/worker.js`: servicio **independiente del Cloud HTTP**, debe estar habilitado para hacer `TRANSFER_VERIFY` y `TRANSFER_COMMIT`. Su ausencia fue la causa del spinner tras las primeras 2 subidas; al arrancarlo se procesaron las 6 tareas sin reenvío de medios.
- `catalog-gateway-runtime.js`: resuelve los bots miembros del cajón del chat con control de cuarentena/rotación; la activación de producción tiene modo `REUSED_UNROTATED` con riesgo residual expresamente aceptado, **no G2 PASS**.

Para diagnóstico actual usar [CIERRE-LIVE-2026-11-20.md](CIERRE-LIVE-2026-11-20.md), no asumir que Cloud HTTP 200 significa que el worker esté activo.
