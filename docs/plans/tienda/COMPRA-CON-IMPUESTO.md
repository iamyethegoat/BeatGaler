# Tienda: comprar desde un país con impuesto

Piezas hechas y **sin conectar**: con `BEATGALER_STORE_TAX_COUNTRIES` vacía nada cambia. El resto de la tienda, en [CONTRATO.md](CONTRATO.md).

## Cómo funciona

- El impuesto se suma al precio (29 US$ + 5,51 de IVA alemán = 34,51) y se congela en `store_order_taxes` (0125), en la misma transacción que crea el pedido. La licencia la cobra el productor; el impuesto, la plataforma.
- Con Stripe son dos cobros a una tarjeta, escrita en la página del pedido: se reserva la licencia, se cobra el impuesto y se cobra la licencia. Si algo falla, se suelta o se devuelve todo; `pass()` termina lo que quede a medias. Estados y fallos: `cloud-server/store/tax-payment.js`.
- Si la licencia se devuelve entera o se pierde en una disputa, el impuesto vuelve solo, después de ella. Una devolución parcial no lo mueve.
- La tarjeta tiene que ser del país declarado, o de uno abierto sin impuesto. Se comprueba antes de cobrar.
- Tasas y territorios: `cloud-server/store/vat.js`. Un país con impuesto que esté en la lista de compradores pero no en la de impuestos queda cerrado.

## Lo que es común a cualquier proveedor

`vat.js`, `tax-report.js` y la tabla no saben de Stripe. Quien cobre con otro (`provider = 'PAYPAL'`):

1. `quote(país, precio)` y `freezeTax(client, { orderId, provider, tax, expiresAt })`.
2. Cuando **su** cobro esté completado, no pendiente: `state = 'COLLECTED'`, `tax_payment_id`, `collected_at`. El de la licencia (`license_payment_id`) puede apuntarse antes o después.
3. Cuando la base ponga la fila en `BACK` (la licencia ya se devolvió): devolver el impuesto y guardar `state = 'REFUNDED'`, `tax_refund_id`, `refunded_at`.
4. `settled_at` cuando no quede nada por hacer. La pasada de Stripe no toca esas filas.

## Rutas que faltan (públicas, con el token en el cuerpo)

| Ruta | Cuerpo | Respuesta |
|---|---|---|
| `POST orders/pay` | `{ token, cardId }` | `{ status, problem, action }` |
| `POST orders/pay/resume` | `{ token }` | igual |

`status`: `CARD` (falta tarjeta; `problem` dice qué pasó con la anterior), `ACTION` (confirmar con el banco), `WAITING` (volver a preguntar), `PAID`, `CLOSED`. Las dibuja `src/features/store/pay/CardPayment.tsx`.

## Operador

`moderation-cli.js store-taxes 2027 1`: impuesto cobrado y devuelto en ese trimestre (UTC), por país y tasa, y los cobros que no consiguen terminar. En centavos de US$: la UE se declara en euros y el Reino Unido en libras.

## CSP

La Web no manda hoy ninguna `Content-Security-Policy`, así que Stripe.js funciona sin cambiar nada en `deploy/web/beatgaler.com.conf`. Si algún día se pone una, lo mínimo que pide Stripe, además de lo nuestro:

```
script-src  https://js.stripe.com https://*.js.stripe.com
frame-src   https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com
connect-src https://api.stripe.com
```

Tampoco se puede activar el aislamiento entre orígenes (COOP/COEP) en la página que cobra.
