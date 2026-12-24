# Tienda de beats (Ola 7) — contrato del servidor

**Estado:** servidor completo detrás de `BEATGALER_STORE_ENABLED` (apagada por defecto: toda ruta de la tienda responde 404 y nada más cambia). Probado con dobles; contra Stripe real, solo en modo de prueba y solo lo que dice §11. Cómo abrirla: [APERTURA.md](APERTURA.md).

Este documento es lo que la Web necesita para construirse en paralelo. Si algo no cuadra con el código, manda el código (`cloud-server/store/`).

## 1. Modelo

- Cada productor cobra con **su cuenta**: de Stripe (Connect, cuenta v2 con panel completo, cargo directo) o, en los países a los que Stripe no llega, de PayPal (§13). Una sola, según su país. BeatGaler no toca el precio; solo cobra el IVA donde lo hay ([COMPRA-CON-IMPUESTO.md](COMPRA-CON-IMPUESTO.md)). Comisión: `PLATFORM_FEE_BPS = 0` en `store/licenses.js`; es el único valor que habría que cambiar para cobrarla.
- 5 licencias fijas. El productor elige cuáles vende en cada beat y a qué precio (centavos de USD, 100–1 000 000).

| tier | sugerido | necesita | incluye si el beat lo tiene | plazo |
|---|---|---|---|---|
| `BASIC` | 2900 | MP3 | – | 10 años |
| `PREMIUM` | 4900 | MP3, WAV | – | 10 años |
| `TRACKOUT` | 9900 | MP3, WAV, STEMS | – | 10 años |
| `UNLIMITED` | 19900 | MP3, WAV | STEMS | 10 años |
| `EXCLUSIVE` | 49900 | MP3, WAV | STEMS; PROJECT si `includeProject` | lo que dure el derecho de autor; 15 años si el productor está en México |

- Se ofrece una licencia solo si: el beat es público, no es una copia, el vendedor está `READY`, no hay exclusiva vendida y **el beat tiene los archivos que esa licencia necesita** (`MASTER` = MP3; `FILES:n` con rol `WAV` o `STEMS`; `PROJECT`). Lo que se incluye «si lo tiene» nunca impide vender: `files` dice exactamente lo que recibe el comprador, igual en la oferta, el contrato, el pedido y la entrega.
- Importe, archivos, vendedor y contrato los fija el servidor. El cliente manda lo que eligió y lo que vio; si ya no coincide, 409.
- **Samples sin limpiar.** El productor declara, beat por beat, si lleva samples sin limpiar (`store_beat_samples`). Se puede vender así: el comprador ve «Contains uncleared samples» antes de pagar y en su pedido, y el contrato que acepta lo explica: licencia solo lo que es del productor y no se puede publicar la canción (ni usar Content ID) hasta limpiarlos. El pedido congela lo declarado; cambiarlo después no toca compras hechas. Los sonidos royalty-free no cuentan.

## 2. Textos legales (borradores, sin abogado)

- Contrato de licencia: `cloud-server/store/license-v3.en.md` (lo que hay entre `INICIO` y `FIN`). Es la única fuente: `licenses.renderTerms` lo rellena y el pedido guarda el texto final (Markdown), su versión (`v3`) y su SHA-256. Nunca se regenera: los pedidos anteriores conservan su texto. Los textos v2 están en el historial de git.
- Condiciones de la tienda: `cloud-server/store/store-terms-v3.en.md`. La firma del productor guarda `SELLER_TERMS = { version, sha256 }`, la huella de la plantilla del contrato más estas condiciones.
- Cambiar cualquiera de los dos es subir `TERMS_VERSION`: los productores vuelven a firmar (`SIGNATURE_REQUIRED`). Hasta que firman no se ofrece nada suyo; los pagos ya empezados terminan con el contrato que se aceptó.
- Los textos de las casillas y de «país no disponible» están al final de `store-terms-v3.en.md`.

## 3. Configuración

| Variable | Qué es |
|---|---|
| `BEATGALER_STORE_ENABLED` | `true` enciende la tienda. Exige `BEATGALER_DOORS_ENABLED`. |
| `STRIPE_SECRET_KEY` | Clave secreta de la plataforma. Sin ella: 503 `STORE_PAYMENTS_UNAVAILABLE` al vender o comprar. |
| `STRIPE_CONNECT_WEBHOOK_SECRET` | Secreto del endpoint de webhooks de Connect (`whsec_…`). Sin él o con otra forma: pagos cerrados, como sin clave. |
| `BEATGALER_STORE_BUYER_COUNTRIES` | Países abiertos a compradores (ISO de 2 letras, comas). **Vacía = nadie compra.** |
| `BEATGALER_STORE_SELLER_COUNTRIES` | Países abiertos a vendedores. **Vacía = nadie vende.** |
| `BEATGALER_STORE_SELLER_HANDLES` | Vendedores concretos fuera de esa lista: `handle:PAÍS` separados por comas. Solo salta nuestra lista; Stripe sigue decidiendo. Vacía = sin excepciones. |
| `BEATGALER_STORE_PAYPAL_COUNTRIES` | Países cuyos productores cobran con PayPal. En uno que esté también en la de vendedores (o en una excepción) gana Stripe. **Vacía = PayPal apagado.** |
| `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID` | La app de PayPal y el id de su destino de avisos (§13). Si falta una: PayPal apagado y se avisa en el registro. |
| `BEATGALER_STORE_TAX_COUNTRIES` | De los países de compradores, los que pagan IVA además del precio (UE y Reino Unido; `store/vat.js`). **Vacía = nada de impuestos: todo como antes.** |
| `STRIPE_PUBLISHABLE_KEY` | Clave pública de la plataforma (`pk_…`, no es secreta), del mismo modo que la secreta. Solo hace falta con países con IVA; sin ella esos países quedan cerrados. |
| `BILLING_WEB_ORIGIN` | Ya existe. Origen de la Web para las páginas de vuelta. |

**Producción:** las dos claves de Stripe no se escriben en ningún archivo. Con `BEATGALER_STORE_ENABLED=true`, `deploy/aws/beatgaler-start.sh cloud` las lee del secreto `beatgaler/prod/stripe` de Secrets Manager, un JSON con `STRIPE_SECRET_KEY` y `STRIPE_CONNECT_WEBHOOK_SECRET`; si falta el secreto o una de las dos, el Cloud **arranca igual con los pagos cerrados** (registro: `WARNING: the store is on but…` y `store=no-payments`; vender y comprar responden 503). Lo mismo si la clave está mal formada o, en producción, no es una clave real (`_live_`). Con la tienda apagada no lo consulta. La clave de prueba va aparte (`beatgaler/test/stripe`) y producción nunca la lee.

Las dos listas de países son independientes y son decisión del propietario; no hay ninguna en el código.

**Países de un pedido.** Se guardan tres: el que declara el comprador antes de pagar (`buyer_country`, el único que decide si puede comprar), el de la dirección de facturación que recoge la página de Stripe (`billing_country`, y `billing_region` = el estado) y el del banco que emitió la tarjeta (`card_country`). El país de la IP no se guarda: el proyecto no tiene de dónde sacarlo.

**Si la tarjeta es de un país cerrado y distinto del declarado** — propuesta, la más simple: la venta sigue y queda anotada (`COUNTRY_MISMATCH` en `store_order_events`, con los dos países) para que el operador la vea. No se devuelve el dinero solo: una tarjeta extranjera no prueba dónde vive el comprador, y el cobro ya está hecho en la cuenta del productor. La alternativa (devolución automática) usa el mismo camino que la segunda exclusiva; es decisión del propietario.

**Con países con IVA** (`BEATGALER_STORE_TAX_COUNTRIES`), si la tarjeta o la dirección son de un país con IVA y el comprador declaró otro, no se entrega sin impuesto: el pedido pasa a `REVOKED` (`COUNTRY_MISMATCH`) y el dinero se devuelve solo.

**Cuentas conectadas (Accounts v2).** Stripe rechaza `POST /v1/accounts` en plataformas nuevas, así que no hay camino v1. La cuenta se crea con `POST /v2/core/accounts` (configuración `merchant`, pagos con tarjeta pedidos, panel completo, comisiones y pérdidas a cargo de Stripe y de la cuenta, nombre visible obligatorio para Checkout; y ya rellena con lo que sabemos para que el alta no lo pregunte: web = su perfil público, qué vende, categoría 5815 y texto del cargo `BEATGALER <@>`; nada privado, y si Stripe rechaza esos datos opcionales la cuenta se crea sin ellos), el enlace de alta con `POST /v2/core/account_links` y el estado se lee con `GET /v2/core/accounts/:id`. El cobro (`/v1/checkout/sessions`) y la devolución (`/v1/refunds`) siguen siendo v1 con la cabecera `Stripe-Account`: funcionan igual sobre una cuenta v2. Toda llamada lleva una sola versión de API: `2026-12-16.endive` (`store/stripe.js`). `account.updated` solo avisa: el estado se relee siempre de Stripe. Si Stripe no abre cuentas en ese país, o la abre pero nunca dejará cobrar con tarjeta, el alta responde 409 `COUNTRY_NOT_AVAILABLE` con `detail: { role: 'SELLER', provider: true }` y no se guarda nada que venda.

**Productores que ya tienen Stripe.** El alta actual (crear la cuenta conectada y enviar al productor al alta alojada por Stripe) es el camino que Stripe recomienda. Quien ya usa Stripe entra con su mismo usuario y puede reutilizar los datos de su negocio en vez de escribirlos otra vez ([hosted onboarding](https://docs.stripe.com/connect/hosted-onboarding)), pero el resultado es **una cuenta nueva bajo su mismo usuario**, no su cuenta de siempre; la documentación no dice que se pueda enlazar la existente por este camino. Conectar la cuenta que ya existe solo se puede con OAuth ([OAuth para Standard](https://docs.stripe.com/connect/oauth-standard-accounts)), que sigue disponible pero Stripe «no recomienda para plataformas nuevas». **No se ha cambiado de camino**, por dos razones: con OAuth la plataforma recibe acceso de lectura y escritura a toda la cuenta del productor (sus otros cobros y clientes incluidos), y añade piezas (un identificador de cliente, una vuelta con código y su comprobación). La pantalla «Connect Stripe» no cambia. Si el propietario prefiere OAuth, lo que cambiaría: `POST /seller/onboarding` devolvería la URL de autorización de Stripe y haría falta una ruta nueva de vuelta que canjee el código; el resto (cargo directo, webhooks, estados) queda igual. Por comprobar en modo de prueba: qué ve exactamente un productor que ya tiene cuenta.

## 4. Rutas con sesión — `/store/v1`

Misma sesión y CSRF que `/catalog/v1`. Errores: `{ error, code, detail }`. Las que escriben en la biblioteca llevan `X-Catalog-Era` y `X-Catalog-Epoch`.

| Ruta | Cuerpo → respuesta |
|---|---|
| `GET /seller` | `{ seller: Seller \| null, feeBps, currency, paymentsConfigured, sellerCountries: [ISO] (los abiertos más los de mi excepción, si tengo), paypalCountries: [ISO] (de esos, los que cobran con PayPal), sellerTerms: { version, sha256 } }` |
| `POST /seller/onboarding` | `{ country, legalName, accept: true, termsVersion }` → `{ url }` (alta de Stripe o, en un país de PayPal, la orden de 1 USD de §13, que nunca se cobra; `null` si su cuenta ya cobra: solo ha vuelto a firmar). **Es la firma del productor** (versión, huella, fecha, IP y navegador). Repetible: renueva la firma y, si aún no cobra, da un enlace nuevo. `country` solo cuenta la primera vez. |
| `POST /seller/refresh` | → como `GET /seller`, tras releer la cuenta en Stripe (al volver del alta). |
| `POST /seller/paypal` | sin cuerpo → como `GET /seller`. La vuelta de PayPal: conecta la cuenta que aprobó. |
| `GET /seller/sales` | `{ sales: [{ orderId, status, beatId, beatName, tier, amountMinor, feeMinor, currency, buyerName, buyerUserId, paidAt, closedAt }] }` |
| `GET /listings` | `{ currency, listings: [{ beatId, fromMinor, tiers: [tier] }] }` (mis beats con precio) |
| `GET /beats/:beatId/listing` | `{ listing: Listing, sellerState, suggested: { tier: priceMinor } }` |
| `PUT /beats/:beatId/listing` | `{ tiers: { BASIC: { priceMinor? }, … }, includeProject?, samples? }` → como el GET. Deja a la venta exactamente esas licencias (`{}` = ninguna). Sin `priceMinor`, el sugerido. `samples` (booleano): si lleva samples sin limpiar; ausente = como estaba. |
| `POST /checkout` | `Checkout` → `{ orderId, checkoutUrl, orderPath }` (`email` opcional: por defecto el de la cuenta) |
| `GET /orders` | `{ orders: [{ orderId, status, beatId, beatName, bpm, key, tier, amountMinor, currency, sellerHandle, createdAt, paidAt, delivered, copyBeatId, orderPath }] }` (mis compras) |
| `GET /orders/:orderId/license` | `{ orderId, status, termsVersion, sha256, text }` (comprador con cuenta o vendedor) |
| `POST /orders/claim` | `{ token }` → `{ beatId, slots?, replay }`. Instala la compra como copia en mi biblioteca. |

- **Saber si la tienda está encendida** (sin peticiones que den 404): `GET /catalog/v1/context` → `capabilities.store: true`, y `GET /catalog/v1/public/profiles/:handle` → `capabilities: { store: true }` junto a `profile` y `viewer`. Con la tienda apagada la clave no aparece.
- **Poner en venta muchos beats:** `PUT /beats/:beatId/listing` no tiene límite de peticiones propio; cientos de beats, una petición por beat y 4 a la vez, pasan (se turnan en la biblioteca del dueño).
- `Seller`: `{ provider (`STRIPE` o `PAYPAL`), state, country, legalName, chargesEnabled, payoutsEnabled, detailsSubmitted, signedAt, signedTermsVersion }`. `state`: `ONBOARDING` (falta terminar en Stripe) · `RESTRICTED` (Stripe aún no deja cobrar) · `READY` · `SIGNATURE_REQUIRED` (cambiaron las condiciones) · `COUNTRY_NOT_AVAILABLE` · `DISCONNECTED` (desconectó BeatGaler de su Stripe) · `CLOSED` (cuenta en borrado).
- `samples`, aquí y en `Offer`, `License` y `Order`: `true` si el productor declaró samples sin limpiar.
- `Listing`: `{ beatId, public, soldExclusive, samples, tiers: [{ tier, priceMinor, includeProject, files, missing, available }] }`. `missing`: clases de archivo que esa licencia necesita y el beat no tiene; `PUT` las admite (un archivo puede estar subiéndose) y la licencia no se ofrece hasta que estén.
- `Checkout`: `{ handle, beatId, tier, priceMinor, files, samples, termsVersion, accept: true, legalName, country, email?, deliverNow? }`. `deliverNow: true` es obligatorio si el país lleva IVA. `priceMinor`, `files`, `samples` y `termsVersion` son lo que el comprador vio.

## 5. Rutas públicas — `/store/v1/public`

Sin cookie ni CSRF, como `/share/v1`: siempre `POST`, JSON, cabecera `X-BeatGaler-Share: 1`, `Origin` de la Web. El enlace de un pedido solo viaja en el cuerpo.

| Ruta | Cuerpo → respuesta |
|---|---|
| `prices` | `{ handle, beatIds (1..48) }` → `{ currency, prices: { beatId: { fromMinor, soldExclusive } } }` (solo los que se venden; para la píldora de precio) |
| `offer` | `{ handle, beatId }` → `Offer` |
| `terms` | `{ handle, beatId, tier }` → `{ tier, termsVersion, text }` (el contrato tal como quedará, con el nombre del comprador por rellenar) |
| `checkout` | `Checkout` con `email` obligatorio → `{ orderId, checkoutUrl, orderPath }` |
| `orders/open` | `{ token }` → `{ order: Order }` |
| `orders/access` | `{ token, slots: [slot] (1..16) }` → `{ items: [{ slot, access \| null }] }`. `access` es el mismo DTO que recibe un dueño (clave incluida). Un slot fuera de la licencia → `null`. |
| `orders/pay` | `{ token, cardId }` → `{ status, problem, action }`. Solo pedidos con IVA que se pagan con Stripe ([detalle](COMPRA-CON-IMPUESTO.md)) |
| `orders/pay/status` | `{ token }` → igual |
| `orders/session`, `orders/session/stop`, `orders/session/report` | como en `/share/v1`, con `token` del pedido: arrienda el bot de solo lectura para descargar. |

- `Offer`: `{ beatId, name, seller: { handle, name, country }, currency, soldExclusive, samples, termsVersion, buyerCountries: [ISO], priorLicenses, licenses: [License], taxes?: [{ country, name, rateBps }] }`. `priorLicenses`: licencias anteriores de ese beat que siguen vivas; hay que enseñarlo antes de pagar una exclusiva.
- `License`: `{ tier, name, files, samples, priceMinor, suggestedPriceMinor, term, highlights: [frase], limits: {…}, termsVersion, taxMinor?: { PAÍS: centavos } }`. `taxes` y `taxMinor` solo existen con países con IVA; si a un país con IVA le falta `taxMinor`, esa licencia es demasiado barata para venderse ahí. `term` y `highlights` salen del mismo dato que el contrato: pintarlos tal cual. `term` nunca dice «perpetual».
- `Order`: `{ orderId, status, review? (`true`: PayPal tiene el cobro en revisión y el pedido sigue `PENDING`, quizá días), delivered, available, beatId, beatName, bpm, key, tier, licenseName, amountMinor, currency, seller: { handle, name }, buyerName, createdAt, paidAt, claimed, license: { files, limits, term, highlights, priorLicenses, samples }, terms: { version, sha256, text }, files: [{ slot, role, filename, mime, plainSize }], tax?: { name, country, rateBps, taxMinor }, pay?: { publishableKey } (falta pagarlo en su propia página), countryMismatch? }`. `files` viene vacío si `available` es falso. `beatId` es el id público del beat (el mismo del perfil); `bpm` es número o `null` y `key` texto o `null`, fijados al crear el pedido.
- Rutas de la Web reservadas como @: `store` y `copyright` (`catalog/handle-rules.js`). `/o/` y `/store-terms` no pueden ser un @ por su forma (3 a 20 caracteres, sin guiones).
- `orderPath` es `/o/<token>`. Stripe vuelve ahí tras pagar (`?canceled=1` si cancela). El alta del vendedor vuelve a `/?store=onboarding-return` (o `-refresh`): llamar entonces a `POST /seller/refresh`. **Falta en nginx** servir `/o/` como `/p/` y `/l/` (`deploy/web/beatgaler.com.conf`): va con la Web.
- Tras pagar, el pedido pasa a `PAID` cuando llega el webhook (segundos): la página `/o/<token>` debe reintentar `orders/open` mientras vea `PENDING`.

## 6. Estados y errores

Pedido: `PENDING` → `PAID` → (`DISPUTED` ⇄ `PAID`) → `REFUNDED` | `REVOKED`; `PENDING` → `EXPIRED`. Los tres últimos son finales.

**Oferta de una licencia** (`Listing.tiers[].available`, y lo que sale en `Offer.licenses`): se ofrece o no; `missing` dice qué archivos faltan. `Offer.soldExclusive` = el beat ya no vende nada.

**Exclusiva retenida:** al empezar el checkout de una exclusiva, el beat queda reservado 35 minutos para ese pedido. Mientras tanto, otro comprador de la exclusiva recibe 409 `EXCLUSIVE_UNAVAILABLE` (reintentar más tarde); las demás licencias se siguen vendiendo. Si paga, queda vendida para siempre (`soldExclusive`), salvo devolución. Si no paga, la reserva se suelta sola.

**Licencia** de un pedido: vale mientras el pedido esté `PAID`; `DISPUTED` la pausa; `REFUNDED` y `REVOKED` la terminan.

**Estable:** rutas, cuerpos, códigos y estados de este documento. **Puede cambiar:** las frases de `highlights` y el texto legal (borradores), los límites de peticiones y los campos que se añadan a las respuestas (ignorar los desconocidos).

| Código | HTTP | Cuándo |
|---|---|---|
| `NOT_FOUND` | 404 | Bandera apagada, beat no público, enlace inexistente, lo ajeno |
| `INPUT_INVALID` | 400 | `detail.reason`: `TIER`, `PRICE`, `LEGAL_NAME`, `EMAIL`, `COUNTRY`, `ACCEPT_REQUIRED`, `DELIVER_NOW_REQUIRED`, `SLOTS`… |
| `COUNTRY_NOT_AVAILABLE` | 409 | `detail.role`: `BUYER` o `SELLER`; con `detail.provider: true`, es Stripe quien no admite ese país |
| `PRICE_CHANGED` / `FILES_CHANGED` / `SAMPLES_CHANGED` / `TERMS_CHANGED` | 409 | Lo que vio ya no vale (`detail` trae el valor actual) |
| `PRICE_TOO_LOW` | 409 | El IVA de ese precio es menos de lo que el proveedor deja cobrar |
| `NOT_FOR_SALE` / `SOLD_EXCLUSIVE` / `EXCLUSIVE_UNAVAILABLE` | 409 | Licencia no ofrecida / exclusiva vendida / otro la está comprando ahora |
| `OWN_BEAT` / `PROFILE_REQUIRED` / `BEAT_NOT_PUBLIC` | 409 | Comprarse a sí mismo / vender sin perfil público / poner precio a un beat privado |
| `ORDER_NOT_AVAILABLE` | 409 | Pedido sin pagar, en disputa, devuelto o pausado (`detail.status`) |
| `RATE_LIMITED` | 429 | Con `Retry-After` |
| `PAYMENT_PROVIDER_UNAVAILABLE` / `STORE_PAYMENTS_UNAVAILABLE` | 502 / 503 | Stripe o PayPal rechazó, o no está configurado |
| `PAYPAL_CONNECT_EXPIRED` / `PAYPAL_NOT_CONNECTED` / `ACCOUNT_IN_USE` | 409 | La vuelta de PayPal caducó o se repitió / esa cuenta no sirve (`detail.reason`: `NOT_APPROVED`, `NO_ACCOUNT`, `NOT_VERIFIED`, `OTHER_COUNTRY`) / esa cuenta de PayPal ya vende en otra tienda abierta |

## 7. Entrega y acceso a archivos

- Al pagarse, el pedido **congela sus archivos** (`store_order_files` y `store_order_parts`: las mismas referencias de Galer Cloud, ningún byte se copia) con su propia retención de clave (`catalog_key_holds`, titular `order:<id>`, motivo `PURCHASED`). El enlace y la copia del comprador se sirven de ahí, nunca de la biblioteca del vendedor. Solo existen los archivos de la licencia: no hay forma de pedir otro.
- **Sin cuenta:** el enlace `/o/<token>` (128 bits, derivado; solo se guarda su hash) llega por correo. Un origen que prueba enlaces inexistentes queda bloqueado.
- **Con cuenta:** `orders/claim` crea una copia con retención `PURCHASED` que **no cuenta** en el límite de copias del plan. Si ya tenía guardado ese beat, la misma copia recibe los archivos que le faltaban. Un invitado que luego entra con cuenta puede reclamar su pedido con el enlace.
- **Devolución total o disputa perdida:** el enlace deja de dar archivos y la copia pierde los de pago (WAV, stems, proyecto); el MP3 se queda, como en una copia guardada. **Disputa abierta:** enlace y claim en pausa. Devolución parcial: no cambia nada.
- **El vendedor borra el beat o la cuenta:** el comprador conserva todo. La purga deja intactos los mensajes que lee un pedido vivo (`purge.crossUserLiveRefs`) y ninguna tabla de pedidos cuelga del vendedor.
- **Exclusiva:** una sola reserva por beat dentro de la transacción del pedido. Si la reserva caducó y pagan dos, gana el primero y al otro se le devuelve el dinero solo.

Decisión frente al diseño (§2.1 pedía puertas por archivos): **no se crean puertas `PURCHASE` y la regla de puertas (`catalog/doors.js`) no se toca.** Es más simple y más seguro: la licencia la impone la instantánea del pedido, y ningún acceso existente cambia. Solo se cerró que el dueño pudiera abrir a mano una puerta `PURCHASE` (`KIND_MANAGED`).

## 8. Operador y otros agentes

- **Webhook:** `POST /webhooks/stripe-connect` (cuerpo crudo, firma `Stripe-Signature`). Guarda el evento una vez (`store_webhook_events`, solo los campos que la tienda lee: ni correo ni dirección del comprador) y lo aplica después; reintenta hasta 12 veces. Un aviso del otro modo de Stripe (de prueba con clave real, o al revés) se ignora. Devoluciones y disputas se casan con el pedido **solo por el pago que la tienda anotó al cobrarse**, nunca por los metadatos; una sesión caducada, solo por su sesión y su cuenta. El pago es solo con tarjeta (Apple Pay y Google Pay incluidos). Eventos: `charge.succeeded`, `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`, `account.updated`, `account.application.deauthorized`. La bandeja de Polar no se reutilizó: está hecha a la medida de Polar.
- **Retirada por derechos de autor:** una retirada de moderación activa sobre el beat (`moderation-cli action`) ya detiene su venta, porque deja de ser público. Para pausar además las descargas de lo comprado: `node cloud-server/operator/moderation-cli.js … purchases mh-… pause|resume`. Levantar la retirada termina la pausa. La pausa corta el enlace y el claim; las copias ya instaladas en bibliotecas de compradores no se tocan.
- **Pendientes del operador (solo lectura):** `moderation-cli … store-issues` → avisos `FAILED`, devoluciones automáticas sin terminar y cobros de PayPal que llevan más de un día sin resolverse o que no coinciden con su pedido (`openCaptures`). Un pedido de `openCaptures` se cierra a mano con `store-close` (§13). Los IVA sin terminar salen en `store-taxes` ([COMPRA-CON-IMPUESTO.md](COMPRA-CON-IMPUESTO.md)). Una devolución que Stripe aún no acepta, o un aviso que espera a su «pagado», se reintenta cada hora durante 4 días antes de quedar `FAILED`.
- **Ventas por país (solo lectura):** `node cloud-server/operator/moderation-cli.js --database-url … store-sales` → lo vendido en los últimos 12 meses (pedidos vivos) por país del comprador y, en EE. UU., por estado. Usa el país de facturación y, si falta, el declarado.
- **Borrado de cuenta (todo o nada):** no hay enganche que llamar. La 0120 define `store_close_seller(user)` y envuelve `account_close` de la 0117 (que queda como `account_close_base`, sin cambios), así que la tienda se cierra en la **misma transacción** que escribe la lápida: si el borrado se rechaza (sin permiso reciente) o falla a medias, la tienda queda como estaba y sigue vendiendo. Funciona igual con la tienda apagada (sin filas no hace nada).
  - *Borra la cuenta un vendedor:* queda `CLOSED`, sin precios, y sus pedidos sin pagar pasan a `EXPIRED` (evento `EXPIRED` con `SELLER_CLOSED`) soltando su reserva de exclusiva. Como eso ya está escrito al confirmar, aunque el proceso muera después, un pago tardío encuentra el pedido cerrado: se devuelve entero (`PAID_AFTER_CLOSE` → `AUTO_REFUNDED`) y no se entrega nada. El checkout bloquea la fila del vendedor al crear un pedido, así que no nace ninguno después del cierre. Pedidos pagados, contratos y archivos de los compradores no se tocan: el enlace `/o/<token>` y las copias compradas siguen igual. La cuenta de Stripe del productor no se desconecta (hace falta para devolver un pago tardío).
  - *Borra la cuenta un comprador:* sus pedidos no cambian (conservan `buyer_user_id`, el nombre legal y el correo cifrado: son el registro del contrato) y **el enlace del pedido sigue funcionando** con los archivos de su licencia; un pedido que dejó sin pagar aún puede pagarse y se entrega por el enlace. La copia instalada en su biblioteca queda inaccesible, como el resto de la cuenta (no se borra ningún archivo).
- **Inbox:** avisos `SALE` (al vendedor) y `PURCHASE_READY` (al comprador con cuenta), `subject: { orderId, beatId, name, tier, amountMinor, buyerName? }`. Con `refund: true`, `SALE` pide al productor de PayPal que devuelva una venta que no pudo ser.
- **Correo:** plantilla `store_purchase` con el enlace del pedido.

## 9. Tablas (migraciones 0120, 0123, 0124 y 0125)

`store_sellers` · `store_listings` · `store_orders` (inmutable en lo vendido; nunca se borra; un pedido cerrado no se reabre) · `store_exclusive_holds` · `store_order_files` · `store_order_parts` · `store_order_events` (cada paso con hora, IP y navegador: la prueba ante una disputa) · `store_webhook_events`. `store_paypal_connects` (0124: la firma del productor y su orden de 1 USD mientras va a PayPal y vuelve; 30 minutos). `store_order_taxes` (0125: el IVA de cada pedido y sus dos cobros). Además: `catalog_beat_copies.purchase_order_id`, `moderation_holds.pause_purchases` y los avisos `SALE` y `PURCHASE_READY`.

## 10. De quién es cada archivo

| Quién | Archivos |
|---|---|
| Servidor de la tienda | `cloud-server/store/**`, `cloud-server/migrations/0120_store.sql`, `cloud-server/tests/store*.cjs`, `cloud-server/tests/helpers/store-lab.cjs`, este documento |
| Tocados por la tienda (cambios mínimos) | `catalog/saved-copies.js` (dos pasos extraídos y el límite de copias), `catalog/door-store.js` (`PURCHASE` gestionada), `catalog/purge.js`, `catalog/moderation.js` y `operator/moderation-cli.js` (pausa), `catalog/config.js`, `catalog-assembly.js`, `catalog-boot.js`, `server.js`, `social/notification-kinds.js`, `account-email-ses.js`, `.env.example` |
| Web (otro agente) | Todo `src/`, la página `/o/<token>`, las páginas `/store-terms` y `/copyright`, y la regla de nginx para `/o/` |
| Borrado de cuenta | Nada que llamar: `account_close` ya cierra la tienda (§8). Pruebas en `cloud-server/tests/account-close.integration.cjs` |

## 11. Probar con Stripe en modo de prueba

1. En el panel de Stripe, en modo de prueba, activar **Connect** en la cuenta de la plataforma.
2. Copiar la clave secreta de prueba a `STRIPE_SECRET_KEY`.
3. Crear un endpoint de webhooks del tipo **cuentas conectadas** (Connect), con la versión de API `2026-12-16.endive`, hacia `https://<cloud>/webhooks/stripe-connect` con los nueve eventos de §8, y copiar su secreto de firma a `STRIPE_CONNECT_WEBHOOK_SECRET`. En local, la CLI de Stripe puede reenviar los eventos de cuentas conectadas a `http://localhost:<puerto>/webhooks/stripe-connect` y da su propio secreto.
4. Poner `BEATGALER_DOORS_ENABLED=true`, `BEATGALER_STORE_ENABLED=true`, las dos listas de países y `BILLING_WEB_ORIGIN` (el origen de la Web que se prueba).
5. Aplicar la migración 0120 (la aplica el arranque normal del Cloud).
6. Con una cuenta que tenga perfil público: `POST /store/v1/seller/onboarding`, terminar el alta de Stripe con sus datos de prueba, volver y `POST /store/v1/seller/refresh` hasta ver `READY`.
7. Hacer público un beat, ponerle precio (`PUT /beats/:id/listing`) y comprarlo desde otra sesión con una tarjeta de prueba de Stripe. El pedido pasa a `PAID` cuando llega el webhook.
8. Devolver el pago desde el panel de la cuenta conectada para ver `REFUNDED`.

Ningún valor de estos va al repositorio.

**Comprobado contra Stripe real (modo de prueba, plataforma en México, 24-dic-2026):** `POST /v1/accounts` rechazado; alta v2, enlace de alta y lectura de estado; sesión de Checkout con cargo directo creada sobre una cuenta v2; el servidor de la tienda creando vendedor y enlace, rechazando un país sin servicio y recibiendo avisos reales firmados (`account.updated` aplicado, los demás ignorados). El alta alojada de Stripe pide un captcha y la plataforma no puede aceptar las condiciones por la cuenta (`tos_acceptance_on_behalf_not_allowed`): la termina una persona.

**Comprobado con el dinero de prueba, sin cuenta conectada** (el vendedor del laboratorio apuntaba a la propia cuenta de prueba; los avisos reales se reenviaron al servidor de la tienda añadiéndoles `account`): sesión de Checkout creada por la tienda, pago con tarjeta de prueba en la página de Stripe (sin captcha), pedido `PAID` con archivos, contrato y correo; el mismo aviso repetido (no hace nada); devolución → `REFUNDED`; tarjeta de disputa con el aviso de la disputa llegando antes que el del pago (espera y reintenta) → `DISPUTED` → perdida → `REVOKED`; sesión caducada → `EXPIRED` y la exclusiva se suelta; dos compradores de la exclusiva a la vez → uno solo llega a pagar. Una Basic pagada con la exclusiva ya vendida → la tienda la devuelve sola en Stripe (`REVOKED`). La página de pago, limitada a tarjeta, sigue ofreciendo Apple Pay y Link. El cargo no lleva comisión de la plataforma y el dinero queda en la cuenta que cobra. Pagando en otra moneda (la página ofrece la del comprador), el aviso sigue llegando en USD con el importe del pedido. Los cuerpos reales traen todo lo que el código lee; los dobles no necesitaron cambios.

**Sin comprobar contra Stripe real:** todo lo anterior sobre una cuenta conectada de verdad (alta terminada → `READY`, cargo directo cobrado en ella), y los avisos llegando por el destino de cuentas conectadas con su firma.

**Países de vendedor vistos en modo de prueba** (crear · enlace · tarjeta):
- Se crean, dan enlace y quedan a falta de terminar el alta (podrán cobrar): US, MX, CA, GB, DE, FR, ES, IT, NL, IE, SE, NO, CH, JP, AU, NZ, SG, BR.
- Se crean y dan enlace, pero Stripe marca la tarjeta como no admitida en el país (nunca cobrarán; el servidor los rechaza): AR, CR, EC, PY, CO, CL, PE.
- No se pueden crear: ZA, IN, VE, RU, CU, KP.

## 12. Pendiente y límites conocidos

- Sin un cobro real de prueba (ver §11) y sin probar con Galer Cloud real.
- Sin PDF del contrato: se entrega el texto.
- La plantilla dice «a exclusive» en la sección 1 de la exclusiva (viene así del texto legal).
- Cobrado y sin poder entregar (el vendedor borró el beat o un archivo de la licencia mientras se pagaba): tras 4 intentos el pedido pasa a `REVOKED`, el dinero se devuelve solo y queda `DELIVERY_FAILED` en su historial y en el registro. No hay correo de devolución propio (el comprador ve el estado en su enlace). Se eligió esto en vez de congelar los archivos al crear el pedido: congelar en cada intento de compra, pagado o no, añade escrituras y retenciones que limpiar.
- Una licencia normal que se paga cuando la exclusiva ya se vendió a otro tampoco se entrega: `REVOKED` y devolución (`EXCLUSIVE_ALREADY_SOLD`).
- Un pedido sin pagar lo cierra el aviso de Stripe de que su página caducó (31 min); si ese aviso no llega, caduca solo a los 4 días. La reserva de una exclusiva se suelta con ese aviso o a los 35 min.

## 13. PayPal (segundo proveedor)

**Probado con dobles.** Contra el sandbox solo se ha visto lo que dice «Visto»; nada contra PayPal real.

**Cómo cobra.** Orders v2 con `payee` = la cuenta del productor: el dinero va directo a él y BeatGaler no es socio de PayPal ni cobra comisión (0 siempre). El comprador paga en la página de PayPal, con cuenta o con tarjeta. Aprobar no cobra: cobra (captura) nuestro servidor, y solo si puede entregar. Paso a paso (`store/paypal-orders.js`):

1. El comprador aprueba. Lo sabemos por la vuelta a `/o/<token>`, por el aviso o por la pasada de cada minuto; da igual cuál llegue y cuántas veces.
2. Con el pedido bloqueado se congelan los archivos y se asegura la exclusiva. Si no se puede (beat borrado, exclusiva vendida, venta retirada), el pedido pasa a `EXPIRED` y **no se cobra a nadie**.
3. Se cobra, siempre con la misma clave, y con respuesta o sin ella se vuelve a leer la orden en PayPal. Solo vale la captura del productor (unidad `license`), `COMPLETED` y con la cuenta, el importe y la moneda del pedido. El estado de la orden no cuenta.
4. `PENDING` → `review: true` y se sigue mirando; al completarse se entrega, si se rechaza pasa a `EXPIRED`. Si algo no coincide, no se entrega y queda en `store-issues`.

Sin aprobar en 3 horas, el pedido se cierra. Un pedido pagado se sigue mirando 180 días por si se devolvió y el aviso no llegó.

**Conectar la cuenta.** El productor aprueba en PayPal una orden de 1 USD a favor de BeatGaler que **nunca se cobra**: así PayPal dice qué cuenta es. Al volver (`/?store=paypal-return`, o `paypal-canceled` si dijo que no) la Web llama a `POST /seller/paypal` sin mandar nada, y el servidor lee la orden que guardó para ese usuario (30 minutos, un solo uso). Tiene que estar aprobada con una cuenta de PayPal (no con tarjeta), verificada y del país declarado; se guarda su `payer_id`. Esa orden no es un pedido: está en otra tabla, que nada que cobre lee, y sus avisos se ignoran. Una cuenta de PayPal vale para una sola tienda abierta, igual que una de Stripe. Nunca se escribe un correo: cobrar a un correo sin cuenta deja el dinero en el aire.

**Devoluciones y disputas.** No podemos devolver una venta del productor (PayPal responde 403): **la devuelve él en su PayPal** y aquí se reacciona. Si cobró una venta que no pudo ser (pagada tarde, exclusiva ya vendida, sin archivos), el pedido queda con `refund_state = PENDING`, se le avisa en su Inbox, su lista de ventas dice «Refund it in PayPal» y el comprador lo lee en su página (`refund: SELLER`). Devolución total o contracargo → `REFUNDED` o `REVOKED`; disputa abierta → `DISPUTED`; perdida → `REVOKED`; ganada → `PAID`. Las disputas solo se saben por su aviso.

**Un pedido atascado.** Con el cobro pedido y sin respuesta, el pedido no se cierra solo: guarda su exclusiva y sale en `store-issues`. Lo mismo si PayPal cobró algo que no es el pedido (`MISMATCH`): cuando el productor lo devuelve, se cierra solo. Para cerrar uno a mano: `moderation-cli … store-close <pedido> --note "…" --moderator … [--apply]`, con las claves de PayPal del Cloud en el entorno. Lee la orden en PayPal en ese momento y se niega si hay un cobro, si aún puede haberlo o si PayPal no contesta.

**Avisos.** `POST /webhooks/paypal`: la firma la comprueba PayPal (`verify-webhook-signature`) y la bandeja es la misma que la de Stripe. Apagado, 404. Eventos: `CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED`, `.PENDING`, `.DENIED`, `.DECLINED`, `.REFUNDED`, `.REVERSED`, `CUSTOMER.DISPUTE.CREATED`, `.UPDATED`, `.RESOLVED`. Un aviso solo dice qué pedido mirar: el estado se lee siempre de PayPal.

**Visto en el sandbox (24-dic-2026):** crear una orden para otra cuenta (por correo), con una y con dos unidades; la página ofrece tarjeta sin cuenta; aprobar con una cuenta personal y cobrar desde el servidor; la orden dice `COMPLETED` aunque su captura siga `PENDING`; un correo sin cuenta deja la captura `PENDING`; devolver una captura ajena: 403; una orden aprobada trae `payer.payer_id`, su país y `account_status: VERIFIED`; crear (no cobrar) una orden para ese id con `payee.merchant_id`.

**Pendiente de comprobar** (dónde se cambiaría cada punto: cabecera de `store/paypal.js`):

| | Qué comprobar |
|---|---|
| A | Cobrar (no solo crear) una orden a un productor nombrado por `payee.merchant_id`: captura `COMPLETED` y que la orden leída traiga ese mismo id. **En real, además, que PayPal deje cobrar a un tercero sin ser socio** (posible `PAYEE_NOT_CONSENTED` o `NOT_AUTHORIZED`) |
| B | Que lleguen a nuestro destino los avisos de su cobro, su devolución y sus disputas |
| C | Que, al devolver el productor, la captura quede `REFUNDED` al releer la orden |
| D | Conectar de principio a fin con su página (`LOGIN`, `CONTINUE`): qué ve el productor, qué dice PayPal de una cuenta sin verificar o de empresa, y que la orden aprobada caduca sola sin dejarle un cargo ni un importe retenido |
| E | Pagar con tarjeta y sin cuenta hasta el final, desde varios países |
| F | Productores de países que solo dejan cobrar a residentes: qué error da y en qué paso |
| G | Solo con países con IVA: una orden con dos unidades cobrada a un productor por `payee.merchant_id`, y devolver nuestra parte sola |
