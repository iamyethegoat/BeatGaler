# Glosario de BeatGaler V1

Cada término indica dónde vive hoy en el código. Mapa: [ARQUITECTURA.md](ARQUITECTURA.md) · decisiones: [adr/](adr/).

## Catálogo y biblioteca

- **Biblioteca** — Catálogo de un usuario, asociado a un vault y a una generación activa (`cloud-server/catalog/authority.js`).
- **Autoridad** — Fuente que determina los metadatos y el estado del catálogo. La autoridad nativa es PostgreSQL (`cloud-server/catalog/authority.js`).
- **Era** — Identificador del contexto de autoridad que las mutaciones versionadas deben presentar (`cloud-server/catalog/authority.js`).
- **Época** — Contador de autoridad que permite rechazar peticiones con contexto obsoleto (`cloud-server/catalog/authority.js`).
- **Generación** — Versión instantánea del catálogo de una biblioteca (`catalog_generations`); la biblioteca apunta a la activa con `active_generation_id` y las generaciones activas están protegidas contra cascadas (`cloud-server/catalog/authority.js`).
- **Beat** — Unidad del catálogo: metadatos, tags, carátula y archivos (audio, PROJECT, portada). Su forma de lectura y de proyección está en `cloud-server/catalog/beat-projection.js`; en el cliente, `src/features/library/catalog/catalogGalleryCards.ts`.
- **Versión** — Valor del beat que el cliente presenta para controlar escrituras concurrentes (`cloud-server/catalog/beat-edit.js`, `cloud-server/catalog/beat-projection.js`).
- **Operación** — Registro durable de una intención del catálogo y de su estado o resultado (`cloud-server/catalog/commands.js`, `cloud-server/catalog/operations.js`, `cloud-server/catalog/operation-log.js`).
- **Trabajo / cola** — Unidad de ejecución diferida de `catalog_jobs`, reclamada por el worker con lease y generación de lease (`cloud-server/catalog/jobs.js`, `cloud-server/catalog/worker.js`).
- **Transacción de biblioteca** — Envoltorio SQL que aplica la política de la intención elegida: `read`, `status`, `deriveWrite`, `mutate`, `continuePurge` o `round` (`cloud-server/catalog/library-tx.js`).
- **Lápida (catálogo)** — Fila de `catalog_tombstones` que se escribe en la misma transacción que pasa un beat a PURGED, para que la salida definitiva del catálogo quede registrada (`cloud-server/catalog/purge-catalog.js`).
- **Lápida (cuenta)** — Fila de `account_tombstones` en PostgreSQL que deja el borrado de una cuenta (`account_close`, migraciones `0043` y `0117`; `cloud-server/account-lifecycle.js`).
- **Cuarentena de flush** — Fila histórica de `control_plane_flush_quarantine` que registra un conflicto de vault. Mientras esté abierta, sigue restringiendo las operaciones del catálogo según su intención. Desde la Ola 2 ningún CLI la resuelve (`rebind-chat` se retiró) (`cloud-server/catalog/authority.js`, `cloud-server/catalog/native-cli.js`).

## Cliente del catálogo

- **Sesión de importación** — Estado observable de la revisión, progreso, tarjetas provisionales y operaciones pendientes de subida (`src/features/library/catalog/catalogImportSession.ts`).
- **Edición de beat** — Interfaz de guardado, reemplazo o papelera con una lectura compartida del resultado (`src/features/library/catalog/catalogBeatEditor.ts`).
- **Sesión de consulta** — Coordinación de navegación, filtros, facetas e invalidación de Gallery (`src/features/library/catalog/catalogQuerySession.ts`).
- **Enlace de reproducción** — Conexión entre la sesión de reproducción y el motor de `useAudio` (`src/features/library/catalog/catalogPlaybackLink.ts`).

## Transporte de medios (Telegram solo guarda bytes)

- **Vault** — Ancla lógica de la biblioteca de un usuario (`vault_id`). Desde la Ola 2 no tiene chat propio: los bytes viven en cajones compartidos.
- **Arriendo** — Bot de transporte prestado a una sesión web (`direct_session_leases`, `ds-…`): se reserva, se vincula con la clave temporal y se libera al cerrar; el ticket de envío lo nombra (`cloud-server/catalog/drawers.js`).
- **Direct B** — Transporte de medios entre navegador y Telegram mediante una clave MTProto temporal del navegador vinculada por el Cloud (`src/features/library/catalog/catalogDirectPort.ts`, `cloud-server/catalog/direct.js`).
- **Capacidad** — Autorización de duración limitada (por defecto 10 min) que el Cloud emite para una transferencia Direct; se guarda su hash, nunca el valor. Vive en la tabla `direct_capabilities`; las transacciones de identidad la revocan al cerrar sesión, cambiar la contraseña o borrar la cuenta (`cloud-server/identity-accounts.js`, `cloud-server/identity-account-auth.js`).
- **Clave temporal MTProto** — `temp_auth_key` generada en el navegador y vinculada a una sesión MTProto con `auth.bindTempAuthKey`; nunca se devuelve al Cloud ni se mezcla con la clave permanente, `bot_token` o `api_hash`, que no llegan al navegador (`src/features/cloud/webTransportSession.ts`, `cloud-server/direct-transport-control.js`).
- **MASTER** — Sesión de usuario de Telegram del operador, usada por las herramientas de operador (cajones, membresías) y tareas internas excepcionales; desde la Ola 2 no crea grupos privados por cuenta (`cloud-server/direct-transport-control.js`, `cloud-server/TELEGRAM-DIRECT-V5-BOTAPI.md`).
- **MANAGER** — Bot gestor que obtiene mediante la API de bots los tokens de los bots gestionados del pool (`managerBotApiCall` en `cloud-server/direct-transport-control.js`).
- **C7.8** — Regla de integridad que persiste la identidad antes de enviar y reconcilia un envío incierto sin reenviarlo a ciegas (`cloud-server/catalog/transfer-send.js`, `cloud-server/catalog/direct-tickets.js`, `src/features/library/catalog/catalogTransfer.ts`).

## Cajones, cifrado y puertas

Decisión técnica en [ADR-0005](adr/0005-cajones-cifrado-puertas.md). 

- **Cajón** — Canal de Telegram compartido que guarda bytes cifrados de muchas bibliotecas; no separa usuarios (los separan PostgreSQL y el cifrado). Estados PROVISIONING, OPEN, SEALED y RETIRED; cada operación sube al cajón OPEN con menos objetos. Sustituye al vault privado por usuario (`transport_drawers`; `cloud-server/catalog/drawers.js`, `cloud-server/drawer-operator.js`, `cloud-server/drawer-bots.js`).
- **Familia de cajones** — Grupo de cajones con los mismos bots miembros. Un canal admite 50 administradores, así que una familia tiene como mucho MASTER y 49 bots (`transport_drawer_families`, `transport_drawer_members`; `cloud-server/catalog/drawers.js`).
- **Arriendo de sesión** — Reserva de un bot de transporte para una sesión del navegador (`direct_session_leases`, id `ds-…`). Un arriendo nuevo toma el bot elegible menos ocupado y la renovación conserva ese bot mientras siga elegible. Si deja de serlo, hay relevo (`handover`) a otro bot sin cortar el audio (`cloud-server/catalog/drawers.js`, `cloud-server/catalog/direct-session.js`, `src/features/cloud/webTransport.worker.ts`).
- **Clave de archivo** — Clave AES-256 aleatoria de cada versión de archivo, con su `keyId` (UUID), en formato BGE1. Se genera en el navegador y se persiste antes de cualquier envío (C7.8). El Cloud solo la guarda envuelta con su KEK y la entrega con el acceso (`src/features/library/catalog/catalogFileCipher.ts`; `catalog_operation_keys`, `catalog_file_keys`; `cloud-server/catalog/file-keys.js`).

**Decisión del propietario (2026-12-18).** Quien puede escuchar un beat también puede descargarlo: el MP3 con sus tags y su portada, y nada más. Stems y proyecto (PROJECT y FILES:n) solo para quien compró stems (PURCHASE) y para un colaborador (COWORK); el dueño, todo. La migración `0084` unifica el acceso sin cambiar la visibilidad ni la vigencia de las puertas.

- **Puerta** — Vía por la que alguien que no es el dueño puede escuchar un beat y descargar su MP3 con tags y portada (PROFILE, LINK, PACK, INBOX, COWORK o PURCHASE). Cada tipo fija su alcance, si es solo restringido, si pide el token del enlace (LINK y PACK) y si abre todos los archivos (`grants_all_files`: solo PURCHASE y COWORK abren stems y proyecto, PROJECT y FILES:n). Una sola regla pura decide (`decideAccess` en `cloud-server/catalog/doors.js`; hechos SQL en `cloud-server/catalog/door-store.js`; acceso compartido en `cloud-server/catalog/shared-media.js`).
- **Quick Pack** — Puerta PACK con título (`access_door_packs`) y beats en orden (`access_door_beats`); encendido = ACTIVE, apagado = PAUSED (el mismo enlace), borrado = REVOKED; caduca a 7 o 30 días o nunca. Sus límites salen del plan (`cloud-server/catalog/share-store.js`).
- **Enlace de un beat** — Puerta LINK de un solo beat, como mucho una por beat (`access_door_links`); permite escuchar y descargar el MP3 (`cloud-server/catalog/share-store.js`).
- **Token de puerta** — Secreto de 128 bits de la ruta `/p/<token>` o `/l/<token>`, derivado del anillo del servidor; se guarda solo su sha256 (`cloud-server/catalog/door-tokens.js`; ADR-0006).
- **Visitante** — Quien abre un enlace sin cuenta: un secreto por pestaña en el cuerpo de cada petición a `/share/v1`, sin cookie; arrienda un bot VISITOR (`cloud-server/catalog/share-public.js`, `cloud-server/catalog/visitor-direct.js`).
- **Bot visitante** — Bot miembro de los cajones sin derecho a publicar (administrador de solo lectura, rol `VISITOR`): puede leer pero no publicar, editar ni borrar. Su número sale del reparto de bots de la familia, pendiente del propietario (`transport_bots.role`, `transport_drawer_members.rights = 'READ_ONLY'`; `cloud-server/drawer-rights.js`).

## Amigos, Inbox y copias guardadas

Decisión técnica en [ADR-0008](adr/0008-amigos-inbox-copias-guardadas.md). Todo tras `BEATGALER_SOCIAL_ENABLED` (apagada por defecto).

- **Amistad** — Relación mutua entre dos cuentas, guardada como par ordenado; nace al aceptar una solicitud. No hay seguidores (`social_friendships`, `social_friend_requests`; `cloud-server/social/graph.js`).
- **Bloqueo** — Una cuenta deja de existir para otra en los dos sentidos: borra la amistad, cancela las solicitudes y limpia los avisos; el bloqueado recibe 404 `USER_NOT_FOUND` (`social_blocks`).
- **Inbox** — Lista de avisos de un usuario, con leído/no leído y un resumen con versión que la Web sondea con ETag (`social_notifications`, `social_inbox_state`; `cloud-server/social/inbox.js`, `/social/v1`).
- **Aviso** — Entrada tipada del Inbox (`FRIEND_REQUEST`, `FRIEND_ACCEPTED`, `BEAT_RECEIVED`, `COPY_SAVED`, `PACK_ACTIVITY`); los agrupados suman eventos en una sola fila. Se escribe en la transacción de su causa (`cloud-server/social/notification-kinds.js`).
- **Copia guardada** — Beat del receptor creado al guardar un beat ajeno accesible. Apunta a los mismos mensajes del autor (ningún byte se mueve), es de solo lectura y sobrevive al autor (`catalog_beat_copies`; `cloud-server/catalog/saved-copies.js`, `POST /catalog/v1/copies`).
- **Retención de clave** — Copia de la clave de archivo del autor envuelta para quien guardó la copia; una por archivo del receptor. Mientras esté ACTIVE la copia se puede leer aunque el autor destruya su clave (`catalog_key_holds`; `cloud-server/catalog/file-keys.js`).
- **Barrido del Inbox** — Pasada horaria del proceso Cloud que borra avisos caducados, recorta cada Inbox a 500 y vence las solicitudes viejas (`cloud-server/social/inbox-sweep.js`).

## Plano de control y arranque del Cloud

- **Plano de control** — Identidad, sesiones, cuentas, derechos y facturación del Cloud, distinto del catálogo. Desde E6 lo sirve el puerto de cuentas P9-B (`cloud-server/identity-authority.js`, `identity-accounts.js`) con un comando SQL por mutación; `postgres-control-plane-runtime.js` solo conserva utilidades históricas de staging/restauración.
- **Autoridad del plano de control** — PostgreSQL, única: `BEATGALER_CONTROL_PLANE_AUTHORITY=postgres` obligatorio; `json` se rechaza antes de escuchar (`ACCOUNT_AUTHORITY_JSON_RETIRED`, `cloud-server/cloud-authority-boot.js`; ADR-0002). El puerto de memoria P8-A solo se inyecta en pruebas.
- **Cutover** — (Histórico, retirado del arranque en E6.) Preparación JSON→PostgreSQL con marcador `control_plane_cutovers` y `BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256`; el Cloud ya no lo exige. Quedan las utilidades de staging/restauración en `postgres-control-plane-runtime.js` y `cutover-snapshot-bundle.js`.
- **Almacén de identidad (identity-store)** — (Retirado en E6.) Índice en memoria de usuarios y sesiones por proceso. Hoy cada petición lee su fila en PostgreSQL por el puerto P9-B; no hay copia en memoria ni archivo de cuentas en `STATE_DIR`.
- **Alta pendiente** — Registro de cuentas que se completa tras verificación y se monta siempre desde `server.js`; sustituye al alta clásica de `server-core.js`, que ya no se alcanza en producción (`cloud-server/pending-signup-boundary.js`, `cloud-server/pending-signup-service.js`).
- **Contexto de arranque (cloud-boot)** — Traspaso explícito por instancia de `server.js` a `server-core.js`: guardas de rutas y servicios del catálogo, consumido una sola vez; en producción su ausencia o la de una de las 11 entradas exigidas detiene el arranque (`cloud-server/cloud-boot.js`; ADR-0003).
- **Guarda de proceso único** — Advisory lock de PostgreSQL (clave `0x424753434c4f5544`) que impide dos procesos Cloud sobre la misma autoridad (`cloud-server/single-cloud-guard.js`; ADR-0004).

## Planes

- **Free / Producer / Studio** — Nombres comerciales que ve el usuario (`label` en `cloud-server/plan-definitions.js`). Sus identificadores internos son `free`, `paid_entry` y `highest_paid`. La política de facturación y sus pruebas llaman a los dos de pago «Paid Entry» y «Highest Paid»: es el nombre interno del nivel, no texto de pantalla.
- **Tope de uso razonable** — Límite contra abusos que se aplica cuando la cuota comercial de un plan es `null` («Unlimited» en pantalla). Hoy: 5.000 beats (`FAIR_USE_MAX_BEATS`, aplicado en `cloud-server/catalog-assembly.js`).

## Historial y Cowork

- **Instantánea** — Estado anterior completo del contenido de un beat, identificado por `historyId`. Su versión puede tener saltos respecto de la siguiente.
- **Posición (slot)** — Lugar del archivo en el beat. Por ejemplo, `MASTER`, `ARTWORK`, `PROJECT` o `FILES:0`. WAV es un rol de archivo.
- **Referencia histórica** — Vínculo entre una instantánea y un archivo del mismo beat que impide destruirlo mientras siga vigente.
- **Restauración de versión** — Edición del dueño que recupera todo el contenido de una instantánea con un contador nuevo. Es distinta de recuperar de la papelera. Decisión del propietario 2026-12-19: el colaborador también restaura, por su permiso (`POST /cowork/:grantId/beats/:beatId/history/:historyId/restore`, el mismo camino delegado que sus ediciones); recupera lo mismo salvo la puntuación del dueño (`DELEGATED_KEEPS` en `cloud-server/catalog/history.js`) y queda como autor.
- **Historial visto por el colaborador** — Decisión del propietario 2026-12-19: el colaborador ve el historial (y, desde la decisión posterior del mismo día, también restaura). Lo lee por su permiso (`GET /cowork/:grantId/beats/:beatId/history[...]`, mismo alcance que sus ediciones), escucha y descarga versiones anteriores; nunca por las rutas del dueño (`cloud-server/catalog/history-media.js`, variante `guest`).
- **Cowork** — Colaboración directa sobre el original de un amigo, sobre el contenido actual de una carpeta. Decisión del propietario (2026-12-19): solo carpetas; nunca un beat suelto. Una invitación o un enlace nuevo de un beat se rechaza (400 `SCOPE_FOLDER_ONLY`); los permisos de beat anteriores (ninguno en producción) se siguen leyendo y cerrando (`cloud-server/catalog/cowork.js`).
- **Permiso de colaboración (grant)** — Invitación pendiente, activa tras aceptación o cerrada definitivamente. La puerta asociada permite escuchar y descargar.
- **Galería mixta** — Decisión del propietario (2026-12-19): con Cowork encendido, una carpeta compartida conmigo sale junto a mis carpetas con la cara de su dueño (`GET /cowork/folders`) y al abrirla muestra sus beats (`shared=only&grant=`). En la vista por defecto con carpetas (sueltos) lo compartido no sale suelto. Al buscar, filtrar por tags o con la etiqueta fija «Shared» (`shared=only`, pseudo-faceta SHARED), los beats compartidos salen mezclados con los míos (mismo orden, búsqueda y tags; con la puntuación, por mis estrellas personales), cada uno con la ficha pública de su dueño. Nunca llevan la puntuación del dueño ni ocupan mi cuota; «Leave» (menú de la carpeta compartida) los quita (`cloud-server/catalog/cowork-gallery.js`).
- **Estrellas personales** — Decisión del propietario 2026-12-19: cada persona puntúa un beat para sí misma y solo ella ve su puntuación. Las de mis beats son `catalog_beats.rating`; las de un colaborador sobre un beat compartido, `catalog_personal_ratings` (0094, `PATCH /cowork/:grantId/beats/:beatId/rating`). Nunca cambian la puntuación del dueño, la versión del beat, el historial ni la auditoría. Se borran al cerrarse el último permiso activo entre esas dos personas y con la purga del beat (`cloud-server/catalog/cowork-ratings.js`).
- **Enlace para colaborar** — Permiso pendiente sin persona que el dueño copia como enlace (`/collab#<token>`). Dura siete días y sirve a la primera cuenta que lo acepta: en ese momento ambos quedan como amigos y el permiso pasa a activo. Uno abierto por destino; solo se guarda el hash del token.
- **Actor** — Cuenta autenticada que realiza el cambio. En una operación delegada, el dueño conserva la biblioteca y el actor usa su propia sesión.

## Tienda

Contrato en [plans/tienda/CONTRATO.md](plans/tienda/CONTRATO.md).

- **Licencia** — Una de cinco fijas (`BASIC`, `PREMIUM`, `TRACKOUT`, `UNLIMITED`, `EXCLUSIVE`); el pedido congela su precio, sus archivos y el texto del contrato (`cloud-server/store/licenses.js`).
- **Vendedor** — Productor que cobra en su propia cuenta de Stripe o de PayPal, según su país (`cloud-server/store/store.js`).
- **Pedido** — Compra de una licencia: `PENDING`, `PAID`, `DISPUTED`, `REFUNDED`, `REVOKED` o `EXPIRED`. Sin cuenta se abre con el enlace `/o/<token>` (`cloud-server/store/payments.js`, `delivery.js`).
- **IVA de la plataforma** — En los países de la UE y Reino Unido que se abran, se suma al precio y lo cobra la plataforma (`cloud-server/store/vat.js`; [cómo](plans/tienda/COMPRA-CON-IMPUESTO.md)).
