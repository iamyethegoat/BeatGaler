# Tienda: comprar desde un país con impuesto

Conectado y **apagado**: con `BEATGALER_STORE_TAX_COUNTRIES` vacía nada cambia. El resto de la tienda, en [CONTRATO.md](CONTRATO.md); cómo abrirlo, en [APERTURA.md](APERTURA.md).

## Cómo funciona

- El impuesto se suma al precio (29 US$ + 5,51 de IVA alemán = 34,51) y se congela en `store_order_taxes` (0125), en la misma transacción que crea el pedido. La licencia la cobra el productor; el impuesto, la plataforma.
- El comprador ve el desglose antes de pagar y marca una segunda casilla: quiere los archivos ya y pierde los 14 días (`deliverNow`).
- Si la licencia se devuelve entera o se pierde en una disputa, el impuesto vuelve solo, después de ella. Una devolución parcial no lo mueve.
- Tasas y territorios: `store/vat.js`. Un país con impuesto solo se abre si está en las dos listas, la de compradores y la de impuestos (nunca Corea, Chile, Turquía, India y Brasil).
- **País de quien paga.** Vale el declarado o uno abierto sin impuesto. Si es otro país con impuesto, o uno cerrado, no se vende.

| | Stripe | PayPal |
|---|---|---|
| Dónde se paga | En `/o/<token>`, con el formulario de tarjeta de Stripe | En PayPal, una sola aprobación |
| Cobros | Dos a la misma tarjeta: se reserva la licencia, se cobra el IVA, se cobra la licencia (`store/tax-payment.js`) | Una orden con dos unidades: `license` (al productor) y `tax` (a la plataforma) (`store/paypal-tax.js`) |
| País | Antes de cobrar; tarjeta de otro país: se pide otra | Entre aprobar y cobrar; si no cuadra, no se cobra y el pedido se cierra (`COUNTRY_MISMATCH`) |
| Si falla una parte | Se suelta o se devuelve todo | Licencia no cobrada: devolvemos nuestro IVA. Licencia cobrada e IVA rechazado: se entrega y queda `TAX_NOT_CHARGED` para el operador, porque la parte del productor no la podemos devolver |
| Se entrega | Con los dos cobros hechos | Con la captura del productor `COMPLETED`; la orden puede decir `COMPLETED` con una parte `PENDING` |

`store_order_taxes.state`: `CARD` → `FORWARD` → `COLLECTED`, o `BACK` → `CARD` | `CLOSED` | `REFUNDED`. La base pone `BACK` cuando la licencia se devuelve. La pasada de cada minuto termina lo que quede a medias, cada una lo de su proveedor.

## Pagar en la página del pedido (Stripe)

| Ruta pública | Cuerpo | Respuesta |
|---|---|---|
| `POST orders/pay` | `{ token, cardId }` | `{ status, problem, action }` |
| `POST orders/pay/status` | `{ token }` | igual |

`status`: `CARD` (falta tarjeta; `problem` dice qué pasó con la anterior), `ACTION` (confirmar con el banco), `WAITING` (volver a preguntar), `PAID`, `CLOSED`. Las dibuja `src/features/store/pay/CardPayment.tsx`. Una tarjeta rechazada es `CARD` con su `problem`, no un error: se puede dar otra.

## Operador

- `moderation-cli.js store-taxes 2027 1`: impuesto cobrado y devuelto en ese trimestre (UTC), por país y tasa, y los que no consiguen terminar. En centavos de US$: la UE se declara en euros y el Reino Unido en libras.
- `TAX_NOT_CHARGED`: vendido sin poder cobrar el IVA (PayPal). `TAX_REVERSED`: PayPal nos lo quitó. En los dos, el IVA se debe igual.
- `LICENSE_UNREACHABLE` (Stripe): el productor desconectó su cuenta a media compra. Pasado un día se devuelve el IVA y se cierra el pedido, pero no podemos ver si llegó a cobrar la licencia: preguntárselo con el id del pago (`licensePayment`). Una reserva sin cobrar caduca sola.

## Sin comprobar

- El formulario real en el navegador y el paso del banco completo (Stripe).
- PayPal: la orden con dos unidades cobrando a un productor por `payee.merchant_id`, y devolver nuestra parte sola.

## CSP

La Web no manda hoy ninguna `Content-Security-Policy`, así que Stripe.js funciona sin cambiar nada en `deploy/web/beatgaler.com.conf`. Si algún día se pone una, lo mínimo que pide Stripe, además de lo nuestro:

```
script-src  https://js.stripe.com https://*.js.stripe.com
frame-src   https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com
connect-src https://api.stripe.com
```

Tampoco se puede activar el aislamiento entre orígenes (COOP/COEP) en la página que cobra.

## Dudas legales de los textos v3 (sin resolver)

Cada punto necesita un asesor o la decisión del propietario.

1. **Quién debe el IVA.** Los textos dicen que vende el productor y que BeatGaler cobra y paga el IVA. En la UE, a una plataforma que participa en la venta de un servicio digital se la trata normalmente, solo a efectos de IVA, como si lo hubiera comprado y revendido (artículo 9 bis del Reglamento 282/2011). Comprobar que §1, A3 y B7 encajan, y cómo lo ve el Reino Unido.
2. **Compradores que son empresa.** Aquí todos pagan IVA: no hay campo para un número de IVA.
3. **Prueba del país.** La UE pide normalmente dos pruebas que coincidan. Guardamos el país declarado, el de la tarjeta o la cuenta de PayPal, el de facturación si llega y la IP; solo se comparan los dos primeros. Una tarjeta de un país abierto sin IVA se acepta y se cobra el IVA del país declarado.
4. **Los 14 días.** La casilla, la frase del contrato y el correo con el enlace pretenden ser el consentimiento, el reconocimiento y su confirmación. ¿Tiene que repetirlos el propio correo?
5. **Devoluciones parciales.** El IVA no vuelve solo. ¿Debe volver la parte proporcional?
6. **Territorios sin código propio** (Livigno, Büsingen, Monte Athos…). A2 dice que no se vende ahí, pero nada lo impide si el comprador elige el país.
7. **Facturas.** Nadie emite todavía una factura con IVA.
8. **Cuánto se guardan las pruebas.** El régimen de la UE pide 10 años; la política de privacidad dice «mientras lo exija la ley fiscal».
9. **Lo que ya venía de la v2.** Los límites de responsabilidad y las cláusulas de ley aplicable no se han revisado para consumidores de la UE y el Reino Unido.
10. **Aviso de cambios.** C3 promete avisar por correo a los vendedores 15 días antes de los cambios importantes. Publicar la v3 lo es, y además les hace volver a firmar.
