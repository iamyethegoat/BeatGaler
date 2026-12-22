# Pago anual en Polar

En Polar se pone el **precio completo** del anual y, cuando se quiera, un **descuento de Polar** que se aplica solo. La app y la página de pago de Polar muestran lo mismo: el precio completo tachado y el descuento. No se toca el código ni el servidor para cambiar precios o descuentos.

## Activarlo (una vez, lo hace el propietario)

1. En Polar (producción) crear dos productos de suscripción que se renuevan **cada año**, con **un solo precio fijo en USD** (el precio completo), sin prueba gratis:
   - «BeatGaler Producer — Yearly» (plan `paid_entry`).
   - «BeatGaler Studio — Yearly» (plan `highest_paid`).
2. Poner en el servidor solo el identificador de cada producto:
   ```
   POLAR_PRODUCTION_PAID_ENTRY_ANNUAL_PRODUCT_ID=
   POLAR_PRODUCTION_HIGHEST_PAID_ANNUAL_PRODUCT_ID=
   ```
   (En sandbox, las mismas con `POLAR_SANDBOX_`.) Sin ellas, la app sigue solo con mensual.
3. El token de Polar del servidor debe poder **leer descuentos** (permiso `discounts:read`). Sin él, la app muestra y cobra el precio completo, sin descuento.
4. Reiniciar el Cloud. `node cloud-server/scripts/web-billing-preflight.cjs` debe listar `paid_entry_annual_v1` y `highest_paid_annual_v1`. En Settings → Plan aparece «Monthly / Yearly».

## Poner o cambiar un descuento

En Polar → Discounts, crear un descuento:

- **Sin código** (un descuento con código es para que el cliente lo escriba; esos no se aplican solos).
- **Limitado al producto anual** (Products: el producto «Yearly» que corresponda). Uno sin productos no se aplica solo.
- Porcentaje o cantidad fija en USD. Fechas de inicio y fin, y máximo de usos, si se quieren: la app las respeta.
- **Duración:** «Once» = solo el primer año (la app dice «Save 41% the first year»); «Forever» = cada año.

La app lo muestra en unos 5 minutos. Para quitarlo, se borra o se le pone fecha de fin. Si hay dos descuentos activos para el mismo producto, se aplica el más grande.

Ejemplo con los precios decididos (49 y 99): precio completo 83.88 con un descuento de 41.58 % → USD 49.00, «Save 41%»; precio completo 143.88 con un descuento de 31.19 % → USD 99.00, «Save 31%». El porcentaje mostrado se redondea hacia abajo.

## Lo que el servidor cuida

- Nunca cobra otra cantidad que la mostrada: la app manda el precio que vio; el servidor lo compara con el precio y el descuento de Polar antes de abrir el pago, y comprueba la cantidad que Polar calcula en la página de pago. Si algo cambió, no cobra nada y la pantalla enseña el precio nuevo («The price just changed»). Si Polar redondea un porcentaje distinto, desde entonces se muestra la cifra de Polar.
- El producto anual debe tener **un solo precio activo en USD**. Si no se puede leer, la app deja de ofrecer el anual de ese plan y el mensual sigue igual.
- Quien ya pagaba el anual conserva su precio y su plan.
- Los precios mensuales siguen fijos en el código (`cloud-server/billing-commercial-catalog.js`) y deben coincidir con Polar.

## Cambio entre mensual y anual

Desde la gestión de suscripción de Polar («Manage subscription»). La pantalla de planes dice «Billed yearly». Sin verificar todavía en Polar real.
