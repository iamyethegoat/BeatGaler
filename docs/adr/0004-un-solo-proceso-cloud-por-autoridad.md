# 0004 · Un solo proceso Cloud por autoridad PostgreSQL

**Contexto.** Cada proceso Cloud carga usuarios y sesiones desde PostgreSQL una sola vez y las mantiene en memoria (tres copias: mapas de `server-core`, `IdentitySnapshot` y la base del delta multiproceso); solo se refrescan con mutaciones del propio proceso. Con dos procesos, una sesión creada en uno se rechaza en el otro (401 `SESSION_EXPIRED`), un usuario insertado en PostgreSQL no existe hasta reiniciar y, tras cambiar la contraseña en uno, el otro sigue aceptando la antigua (X87, X110). Producción corre un solo Cloud en una EC2 y despliega sin solapamiento, pero nada lo hacía cumplir.

**Decisión.** Hacer cumplir el invariante (M7.4d, opción c) en lugar de sincronizar procesos.
- Con autoridad `postgres`, el Cloud toma `pg_try_advisory_lock` (clave de sesión `0x424753434c4f5544`, «BGSCLOUD») en un cliente dedicado, después de las migraciones y antes del snapshot y de `listen`. Reintenta hasta 30 s (menos que el sondeo de `activate-release.sh`) y, si no lo obtiene, sale con `STOP-ENV CLOUD_AUTHORITY_ALREADY_HELD`.
- Si la conexión del lock se pierde, el proceso drena HTTP, cierra recursos y sale con código 1 (systemd lo reinicia); el lock se libera al cerrarse la conexión del backend.
- El worker y las CLI no toman el lock.
- Se descartan la lectura por fila (a) hasta M7.5 núcleo y el refresco por LISTEN/NOTIFY (b), que añade estado eventual sobre tres copias.

**Consecuencias.**
- Escalar a varios procesos (blue/green, balanceador) exige antes M7.5 núcleo y la lectura por fila por diseño; hasta entonces un segundo Cloud no llega a estar listo.
- SQL de identidad fuera del Cloud (SQL manual) con el Cloud vivo no se ve hasta reiniciar.
- Antes de desplegar la guarda hay que confirmar por lectura en el host (A5) que corre un solo Cloud y que la base no la comparte otro entorno; si hubiera dos, la guarda tumbaría uno.
- X87/X110 quedan acotadas, no cerradas. Sin probar: número real de procesos en el host, pérdida del lock con RDS y latencia de detección de cortes silenciosos.

**Estado.** Aceptada. d0–d2 integradas en `local/limpieza-m7-body-fix`; despliegue pendiente de A5.

**Fuentes.** `cloud-server/single-cloud-guard.js`, `cloud-server/server.js`, `docs/operations/DEPLOY-AWS.md` (sección «Un solo Cloud por autoridad PostgreSQL»); `DISENO-M7.4d.md`, `REPORTES/M7.4d-d0.md`, `REPORTES/M7.4d-d1.md`; X87, X110.

**Sucesión X80-C E6 (2026-12-02, unión 2 · U3a).** Las tres copias en memoria (mapas de `server-core`, `IdentitySnapshot`, delta multiproceso) y la cola global de escritura con su veneno se retiraron: cada mutación es un comando SQL sellado por cuenta (`identity-admission.createSealedCommand`) y cada lectura va a PostgreSQL. Cubren la garantía `tests/x80-commit-isolation.test.cjs` y `x80-commit-isolation-postgres.integration.cjs` (el COMMIT de una cuenta no retiene `/healthz` ni a otra). La guarda de un solo Cloud se mantiene hasta revisar el resto de estado por proceso (OAuth, antiabuso en memoria); el contexto de este ADR es histórico.
