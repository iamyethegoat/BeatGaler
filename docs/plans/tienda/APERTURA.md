# Tienda de beats — lista de apertura

Sin secretos: aquí solo van nombres. Detalle de cada pieza en [CONTRATO.md](CONTRATO.md).

## 1. En Stripe (cuenta real de la plataforma)

1. Connect activado y la plataforma verificada para cobrar en modo real.
2. Crear **un** destino de avisos (webhook):
   - Eventos de: **cuentas conectadas** (Connect), no «tu cuenta».
   - URL: `https://api.beatgaler.com/webhooks/stripe-connect`
   - Versión de API: `2026-12-16.endive`
   - Eventos (nueve): `charge.succeeded`, `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`, `account.updated`, `account.application.deauthorized`
3. Guardar la clave secreta real y el secreto de firma de ese destino en Secrets Manager, secreto `beatgaler/prod/stripe` (región `us-east-2`), como JSON con las claves `STRIPE_SECRET_KEY` y `STRIPE_CONNECT_WEBHOOK_SECRET`.

### PayPal (solo para abrir países sin Stripe)

1. En la app **real** (live) de PayPal:
   - Destino de avisos `https://api.beatgaler.com/webhooks/paypal` con los diez eventos de CONTRATO §13. Apuntar su id.
   - Activar «Log in with PayPal» con el identificador de cuenta de PayPal, dirección de vuelta `https://beatgaler.com/` y las páginas de privacidad y condiciones. **Dejar sin marcar** que entren clientes con el correo sin confirmar. PayPal revisa la app antes de activarlo (suele tardar semanas).
2. Secreto `beatgaler/prod/paypal` (`us-east-2`), JSON con `PAYPAL_CLIENT_ID` y `PAYPAL_CLIENT_SECRET`.
3. **Antes de abrir, comprobar en el sandbox los puntos A–F de CONTRATO §13.** Hoy están sin comprobar.

## 2. En AWS

- Permiso del rol de la instancia: `secretsmanager:GetSecretValue` sobre `beatgaler/prod/stripe` (solo lectura, solo ese secreto). Sin él (o con el secreto mal formado, o con una clave que no sea real) el Cloud arranca igual, con los pagos cerrados, y lo dice en el registro (`WARNING: the store is on but…`, `store=no-payments`).
- Con países de PayPal, el mismo permiso sobre `beatgaler/prod/paypal`. Si falta algo, PayPal queda apagado y Stripe sigue igual.
- Variables en `/etc/beatgaler-production.env`:

| Variable | Valor de apertura |
|---|---|
| `BEATGALER_DOORS_ENABLED` | `true` (ya debe estarlo) |
| `BEATGALER_STORE_ENABLED` | `true` |
| `BEATGALER_STORE_BUYER_COUNTRIES` | `JP,CH,AR,CR,EC,PY,US,CA,AU,NZ,ZA,NO` |
| `BEATGALER_STORE_SELLER_COUNTRIES` | **paso 1: vacía.** Paso 2: los que decida el propietario, de entre los que Stripe deja cobrar (CONTRATO §11) |
| `BEATGALER_STORE_SELLER_HANDLES` | **paso 1: solo el propietario**, `su-handle:PAÍS`. Después, también vendedores concretos fuera de la lista |
| `BEATGALER_STORE_PAYPAL_COUNTRIES` | vacía hasta tener lo de PayPal (§1); después, los países sin Stripe que decida el propietario. Abre a todos los productores de esos países: no hay excepción por @ |
| `PAYPAL_WEBHOOK_ID` | el id del destino de avisos (no es secreto) |
| `BEATGALER_STORE_TAX_COUNTRIES` | vacía. Para vender en la UE y Reino Unido: esos países aquí **y** en la lista de compradores |
| `STRIPE_PUBLISHABLE_KEY` | la clave pública real (`pk_live_…`); solo hace falta con países con IVA |
| `BILLING_WEB_ORIGIN` | ya existe (`https://beatgaler.com`) |

- nginx de la Web: servir `/o/` como `/p/` y `/l/` (va con el despliegue de la Web).

## 3. Orden

1. Desplegar `main` con la tienda **apagada** (la migración 0120 se aplica sola; nada cambia a la vista).
2. Stripe: destino de avisos y secreto (§1). Permiso del rol (§2).
3. **Paso 1 — solo el propietario vende.** Poner las variables con la lista de países de vendedores vacía y solo su @ en `BEATGALER_STORE_SELLER_HANDLES`; reiniciar el Cloud. En ese estado el Cloud arranca, él puede conectar Stripe y vender, los compradores de los países abiertos pueden comprarle, y cualquier otro productor recibe `sellerCountries: []` en `GET /store/v1/seller` y, si intenta el alta, 409 `COUNTRY_NOT_AVAILABLE` (la Web le dice que vender aún no está disponible en su país). Hay prueba de ese estado en `cloud-server/tests/store.integration.cjs`.
4. Comprobar (§4): su alta, una venta real pequeña y su devolución. Si algo falla, cerrar (§5).
5. **Paso 2 — abrir a los demás.** Solo cuando esa primera venta y su devolución hayan salido bien: poner la lista en `BEATGALER_STORE_SELLER_COUNTRIES` y reiniciar el Cloud.

## 4. Comprobar que abrió

- Registro de arranque del Cloud: la línea `[catalog] …` termina en `store=on` (`store=no-payments` = falta la clave).
- Con sesión: `GET /catalog/v1/context` trae `capabilities.store: true`.
- `POST https://api.beatgaler.com/webhooks/stripe-connect` sin firma responde 400, no 404 ni 503.
- Un vendedor de prueba: «Connect Stripe», terminar el alta, estado `READY`; poner precio a un beat público y verlo en su perfil.
- Una compra real pequeña desde otra cuenta y su devolución desde el panel de Stripe del vendedor: el pedido pasa a `PAID` y luego a `REFUNDED`. En el panel de Stripe, el destino de avisos muestra las entregas con 200.
- Con PayPal: `POST https://api.beatgaler.com/webhooks/paypal` sin firma responde 400, no 404; un productor de esos países ve «Connect PayPal» y queda `READY` al volver; una compra pequeña y su devolución desde su PayPal pasan por `PAID` y `REFUNDED`.
- Con IVA: el Cloud no escribe `STRIPE_PUBLISHABLE_KEY is missing…` al arrancar; una compra pequeña desde un país con IVA muestra el desglose, se paga en `/o/…`, y el IVA aparece en la cuenta de Stripe de la plataforma. Devolverla desde el productor devuelve también el IVA poco después.
- Ventas por país (solo lectura): `moderation-cli … store-sales`.

## 5. Cerrarla de golpe

`BEATGALER_STORE_ENABLED=` (vacía) en `/etc/beatgaler-production.env` y reiniciar el Cloud. Todas las rutas de la tienda responden 404, la Web deja de enseñarla y el secreto de Stripe no se lee. No se pierde nada: pedidos, contratos y copias compradas siguen en la base. **Mientras esté cerrada no se entregan compras ni se procesan avisos.** Stripe reintenta cada aviso hasta 3 días y un pedido sin pagar no caduca solo hasta los 4: si se reabre antes de 3 días, lo pagado durante el cierre se entrega al llegar su aviso. Pasados 3 días, Stripe deja de reintentar: esos pagos habría que reenviarlos desde el panel de Stripe o devolverlos a mano. Para parar solo las ventas nuevas sin cortar las entregas, en vez de apagar la bandera hay que vaciar las tres: `BEATGALER_STORE_BUYER_COUNTRIES`, `BEATGALER_STORE_SELLER_COUNTRIES` **y** `BEATGALER_STORE_SELLER_HANDLES` (con cualquiera de las dos últimas sin vaciar, alguien sigue pudiendo conectarse como vendedor; con la primera vacía ya nadie compra).

**PayPal.** Vaciar `BEATGALER_STORE_PAYPAL_COUNTRIES` lo apaga entero: también deja de mirar los pedidos a medias. Para parar solo ventas nuevas, vaciar los países de compradores. No apagarlo con cobros en revisión o recién aprobados: esperan sin entregarse hasta que se vuelva a encender. PayPal reintenta sus avisos unos 3 días; al volver, la pasada relee los pedidos por su cuenta.

**IVA.** Vaciar `BEATGALER_STORE_TAX_COUNTRIES` y quitar esos países de los compradores para las ventas nuevas; lo que quedó a medias se termina igual.

La excepción de `BEATGALER_STORE_SELLER_HANDLES` va por @: si ese productor cambia su @, deja de valer hasta que se actualice la variable y se reinicie el Cloud.

Qué mirar si algo se queda a medias (solo lectura): `moderation-cli … store-issues` lista los avisos que no se pudieron aplicar, las devoluciones automáticas sin terminar y los cobros de PayPal sin resolver.
