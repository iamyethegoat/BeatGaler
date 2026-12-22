# Pago anual en Polar

El precio anual vive en Polar: el servidor lo lee del producto anual y la pantalla de planes muestra ese mismo precio. Para cambiarlo (un descuento hoy, otro precio mañana) no se toca el código ni el servidor.

## Activarlo (una vez, lo hace el propietario)

1. En Polar (producción) crear dos productos de suscripción que se renuevan **cada año**, con **un solo precio fijo en USD**, sin prueba gratis:
   - «BeatGaler Producer — Yearly» (plan `paid_entry`), precio decidido: USD 49.00.
   - «BeatGaler Studio — Yearly» (plan `highest_paid`), precio decidido: USD 99.00.
2. Poner en el servidor solo el identificador de cada producto:
   ```
   POLAR_PRODUCTION_PAID_ENTRY_ANNUAL_PRODUCT_ID=
   POLAR_PRODUCTION_HIGHEST_PAID_ANNUAL_PRODUCT_ID=
   ```
   (En sandbox, las mismas con `POLAR_SANDBOX_`.) Sin ellas, la app sigue solo con mensual.
3. Reiniciar el Cloud. `node cloud-server/scripts/web-billing-preflight.cjs` debe listar `paid_entry_annual_v1` y `highest_paid_annual_v1`. En Settings → Plan aparece «Monthly / Yearly».

## Cambiar el precio anual

En Polar, abrir el producto anual y cambiar su precio. Nada más.

- La app muestra el precio nuevo en unos 5 minutos.
- La tarjeta anual muestra sola, tachado, lo que cuestan 12 meses al precio mensual (USD 83.88 Producer, USD 143.88 Studio) y el ahorro real («Save 41%» con 49, «Save 31%» con 99). Ambos se calculan del precio de Polar y del mensual, redondeados hacia abajo: nunca dicen más de lo que se ahorra.
- Quien ya pagaba el anual conserva su precio (Polar no los mueve) y sigue con su plan.

## Lo que el servidor cuida

- Nunca cobra otra cantidad que la mostrada: la app manda el precio que vio y el servidor lo compara con el de Polar justo antes de abrir el pago. Si cambió en medio, no cobra nada y la pantalla enseña el precio nuevo («The price just changed»).
- El producto anual debe tener **un solo precio activo en USD**. Si no se puede leer (producto archivado, sin precio en USD, dos precios en USD, renovación que no es anual), la app deja de ofrecer el anual de ese plan y el mensual sigue igual.
- Polar puede cobrar en otras monedas si se activan en el producto; mantener solo USD, igual que los mensuales.
- Los precios mensuales siguen fijos en el código (`cloud-server/billing-commercial-catalog.js`) y deben coincidir con Polar; un mensual distinto apaga el cobro.

## Cambio entre mensual y anual

Un suscriptor cambia de mensual a anual (o al revés) desde la gestión de suscripción de Polar («Manage subscription»). La pantalla de planes dice «Billed yearly» y, si hay un cambio programado, «Scheduled: yearly billing». Sin verificar todavía en Polar real.
