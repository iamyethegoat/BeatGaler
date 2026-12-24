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

## 2. En AWS

- Permiso del rol de la instancia: `secretsmanager:GetSecretValue` sobre `beatgaler/prod/stripe` (solo lectura, solo ese secreto). Sin él el Cloud no arranca con la tienda encendida y lo dice (`STOP: the store is on but the secret … cannot be read`).
- Variables en `/etc/beatgaler-production.env`:

| Variable | Valor de apertura |
|---|---|
| `BEATGALER_DOORS_ENABLED` | `true` (ya debe estarlo) |
| `BEATGALER_STORE_ENABLED` | `true` |
| `BEATGALER_STORE_BUYER_COUNTRIES` | `JP,CH,AR,CR,EC,PY,US,CA,AU,NZ,ZA,NO` |
| `BEATGALER_STORE_SELLER_COUNTRIES` | los que decida el propietario, de entre los que Stripe deja cobrar (CONTRATO §11) |
| `BEATGALER_STORE_SELLER_HANDLES` | vacía, o `handle:PAÍS,…` para vendedores concretos fuera de la lista |
| `BILLING_WEB_ORIGIN` | ya existe (`https://beatgaler.com`) |

- nginx de la Web: servir `/o/` como `/p/` y `/l/` (va con el despliegue de la Web).

## 3. Orden

1. Desplegar `main` con la tienda **apagada** (la migración 0120 se aplica sola; nada cambia a la vista).
2. Stripe: destino de avisos y secreto (§1). Permiso del rol (§2).
3. Poner las variables y reiniciar el Cloud.
4. Comprobar (§4). Si algo falla, cerrar (§5).

## 4. Comprobar que abrió

- Registro de arranque del Cloud: la línea `[catalog] …` termina en `store=on` (`store=no-payments` = falta la clave).
- Con sesión: `GET /catalog/v1/context` trae `capabilities.store: true`.
- `POST https://api.beatgaler.com/webhooks/stripe-connect` sin firma responde 400, no 404 ni 503.
- Un vendedor de prueba: «Connect Stripe», terminar el alta, estado `READY`; poner precio a un beat público y verlo en su perfil.
- Una compra real pequeña desde otra cuenta y su devolución desde el panel de Stripe del vendedor: el pedido pasa a `PAID` y luego a `REFUNDED`. En el panel de Stripe, el destino de avisos muestra las entregas con 200.
- Ventas por país (solo lectura): `moderation-cli … store-sales`.

## 5. Cerrarla de golpe

`BEATGALER_STORE_ENABLED=` (vacía) en `/etc/beatgaler-production.env` y reiniciar el Cloud. Todas las rutas de la tienda responden 404, la Web deja de enseñarla y el secreto de Stripe no se lee. No se pierde nada: pedidos, contratos y copias compradas siguen en la base. **Mientras esté cerrada no se entregan compras ni se procesan avisos** (Stripe los reintenta durante días; al reabrir, llegan). Para parar solo las ventas nuevas sin cortar las entregas, vaciar las dos listas de países en vez de apagar la bandera.
