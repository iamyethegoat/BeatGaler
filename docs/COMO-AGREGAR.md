# Cómo cambiar o añadir algo

Dónde se toca cada cosa y en qué orden. Cómo encajan las piezas: [ARQUITECTURA.md](ARQUITECTURA.md). Palabras propias: [GLOSSARY.md](GLOSSARY.md).

## Quiero cambiar… → abre

En la columna Web las rutas empiezan en `src/`; en la del servidor, en `cloud-server/`.

| Qué | Web | Servidor |
| --- | --- | --- |
| Tarjeta de un beat | `components/BeatCard.tsx`, su menú `CardMenu.tsx`, portada `Artwork.tsx`. En el perfil público: `features/profile/PublicBeatGrid.tsx` | `catalog/beat-projection.js` (qué datos llegan) |
| Reproductor | `components/Player.tsx` (computadora), `features/phone/PhonePlayer.tsx` (teléfono), sonido `hooks/useAudio.ts` | `catalog/playback.js`, `catalog/media.js` |
| Editor de un beat | `components/Drawer.tsx` y `components/drawer/`; varios a la vez: `BulkEdit.tsx` | `catalog/beat-edit.js`, `catalog/metadata-rules.js` |
| Cabecera, búsqueda, orden, selección | `features/library/shell/`; barra de tags: `features/design/GALLERY/TagNavigation.tsx` | `catalog/list-request.js`, `catalog/list-sql.js` |
| Teléfono | `features/phone/`, `design-system/phone.css`; qué es un teléfono: `lib/phone.ts` | — |
| Perfil público | `features/profile/PublicProfilePage.tsx`; «My profile»: `MyProfile.tsx` | `catalog/public-gallery.js`, `catalog/profiles.js` |
| Tienda | `features/store/`: `buy` (comprar), `pay`, `orders` (lo comprado), `seller` (vender), `sales` | `store/` |
| Planes: límites, precios, textos | `features/billing/PlansView.tsx`, `billingPresentation.ts` | `plan-definitions.js`, `billing-commercial-catalog.js` |
| Correos | — | `account-email-ses.js` (todos los textos, también para Resend) |
| Subir beats | `components/AddBeatModal.tsx`, `features/library/catalog/catalogTransfer.ts`; carpetas enteras: `features/import/bulk/` | `catalog/operations.js`, `catalog/transfer-*.js` |
| Quién escucha o descarga | — | `catalog/doors.js`; qué sale en público: `catalog/public-visibility.js` |
| Colores, tamaños, botones, capas | [DESIGN.md](DESIGN.md) dice el archivo de cada uno | — |
| Un texto | Búscalo en `src/`: está en el componente que lo pinta. Portada y legales: `features/design/LANDING/` | Mensajes de error: junto a su código |

## Recetas

### Una ventana nueva en la galería

1. Crea el componente en `src/features/<función>/` con `ObjectLayer` y, dentro, `GlassObject`. Ya traen el velo, Escape, pulsar fuera y la hoja del teléfono: no los programes.
2. Decláralo en `src/features/library/catalog/GalleryWindows.tsx`: `const Mia = later(() => import("…").then((module) => module.default));` (`src/components/later.tsx`). Así no pesa al abrir la página y avisa si no carga. Si se usa mucho, añádelo a `GALLERY_WINDOWS` y se trae en un rato libre.
3. El estado «abierta» vive en el hook de su función (como `useSelling.tsx`) o en `useCatalogGalleryScope.ts`. Píntala solo si está abierta.
4. Para un menú o algo que no sea una ventana: `useDismiss` (`src/design-system/useDismiss.ts`), nunca un `keydown` o `pointerdown` propio. Una decisión encima de otra ventana: `OverLayer`.
5. Prueba en `tests/component-dom/`: se abre, hace lo suyo, se cierra con Escape.

### Un dato nuevo del beat, de punta a punta

El beat entero se guarda como documento (`legacy_json`). Una columna solo hace falta para enseñar el dato en la lista, ordenar o buscar. Sigue el rastro de `bpm`.

1. **Migración** (si hay columna): `cloud-server/migrations/NNNN_nombre.sql`, con el número siguiente, entre `BEGIN;` y `COMMIT;`. Los beats de antes no tienen el dato: columna con valor por defecto o que admita vacío. El Cloud la aplica al arrancar. Una aplicada no se edita jamás.
2. **Regla:** `catalog/metadata-rules.js`: el nombre en `PATCH_FIELDS` y su comprobación en `validatePatch`. Con eso lo admiten editar, editar varios, subir, el historial y quien colabora.
3. **Guardar y leer:** `catalog/beat-projection.js`: `DOC_KEYS` y `nativeBeatDocument`. Con columna, además `projectBeat`, la lista `METADATA` o `DISPLAY` (y recontar los `$n` de `PATCH_SQL`, `REPLACE_SQL` e `IMPORT_SQL`), `BEAT_DISPLAY` y `beatFields`. Para ordenar: `list-request.js` y `list-sql.js`. Para buscar: `searchText`.
4. **¿Lo ven otros?** Solo si se decide: `public-gallery.js`, `share-public.js`, `share-store.js`, `inbox-send.js`, `saved-copies.js` y `store/checkout.js` escriben sus campos uno a uno, y en la Web `publicProfileApi.ts`, `sharesApi.ts` y `src/share/shareApi.ts` los leen. Si no los tocas, no sale.
5. **Contrato:** `catalog/api-manifest.json`: lo que devuelve `GET /beats` y lo que admite `PATCH /beats/:id`.
6. **Cliente:** `src/types/index.ts` y `src/domain/beat.ts`; en `src/features/library/catalog/`, `catalogApi.ts`, `catalogCommandsApi.ts`, `catalogMutations.ts` (`beatFromCatalogDetail`, `metadataPatch`, `importBeat`) y `coworkBeatEdit.ts`. La misma regla del paso 2, en `src/lib/metadataValidation.ts`. Si viene dentro del archivo: `features/import/` y `features/audio/mp3Metadata.ts`. Si el invitado también lo tiene: `features/guest/guestBeatBox.ts`.
7. **Pantalla:** `components/drawer/BeatFields.tsx` y `useBeatEdit.ts` (lo comprueba al guardar), y sin falta `components/EditConflict.tsx` (`editChanges` y `reapplyEdits`: si falta, el cambio se pierde en un conflicto) y `FIELD_LABELS` de `BeatHistory.tsx`. La primera pantalla sale de una caché del navegador: acepta que el dato aún no venga.
8. **Pruebas:** `catalog-metadata-rules.test.cjs`, `catalog-commands.integration.cjs` y `catalog-patch-replace-equivalence.integration.cjs` en `cloud-server/tests/catalog/`; `catalogMutations.test.ts` y `webBeatEditDrawer.test.tsx` en `tests/component-dom/`.

### Una ruta nueva del servidor

1. La lógica, en el módulo de su área (`catalog/`, `store/`, `social/`, `looks/`). Para la base de datos del catálogo, `catalog/library-tx.js`: `read` para leer, `mutate` para escribir.
2. Una fila en la tabla de su área: `catalog/routes-*.js`, `social/routes.js`, `looks/routes.js` o `store/routes.js`. La sesión, el CSRF y los errores ya están puestos; el usuario sale siempre de la sesión, nunca del cuerpo.
3. Su entrada en el `api-manifest.json` del área (la tienda usa [su contrato](plans/tienda/CONTRATO.md)): una prueba falla si la ruta y el manifiesto no coinciden. Las de cuentas van además en `account-route-inventory.js`, con sus guardas.
4. Si se puede apagar: bandera en `catalog/config.js` y armado en `catalog-assembly.js`. Apagada responde 404.
5. En la Web, un método en el cliente de su función, sobre `createCatalogHttp` (`catalogHttp.ts`).

### Un correo nuevo

1. El texto, en `EMAIL_TEMPLATES` de `cloud-server/account-email-ses.js`.
2. Quién lo manda: si la persona espera delante, directo, como `app_link` en `account-email-routes.js`. Si no puede perderse, por una cola: `moderation-mail.js` para avisos (`TEMPLATE_OF` y una migración que admita el tipo, como la 0126), `identity-delivery-outbox.js` para códigos de cuenta, `store/delivery.js` para compras. Nunca dentro de una transacción, y desde una cola siempre con `idempotency_key`.
3. Prueba en `account-email-resend.test.cjs`. Para verlo: [prueba manual](operations/PRUEBA-MANUAL.md), página `/correo`.

### Un aviso o un texto

1. En la galería: `notify(successNotice("…"))`, `errorNotice`, `progressNotice` o `infoNotice` (`src/lib/notice.ts`). En otra página: `<FloatingNotice>`.
2. Un rechazo del servidor se reconoce por su código (`codeOf`), nunca por su texto.
3. La Web habla en inglés, breve, y dice «Galer Cloud», nunca el proveedor de los archivos. Busca el texto viejo también en `tests/`.

## Ya existe: no lo repitas

| Para | Usa |
| --- | --- |
| Botones, campos, menús, listas, ventanas, iconos | `src/design-system/components/` |
| Cargar algo después · cerrar con Escape o fuera | `src/components/later.tsx` · `src/design-system/useDismiss.ts` |
| ¿Es un teléfono? · anchos de pantalla | `src/lib/phone.ts` · `src/design-system/screens.ts` |
| Preguntar antes de hacer algo · copiar · descargar | `src/lib/dialog.ts` · `copyText.ts` · `saveBlob.ts` |
| «9 beats», «3:07» · esperar y cancelar · leer y refrescar | `src/lib/words.ts` · `async.ts` · `useLiveRead.ts` |
| Hablar con el servidor · guardar en el navegador | `catalogHttp.ts` · `catalogIdb.ts` (en `src/features/library/catalog/`) |
| Servidor: transacción · orden repetida · entradas · errores · tareas cada rato | `catalog/library-tx.js` · `catalog/requests.js` · `catalog/inputs.js` · `error-log.js` · `periodic-pass.js` |

## No se toca sin permiso

Lista completa: [CLAUDE.md, apartado 7](../CLAUDE.md).

1. El envío de archivos, su cifrado y la regla de no reenviar a ciegas; ningún archivo pasa por el Cloud.
2. Sesión, CSRF (`webFetchBoundary.ts`) y las guardas de cuentas.
3. Cobros, derechos pagados y entrega de compras.
4. Migraciones ya aplicadas, protecciones de la base de datos y todo borrado de archivos o cuentas.
5. El aspecto aprobado de portada, galería, tarjetas, barra de tags y reproductor.

## Cómo probar

Desde una carpeta sin `.env`: los programas de prueba se niegan si lo hay.

| Tocaste | Comando |
| --- | --- |
| Una pantalla | `npm run test:typecheck` y `npx vitest run tests/component-dom/<archivo>` |
| Estilos | `npx vitest run tests/node/styles.test.mjs` y míralo en computadora y teléfono |
| El catálogo del servidor | `node scripts/catalog-check.cjs unit` |
| Cuentas, cobros, tienda o social | `node scripts/run-cloud-tests.mjs` |
| SQL o una migración | Sube tu rama `local/…`: GitHub lo prueba con PostgreSQL |
| Algo que se usa con la mano | `node scripts/prueba-manual.cjs` ([guía](operations/PRUEBA-MANUAL.md)) |

Antes de unir a `main`, el trabajo «CI completo» de GitHub tiene que estar en verde.
