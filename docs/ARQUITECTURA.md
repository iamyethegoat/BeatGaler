# Arquitectura de BeatGaler

Cómo está hecho hoy. [Glosario](GLOSSARY.md) · [decisiones](adr/) · [despliegue](operations/DEPLOY-AWS.md) · [restauración](operations/POSTGRES-RESTORE.md) · [tienda](plans/tienda/CONTRATO.md) · [diseño](DESIGN.md). Si este documento y el código no coinciden, manda el código.

## Piezas

| Pieza | Código | Qué hace |
| --- | --- | --- |
| Web | `src/`, `index.html`, `share.html` | Interfaz (Vite + React). Dos entradas: la app y la página ligera de un enlace compartido o de una compra. |
| Cloud | `cloud-server/server.js` | API HTTP (Express): cuentas, planes, catálogo, compartir, social, tienda. Un solo proceso por base de datos ([ADR-0004](adr/0004-un-solo-proceso-cloud-por-autoridad.md)). |
| Worker | `cloud-server/catalog-worker.js` | Proceso aparte: verifica y confirma subidas, prepara conjuntos, lotes y purgas. Sin él las subidas no terminan. |

## Quién guarda cada dato

| Dato | Autoridad |
| --- | --- |
| Cuentas, sesiones, catálogo, versiones, permisos, operaciones, pedidos, claves de archivo (envueltas) | PostgreSQL |
| Bytes de audio, portadas, PROJECT y MAIN (cifrados en el navegador) | Telegram. La Web visible lo llama «Galer Cloud». |
| Suscripciones: hechos de cobro | Polar; el acceso que dan se decide en PostgreSQL |
| Ventas de la tienda: el dinero | Stripe o PayPal, en la cuenta del productor; el pedido y la licencia, en PostgreSQL |
| Interfaz y cachés (IndexedDB) | Navegador. La galería de invitado (`/create`) vive solo ahí. |

## Principios

- Ningún byte de archivo pasa por el Cloud: viaja navegador ↔ Telegram (Direct B) y el Cloud solo autoriza y anota metadatos.
- **C7.8, integridad de envío:** la identidad del envío se guarda antes de enviar; un envío de resultado incierto se reconcilia y nunca se repite a ciegas.
- La eliminación definitiva saca el beat del catálogo en SQL; la limpieza física en Telegram es posterior y exige un journal que en producción no está configurado.
- Ninguna espera a un proveedor dentro de una transacción SQL.
- Un archivo de un beat se cifra con su propia clave (formato BGE1); muchas bibliotecas comparten los mismos canales («cajones», [ADR-0005](adr/0005-cajones-cifrado-puertas.md)). Los separan PostgreSQL y el cifrado.

## Cloud (`cloud-server/`)

### Arranque y HTTP

`server.js` compone la base de datos, las cuentas, los cobros y el catálogo y los entrega a `server-core.js` (rutas y servidor) por `cloud-boot.js`, una sola vez ([ADR-0003](adr/0003-contexto-de-arranque-por-instancia.md)). `catalog-assembly.js` arma los servicios del catálogo según las banderas y `catalog-boot.js` monta los routers. Alrededor: `security-headers.js`, `http-containment.js`, `account-route-guards.js`, `single-cloud-guard.js`, `runtime-env.js`, `state-dir.js`, `runtime-operability.js`, `operations-*.js`, `periodic-pass.js`, `postgres-*.js` y `migrations/`.

### Áreas

| Área | Archivos | Entrada HTTP |
| --- | --- | --- |
| Identidad (cuentas, sesiones, MFA, proveedores) | `identity-*.js`, `session-*.js`, `password-kdf.js` | — |
| Rutas de cuentas y alta | `account-*.js`, `pending-signup-*.js`, `signup-activation-coordinator.js`, `email-verification-authority.js`, `oauth-flows.js`, `auth-*.js` | `/auth/*`, `/account/*` |
| Correo | `account-mail-worker.js`, `account-email-*.js` (Resend; SES alternativo), `moderation-mail.js` | — |
| Planes y acceso | `plan-definitions.js`, `access-runtime.js`, `access-grant-store.js`, `beta-testers.js` | `/plans/*`, enlaces beta |
| Cobro de planes (Polar) | `billing-*.js` | `/billing/*`, webhook de Polar |
| Catálogo y biblioteca | `catalog/` | `/catalog/v1` |
| Compartir sin cuenta | `catalog/share-*.js`, `visitor-direct.js`, `door*.js` | `/share/v1` |
| Amigos e Inbox | `social/` | `/social/v1` |
| Foto de perfil por capas | `looks/` | `/looks/v1` |
| Tienda | `store/` | `/store/v1`, `/webhooks/stripe-connect`, `/webhooks/paypal` |
| Transporte Telegram | `direct-transport-control.js`, `catalog-gateway-runtime.js`, `catalog-telegram-transport.js`, `drawer-*.js`, `master-storage*.js` | — |
| Herramientas de operador | `operator/`, `scripts/` | — |

### Cobro de planes (`cloud-server/billing-*.js`)

| Tema | Módulos `billing-…` |
| --- | --- |
| Polar | `polar-config` (entorno), `polar-prices` (precio de cada plan), `polar` (cliente), `provider-records` (lo que dice), `provider-actions` (lo que se le pide) |
| Comprar | `checkout-persistent` (un intento a la vez, sin pagar dos veces), `checkout-request` |
| Saber qué se pagó | `webhook-durable` (bandeja de avisos), `order-projection`, `reconciliation` (relee Polar por si faltó un aviso) |
| La suscripción | `subscription-store` (la única que escribe suscripciones y clientes), `lifecycle` (qué hace cada aviso de suscripción: plan, estado y gracia por impago) |

### Catálogo (`cloud-server/catalog/`)

| Tema | Módulos |
| --- | --- |
| Base | `authority` (era/época, bloqueo de biblioteca, guardas), `contract`, `inputs` (comprobaciones de entrada), `config`, `library-tx` (única forma de abrir una transacción), `queue`, `requests` (`once`: repetir una orden sin efecto doble) |
| Leer | `queries` (puerta de entrada), `list-request` (qué se pide), `list-sql`, `list-page` (paginación única), `beat-list`, `facet-list`, `query-sets`, `cursor` |
| Editar | `commands` (puerta de entrada), `beat-edit`, `trash`, `selection`, `bulk-operations` y `bulk-step` (órdenes por lotes), `operation-log`, `metadata-rules`, `name-uniqueness`, `beat-projection`, `facets`, `folders`, `playback` |
| Archivos | `operations` (puerta de entrada de subida y reemplazo) con `transfer-*` (preparar, enviar, instalar, cancelar), `jobs` (cola del worker), `direct` con `direct-session` y `direct-tickets`, `file-keys`, `media`, `drawers`, `prefix-packs` (MAIN), `purge` con `purge-catalog` y `purge-cleanup`, `transport-gateway`, `worker`, `backup` |
| Acceso ajeno | `doors` (la única regla de quién escucha o descarga), `door-store`, `door-tokens`, `shared-media`, `share-store`, `share-public`, `share-limits`, `visitor-direct`, `saved-copies`, `inbox-send` |
| Perfil público | `profiles`, `handle-rules`, `social-profiles`, `public-gallery`, `public-visibility` (el único predicado de «sale en público»), `public-routes`, `moderation` (denunciar y apelar), `moderation-desk` (el operador decide) |
| Historial y Cowork | `history*`, `cowork*` |
| Publisher | `publisher-presets`, `publish-permits` |
| HTTP | `routes` monta las tablas de `routes-*` y `public-routes`; `http` lee cabeceras, responde y traduce errores; `share-routes`; contratos en `api-manifest.json` y `share-api-manifest.json` |

`library-tx.js` fija la política por intención (`read`, `status`, `deriveWrite`, `mutate`, `continuePurge`, `round`): qué bloquea, qué rechaza en cuarentena o biblioteca congelada y con qué plazos.

### Banderas

Cada función opcional se enciende con una variable; apagada, sus rutas responden 404 (`catalog/config.js`). `BEATGALER_DOORS_ENABLED` (puertas, enlaces, perfiles) es requisito de `SOCIAL` y `STORE`; `COWORK` exige además `HISTORY` y `SOCIAL`; `LOOKS` es independiente. Sus valores en producción están en el archivo de entorno del servidor, no en el repositorio.

## Tienda (`cloud-server/store/`, `src/features/store/`, `src/share/`)

Cada productor cobra en su propia cuenta: **Stripe Connect** donde Stripe llega y **PayPal** en los demás países que se abran. BeatGaler no cobra comisión. Qué países compran, venden o usan PayPal lo dicen variables de entorno; el código no lleva ninguna lista.

| Módulo | Responsabilidad |
| --- | --- |
| `licenses` | Las 5 licencias y el texto del contrato (`license-v3.en.md`, `store-terms-v3.en.md`) |
| `sellers`, `offers`, `checkout`, `order-lists` | Alta del vendedor; licencias y precios de un beat; comprar; compras y ventas de una cuenta. `store` solo los junta |
| `payments`, `webhooks` | Qué le hace un pago a un pedido; bandeja de avisos |
| `delivery`, `order-files`, `order-link`, `buyer-copy` | Entrega de los archivos congelados, su enlace y la copia del comprador con cuenta |
| `providers` | **La forma de un proveedor de pago.** El resto de la tienda solo usa esa forma; la lista de proveedores está en `index` |
| `stripe-provider`, `stripe`, `stripe-notices` | Stripe: proveedor, cliente HTTP sin SDK y sus avisos |
| `paypal-provider`, `paypal`, `paypal-orders`, `paypal-close` | PayPal: lo mismo. Aprobar no cobra: cobra el servidor. Se enciende con `BEATGALER_STORE_PAYPAL_COUNTRIES` |
| `vat`, `tax-payment`, `paypal-tax`, `tax-report` | **Europa:** IVA de la UE y Reino Unido sumado al precio, que cobra la plataforma ([cómo](plans/tienda/COMPRA-CON-IMPUESTO.md)). Apagado con `BEATGALER_STORE_TAX_COUNTRIES` vacía |

Añadir un proveedor: su archivo con esa forma, su línea en `index`, su ruta de avisos en `providers` y una migración que admita su nombre en `store_sellers`, `store_orders` y `store_order_taxes`.

El pedido congela precio, archivos y contrato. El comprador sin cuenta usa el enlace `/o/<token>`; con cuenta puede guardarse la copia. Detalle: [contrato](plans/tienda/CONTRATO.md) · [apertura](plans/tienda/APERTURA.md).

## Web (`src/`)

`main.tsx` → `app/WebExperience.tsx` elige por ruta: portada y legales, autenticación (`features/auth`), galería, invitado (`features/guest`), perfil público (`features/profile`). `share/main.tsx` es la entrada de `/p/`, `/l/` y `/o/`.

| Carpeta | Contenido |
| --- | --- |
| `features/library/catalog` | La galería sobre el catálogo: API, almacenes, subida, reproducción, papelera (abajo) |
| `features/library/shell` | Cabecera, menús, búsqueda y barra de selección |
| `features/cloud` | Worker de transporte hacia Telegram, claves temporales y sesión |
| `features/import`, `analysis`, `audio` | Leer y agrupar archivos, WAV → MP3, BPM y key, ID3 |
| `features/publishing` | Publicar en YouTube desde el navegador |
| `features/sharing`, `social`, `profile`, `looks`, `store`, `billing`, `moderation` | Una carpeta por función |
| `features/phone`, `lib/phone.ts` | La interfaz de teléfono |
| `components`, `design-system`, `styles`, `features/design` | Piezas de interfaz, portada y galería |
| `lib`, `platform`, `hooks`, `domain`, `types` | Base compartida |

### Galería sobre el catálogo

| Grupo | Módulos |
| --- | --- |
| Composición | `catalogComposition`, `LibraryCompositionGate`, `catalogLibraryProvider`, `catalogServiceLifecycle`, `CatalogAppShell` |
| Datos | `catalogApi`, `catalogCommandsApi`, `catalogQueryIdentity`, `catalogQueryStore` (bloques; nunca la biblioteca entera en memoria), `catalogInteractionStore`, sesiones `catalogQuerySession` / `catalogImportSession` |
| Vista | `CatalogVirtualGallery`, `useCatalogVirtualRows`, `CatalogBeatCards`, `catalogGalleryCards` |
| Archivos | `catalogMutations`, `catalogTransfer`, `catalogFilePrep`, `catalogFileCipher`, `catalogBeatEditor`, `catalogDownloads` |
| Medios | `catalogDirectPort` / `catalogDirectCore`, `catalogMediaClient`, `catalogStreamSource`, `catalogPrefixCache`, `catalogArtworkCache`, `catalogMainPack` |
| Reproducción | `catalogPlaybackSession`, `catalogPlaybackSets`, `catalogPlaybackLink` |

`features/auth/webFetchBoundary.ts` es el único reemplazo de `window.fetch` (CSRF y credenciales).

### Gallery: comportamiento aprobado

- La Gallery es una sola rejilla virtualizada y consulta globalmente en PostgreSQL.
- Cambiar de filtro no corta la canción; anterior y siguiente pasan a los nuevos resultados y la cola manual tiene prioridad.
- Cambiar búsqueda o filtros borra la selección y avisa solo si había algo seleccionado; cambiar el orden la conserva.
- Shuffle no repite hasta terminar la ronda.
- Renombrar un tag afecta también a la papelera sin restaurar nada.

## Flujos

**Editar:** `Drawer` → `catalogBeatEditor` → `PATCH /catalog/v1/beats/:id` → `commands.patchBeat` (idempotencia y versión esperada) → `beat-projection` → evento y revisión.

**Subir:** `AddBeatModal` → `catalogImportSession` → `catalogTransfer`: `POST /operations` registra intención, cuota y partes; por parte, `send-ticket` guarda la identidad del envío antes de enviar; el navegador manda los bytes cifrados a Telegram y entrega el recibo; el worker verifica y `operations.commitOperation` confirma en PostgreSQL.

**Comprar:** perfil público → `POST /store/v1/public/checkout` → pago en Stripe o PayPal → aviso o relectura → `payments` → `delivery` congela los archivos y manda el enlace.

## Añadir una función

1. Tabla o columna: migración nueva en `cloud-server/migrations/` (las aplicadas no se editan).
2. Servidor: módulo en el área que toque, ruta en su `routes.js` y su entrada en el `api-manifest.json`; si es opcional, bandera en `catalog/config.js` y armado en `catalog-assembly.js`.
3. Web: carpeta en `src/features/<función>/`.
4. Pruebas: `cloud-server/tests/` y `tests/`.
