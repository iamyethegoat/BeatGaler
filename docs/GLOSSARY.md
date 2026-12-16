# Glosario de BeatGaler V1

Cada término indica dónde vive hoy en el código. Decisiones de arquitectura: [docs/adr/](adr/).

## Catálogo y biblioteca

- **Biblioteca** — Catálogo de un usuario, asociado a un vault y a una generación activa (`cloud-server/catalog/authority.js`).
- **Autoridad** — Fuente que determina los metadatos y el estado del catálogo. La autoridad nativa es PostgreSQL (`cloud-server/catalog/authority.js`).
- **Era** — Identificador del contexto de autoridad que las mutaciones versionadas deben presentar (`cloud-server/catalog/authority.js`).
- **Época** — Contador de autoridad que permite rechazar peticiones con contexto obsoleto (`cloud-server/catalog/authority.js`).
- **Generación** — Versión instantánea del catálogo de una biblioteca (`catalog_generations`); la biblioteca apunta a la activa con `active_generation_id` y las generaciones activas están protegidas contra cascadas (`cloud-server/catalog/authority.js`).
- **Beat** — Unidad del catálogo: metadatos, tags, carátula y archivos (audio, PROJECT, portada). Su forma de lectura y de proyección está en `cloud-server/catalog/beat-projection.js`; en el cliente, `src/features/library/catalog/catalogGalleryCards.ts`.
- **Versión** — Valor del beat que el cliente presenta para controlar escrituras concurrentes (`cloud-server/catalog/commands.js`, `cloud-server/catalog/beat-projection.js`).
- **Operación** — Registro durable de una intención del catálogo y de su estado o resultado (`cloud-server/catalog/commands.js`, `cloud-server/catalog/operations.js`).
- **Trabajo / cola** — Unidad de ejecución diferida de `catalog_jobs`, reclamada por el worker con lease y generación de lease (`cloud-server/catalog/operations.js`, `cloud-server/catalog/worker.js`).
- **Transacción de biblioteca** — Envoltorio SQL que aplica la política de la intención elegida: `read`, `status`, `deriveWrite`, `mutate`, `continuePurge` o `round` (`cloud-server/catalog/library-tx.js`).
- **Lápida (catálogo)** — Fila de `catalog_tombstones` que se escribe en la misma transacción que pasa un beat a PURGED, para que la salida definitiva del catálogo quede registrada (`cloud-server/catalog/purge.js`).
- **Lápida (cuenta)** — Registro de cuenta eliminada con retención configurable (`BEATGALER_ACCOUNT_TOMBSTONE_RETENTION_DAYS`) que vive en el estado local del host, no en PostgreSQL (`cloud-server/account-lifecycle.js`).
- **Cuarentena de flush** — Fila histórica de `control_plane_flush_quarantine` que registra un conflicto de vault. Mientras esté abierta, sigue restringiendo las operaciones del catálogo según su intención. El CLI `rebind-chat` puede resolverla (`cloud-server/catalog/library-tx.js`, `cloud-server/catalog/native-cli.js`).

## Cliente del catálogo

- **Sesión de importación** — Estado observable de la revisión, progreso, tarjetas provisionales y operaciones pendientes de subida (`src/features/library/catalog/catalogImportSession.ts`).
- **Edición de beat** — Interfaz de guardado, reemplazo o papelera con una lectura compartida del resultado (`src/features/library/catalog/catalogBeatEditor.ts`).
- **Sesión de consulta** — Coordinación de navegación, filtros, facetas e invalidación de Gallery (`src/features/library/catalog/catalogQuerySession.ts`).
- **Enlace de reproducción** — Conexión entre la sesión de reproducción y el motor de `useAudio` (`src/features/library/catalog/catalogPlaybackLink.ts`).

## Transporte de medios (Telegram solo guarda bytes)

- **Vault** — Chat de Telegram que guarda los bytes de la biblioteca de un usuario (`vault_id`, `chat_id`); su asignación persistente está en `cloud-server/direct-vault-assignment.js`.
- **Direct B** — Transporte de medios entre navegador y Telegram mediante una clave MTProto temporal del navegador vinculada por el Cloud (`src/features/library/catalog/catalogDirectPort.ts`, `cloud-server/catalog/direct.js`).
- **Capacidad** — Autorización de duración limitada (por defecto 10 min) que el Cloud emite para una transferencia Direct; se guarda su hash, nunca el valor. Vive en la tabla `direct_capabilities`; las transacciones de identidad la revocan al cerrar sesión, cambiar la contraseña o borrar la cuenta (`cloud-server/identity-sessions.js`, `cloud-server/identity-account-auth.js`).
- **Clave temporal MTProto** — `temp_auth_key` generada en el navegador y vinculada a una sesión MTProto con `auth.bindTempAuthKey`; nunca se devuelve al Cloud ni se mezcla con la clave permanente, `bot_token` o `api_hash`, que no llegan al navegador (`src/features/cloud/webTransportSession.ts`, `cloud-server/direct-transport-control.js`).
- **MASTER** — Sesión de usuario de Telegram del operador, usada para crear y administrar vaults y tareas internas excepcionales (`cloud-server/direct-transport-control.js`, `cloud-server/TELEGRAM-DIRECT-V5-BOTAPI.md`).
- **MANAGER** — Bot gestor que obtiene mediante la API de bots los tokens de los bots gestionados del pool (`managerBotApiCall` en `cloud-server/direct-transport-control.js`).
- **C7.8** — Regla de integridad que persiste la identidad antes de enviar y reconcilia un envío incierto sin reenviarlo a ciegas (`cloud-server/catalog/direct.js`, `src/features/library/catalog/catalogTransfer.ts`).

## Plano de control y arranque del Cloud

- **Plano de control** — Identidad, sesiones, cuentas, derechos y facturación del Cloud, distinto del catálogo. Desde E6 lo sirve el puerto de cuentas P9-B (`cloud-server/identity-authority.js`, `identity-accounts.js`, `identity-sessions.js`) con un comando SQL por mutación; `postgres-control-plane-runtime.js` solo conserva utilidades históricas de staging/restauración.
- **Autoridad del plano de control** — PostgreSQL, única: `BEATGALER_CONTROL_PLANE_AUTHORITY=postgres` obligatorio; `json` se rechaza antes de escuchar (`ACCOUNT_AUTHORITY_JSON_RETIRED`, `cloud-server/cloud-authority-boot.js`; ADR-0002). El puerto de memoria P8-A solo se inyecta en pruebas.
- **Cutover** — (Histórico, retirado del arranque en E6.) Preparación JSON→PostgreSQL con marcador `control_plane_cutovers` y `BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256`; el Cloud ya no lo exige. Quedan las utilidades de staging/restauración en `postgres-control-plane-runtime.js` y `cutover-snapshot-bundle.js`.
- **Almacén de identidad (identity-store)** — (Retirado en E6.) Índice en memoria de usuarios y sesiones por proceso. Hoy cada petición lee su fila en PostgreSQL por el puerto P9-B; no hay copia en memoria ni archivo de cuentas en `STATE_DIR`.
- **Alta pendiente** — Registro de cuentas que se completa tras verificación y se monta siempre desde `server.js`; sustituye al alta clásica de `server-core.js`, que ya no se alcanza en producción (`cloud-server/pending-signup-boundary.js`, `cloud-server/pending-signup-service.js`).
- **Contexto de arranque (cloud-boot)** — Traspaso explícito por instancia de `server.js` a `server-core.js`: guardas de rutas y servicios del catálogo, consumido una sola vez; en producción su ausencia o la de una de las 11 entradas exigidas detiene el arranque (`cloud-server/cloud-boot.js`; ADR-0003).
- **Guarda de proceso único** — Advisory lock de PostgreSQL (clave `0x424753434c4f5544`) que impide dos procesos Cloud sobre la misma autoridad (`cloud-server/single-cloud-guard.js`; ADR-0004).

## Planes

- **Free / Producer / Studio** — Nombres comerciales que ve el usuario (`label` en `cloud-server/plan-definitions.js`). Sus identificadores internos son `free`, `paid_entry` y `highest_paid`. La política de facturación y sus pruebas llaman a los dos de pago «Paid Entry» y «Highest Paid»: es el nombre interno del nivel, no texto de pantalla.
- **Tope de uso razonable** — Límite contra abusos que se aplica cuando la cuota comercial de un plan es `null` («Unlimited» en pantalla). Hoy: 5.000 beats (`FAIR_USE_MAX_BEATS`, aplicado en `cloud-server/catalog-assembly.js`).
