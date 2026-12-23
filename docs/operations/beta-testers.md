# Beta testers

Decisión del propietario (2026-12-23). Código: `cloud-server/beta-testers.js` (todas las fechas en un solo sitio), migración `0114`.

## Qué hace

- El propietario crea **enlaces personales** `beatgaler.com/beta/<código>` en Settings → Account → «Beta links» → **Create beta link** (lo copia al portapapeles; «Show» lista los creados: sin usar / usado por @quien).
- Cada enlace sirve para **una sola cuenta**. Quien lo abre y crea cuenta (o ya tiene sesión) recibe **Producer gratis, sin tarjeta, hasta el 31-mar-2027 23:59:59 UTC**. Una cuenta que ya es beta tester no gasta otro enlace. Desde esa fecha ningún enlace funciona.
- Si ya pagaba un plan igual o mayor no pierde nada: gana el plan más alto.
- En el plan se lee «Beta tester · Producer free until Mar 31, 2027».
- Avisos en la app, solo a beta testers que aún no pagan: del 18 al 31 de marzo «Your beta ends Mar 31 — keep Producer at 70% off»; del 1 al 14 de abril «70% off your first year — ends Apr 14». Ambos con «See plans».
- **Descuento:** del 1 al 14 de abril de 2027 (UTC), quien tuvo un lugar ve Producer (mensual y anual) con el precio del descuento, el ahorro en dólares y «ends Apr 14», y lo paga así. El servidor comprueba quién compra y la fecha; fuera de esos días o para cualquier otra cuenta, el precio normal.

## Activarlo (lo hace el propietario)

1. Variable `BEATGALER_ADMIN_USER_IDS` del Cloud: el id de usuario del propietario (varios, separados por comas). **Vacía = nadie puede crear enlaces.** Reiniciar el Cloud.
2. Antes del 1 de abril, crear en Polar el descuento: **70 %**, duración **12 meses** («repeating»), limitado a los productos Producer mensual y anual, **con fecha de fin 15-abr-2027 00:00 UTC**. Poner su identificador en `POLAR_BETA_DISCOUNT_ID` (el del entorno en uso) y reiniciar. Sin la variable no hay descuento.
3. El token de Polar necesita `discounts:read` (el mismo permiso del pago anual). El servidor lee de Polar cuánto descuenta para mostrar el precio; si no puede leerlo, no hay precio beta.

Notas: este descuento nunca se aplica solo a los demás compradores, aunque no tenga código. El texto «70%» de los avisos es fijo; si el descuento de Polar fuera otro, el precio y el ahorro mostrados serían los reales de Polar.
