# 0006 · Enlaces y Quick Packs públicos (`/share/v1`)

**Decisión del propietario (2026-12-18).** Quien puede escuchar un beat también puede descargarlo: el MP3 con sus tags y su portada, y nada más. Stems y proyecto (PROJECT y FILES:n) solo para quien compró stems (PURCHASE) y para un colaborador (COWORK); el dueño, todo. La migración `0084` unifica el acceso sin cambiar la visibilidad ni la vigencia de las puertas.

**Contexto.** La Ola 3 deja que un artista abra un enlace en el móvil y oiga un beat sin cuenta. Un pack es una puerta PACK y un enlace, una puerta LINK (ADR-0005). El visitante no tiene sesión y el resolutor de sesión responde 401 y borra las cookies si llega una caducada: un productor con sesión vieja vería un error al abrir un enlace.

**Decisión.**
- **Token derivado:** HMAC-SHA256 de una clave del anillo del servidor (HKDF, `bg-door-token:v1`) sobre `dueño|puerta`, 16 bytes en base64url (`catalog/door-tokens.js`). Solo se guardan su sha256 y la versión de la clave; el dueño vuelve a copiar su enlace porque se recalcula. Nunca va a logs ni a `result_json`.
- **API pública aparte:** `/share/v1` (`catalog/share-routes.js` sobre `share-public.js`) se monta en `server-core.js` después del CORS y antes de los módulos de cuentas y del resolutor de sesión (`catalog-boot.mountShare`), con su propio parser de 16 KiB. Sin cookie, CSRF ni `Set-Cookie`; exige JSON, `X-BeatGaler-Share: 1` y un `Origin` de la Web (la misma regla que el CORS). Toda ausencia responde el mismo 404, byte a byte. El token viaja solo en el cuerpo de un POST.
- **Visitante sin cuenta:** un secreto por pestaña (`sessionStorage`) en el cuerpo; el servidor usa su sha256. La IP se reduce a un HMAC diario (`trust proxy` = `BEATGALER_TRUST_PROXY_HOPS`, 1 detrás de nginx). Los límites viven en memoria (un solo proceso, ADR-0004).
- **Bots VISITOR:** el visitante arrienda solo bots VISITOR (solo leen los cajones), con cerrojo y topes propios; un trigger SQL impide darle un bot TRANSPORT. Se precalientan al arrancar, después de los TRANSPORT. Los topes (`drawers.VISITOR_CAPS`) cuentan con que una IP son muchas personas: un origen no pasa de la cuarta parte de los sitios y una puerta no pasa de dos tercios. El sitio se suelta al cerrar la página y también al ocultarla sin nada sonando ni bajando; al volver se abre otro.
- **Contadores anónimos:** `access_door_stats` cuenta reproducciones (`/played`), descargas (`/downloaded`, con acceso vigente) y copias guardadas (Ola 5); uno por visitante, beat y 30 min.
- **Ensamblado único:** `shared-media.buildDoors` construye con el anillo los tokens, el almacén de puertas, el acceso compartido, los packs y enlaces del dueño (`share-store`) y, si hay Direct B, la API pública. Todo tras `BEATGALER_DOORS_ENABLED` (apagada: 404). `/context` anuncia `capabilities.sharing` solo con las dos mitades.

**Consecuencias.**
- Manifiestos: `catalog/api-manifest.json` v20 (rutas del dueño) y `catalog/share-api-manifest.json` v2; una prueba los compara con las rutas montadas.
- nginx sirve `/p/` y `/l/` con `share.html` y enmascara el token en el log; cada `location` con `add_header` propio repite las cabeceras de seguridad (nginx no las hereda).
- Sin probar con proveedor real: capacidad de los bots VISITOR (puerta G-SHARE, B1).
- El nombre público del dueño (`ownerName`) lo da una sola función inyectada, `identity-authority.publicName` (hoy `users.username` de una cuenta viva; la Ola 4 la cambia por el @ del perfil público). Nunca sale el id, el correo ni nada privado.

**Estado.** Aceptada (S5 integrada en `local/limpieza-ola3-s5-20261217`); producción solo tras la Ola 2 y con la bandera encendida por el propietario.

**Fuentes.** `E:\777\app\BeatGaler-arq\plan-v2-20261214\DISENO-OLA3-borrador.md` (§0, §2, §3, §9); `cloud-server/catalog/{door-tokens,share-store,share-public,share-routes,share-limits,visitor-direct}.js`, `cloud-server/catalog-boot.js`, `cloud-server/server-core.js`.
