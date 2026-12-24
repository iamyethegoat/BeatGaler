# 0007 · Perfiles, carpetas, galería pública y denuncias

**Decisión del propietario (2026-12-18).** Quien puede escuchar un beat también puede descargarlo: el MP3 con sus tags y su portada, y nada más. Stems y proyecto (PROJECT y FILES:n) solo para quien compró stems (PURCHASE) y para un colaborador (COWORK); el dueño, todo. La migración `0084` unifica el acceso sin cambiar la visibilidad ni la vigencia de las puertas.

**Contexto.** La Ola 4 da a cada cuenta un perfil público en `/<@>`, carpetas que organizan los beats y deciden su visibilidad, y un cauce de denuncias. Las porciones S1–S7 dejaron el modelo (0070–0073) y los servicios sin HTTP. Faltaba montarlos sin abrir tres riesgos: que un beat privado salga por el perfil, que el perfil sirva para enumerar cuentas y que la superficie nueva exista en producción antes de que el propietario la encienda. Decisiones de producto: `DISENO-OLA4` §8 (16-dic).

**Decisión.**
- **Una sola bandera:** todo cuelga de `BEATGALER_DOORS_ENABLED`. `catalog-assembly.assemblePublicSide` solo construye el lado público (`profiles`, `folders`, `public-gallery`, `moderation`) si existen las puertas; sin ellas es `null`, cada ruta responde 404, `PATCH /beats/:id` y `BULK_PATCH` no aceptan `sharing` y `/context` anuncia `profile`, `folders`, `visibility` y `reports` en `false`. El diseño dejaba carpetas y moderación siempre montadas; se ponen tras la bandera porque hacer pública una carpeta crea perfil y puerta.
- **Mismo router, por instancia:** `catalog/public-routes.js` monta las rutas en el router de `/catalog/v1` (`routes.createCatalogRouter`), con su `no-store` y su mapeo de errores. No hay router ni parser nuevos ni parches globales de Express.
- **Sesión opcional:** `/catalog/v1/public/profiles/:handle…` lee la sesión que ya resolvió el resolutor único (`identity-authority.actorOf`) y, sin ella, sirve al visitante. Va después del resolutor (a diferencia de `/share/v1`, ADR-0006): una cookie caducada recibe su 401 y se borra, y el cliente repite sin sesión. Los POST con sesión pasan por el CSRF de siempre.
- **Perfil vacío.** Si existe y está visible, el perfil abre aunque aún no publique ningún beat.
- **Un único 404:** toda negativa de una ruta pública (no existe, retirado, reservado, privado, puertas apagadas) responde el mismo cuerpo, byte a byte. Nunca sale `usr_…`, el correo ni el nombre de la cuenta.
- **Límites en memoria:** por cuenta con sesión (el doble) o por origen sin ella (HMAC de la IP con una clave del proceso): perfil 900/min, listados 600/min, tags 200/min, acceso 600/min y 15 000 archivos/hora (un origen son muchas personas: los teléfonos de una compañía comparten IP); comprobar un @, 20/min por cuenta. Reutiliza `share-limits.createShareLimits`; un solo proceso Cloud (ADR-0004). Responden `429 RATE_LIMITED` con `Retry-After`; las esperas de los servicios (`retryAfterMs`, `retryAt`) también salen en esa cabecera.
- **Precondiciones:** perfil con `If-Match: W/"p-<v>"` o `If-None-Match: *`; carpeta con `If-Match: W/"f-<v>"`; las órdenes llevan `Idempotency-Key`, era y época.
- **Denuncias:** solo con sesión y correo verificado, y solo sobre lo que quien denuncia ve; nada se oculta solo. Decide el propietario con `operator/moderation-cli.js`. Los avisos salen por `moderation-mail.js`, que `server.js` arranca con el notificador de correo de cuentas y para antes de cerrar PostgreSQL; el aviso al moderador va a `BEATGALER_MODERATION_ALERT_TO`.
- **Nombre del dueño en `/share/v1`:** el @ de su perfil si lo tiene; si no, el de la cuenta.
- **Rutas de la Web reservadas:** `src/app/WebExperience.tsx` declara sus rutas en una tabla y una prueba la compara con `handle-rules.RESERVED_HANDLES`.

**Consecuencias.**
- `catalog/api-manifest.json` v20 lista las rutas, los errores y los límites públicos; una prueba lo compara con lo montado.
- Los límites se pierden al reiniciar el Cloud y no se comparten entre procesos (hoy hay uno).
- **Lectura del visitante.** El perfil usa `/session`, `/session/stop` y `/session/report` bajo su @. Comparte con los enlaces el secreto por pestaña, el HMAC diario de origen, los límites y los arriendos VISITOR. Se comprueba el perfil visible y su puerta PROFILE activa al reservar, renovar e informar. El cierre por secreto funciona incluso tras una retirada. Los archivos siguen pasando por `/access` y la Web ofrece la descarga en el perfil y en las carpetas. Las portadas ya leídas de un perfil se guardan en ese navegador (48 MB y 7 días como mucho) y solo se enseñan con la concesión vigente del mismo archivo y revisión.
- **Pendiente.** Política de reincidencia (D7) sin definir.
- Sin probar con proveedor real ni con sesión en producción.

**Estado.** Aceptada (S8 en `local/limpieza-ola4-s8-20261217`); producción solo con la bandera encendida por el propietario.

**Fuentes.** `E:\777\app\BeatGaler-arq\plan-v2-20261214\DISENO-OLA4-borrador.md` (§2.8, §4, §8); `cloud-server/catalog/{public-routes,routes,profiles,folders,public-gallery,moderation}.js`, `cloud-server/catalog-assembly.js`, `cloud-server/moderation-mail.js`, `cloud-server/server.js`.
