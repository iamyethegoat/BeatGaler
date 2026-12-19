# Pago anual en Polar (activarlo)

El código vende el pago anual en cuanto el servidor tiene los dos productos anuales de Polar. Sin ellos, la pantalla de planes no muestra «Monthly / Yearly» y todo sigue como hoy (solo mensual).

## Qué crear en Polar (cuenta de producción, lo hace el propietario)

Dos productos nuevos, de suscripción, con **un solo precio fijo en USD** y **renovación cada año** (intervalo `year`, cada 1):

| Producto | Plan de BeatGaler | Precio en código |
| --- | --- | --- |
| BeatGaler Producer — Yearly | `paid_entry` | USD 49.00 / año (`4900`) |
| BeatGaler Studio — Yearly | `highest_paid` | USD 99.00 / año (`9900`) |

- Precios decididos por el propietario (2026-12-19). La tarjeta anual muestra tachado lo que cuestan 12 meses al precio mensual (USD 83.88 y USD 143.88) y el ahorro real: «Save 41%» y «Save 31%» (redondeado hacia abajo). Ambos salen de los precios reales; si cambia un precio, cambian solos.
- Sin prueba gratis ni códigos de descuento en Polar, igual que los mensuales: el «descuento» es el precio anual mismo.
- Mismos beneficios en Polar que su mensual (si el mensual tiene alguno).
- El precio de Polar debe ser **exactamente** el del código (`cloud-server/billing-commercial-catalog.js`, `amountMinor`). Si no coincide, el cobro entero se apaga al arrancar (`WEB_BILLING_MAPPING_MISMATCH`) en lugar de cobrar otra cantidad. Cambiar el precio = cambiar ese número y el de Polar a la vez.

## Variables del servidor

Las cuatro van juntas por producto (las dos de un producto, o ninguna):

```
POLAR_PRODUCTION_PAID_ENTRY_ANNUAL_PRODUCT_ID=
POLAR_PRODUCTION_PAID_ENTRY_ANNUAL_PRICE_ID=
POLAR_PRODUCTION_HIGHEST_PAID_ANNUAL_PRODUCT_ID=
POLAR_PRODUCTION_HIGHEST_PAID_ANNUAL_PRICE_ID=
```

Para el sandbox, las mismas con `POLAR_SANDBOX_`.

## Comprobar

1. `node cloud-server/scripts/web-billing-preflight.cjs` con el entorno del servidor: debe decir `PASS production paid_entry_monthly_v1 paid_entry_annual_v1 highest_paid_monthly_v1 highest_paid_annual_v1`.
2. Reiniciar el Cloud. En Settings → Plan aparece «Monthly / Yearly».
3. El webhook de Polar no cambia: los avisos de los productos anuales llegan al mismo punto y se reconocen por su producto.

## Cambio entre mensual y anual

Un suscriptor cambia de mensual a anual (o al revés) desde la gestión de suscripción de Polar («Manage subscription»), igual que cambia de plan. La pantalla de planes dice «Billed yearly» y, si hay un cambio programado, «Scheduled: yearly billing».
