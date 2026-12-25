# Despliegue AWS reproducible (V1)

**Regla:** Web y Cloud salen del **mismo commit de `main`** (el script se niega desde otra rama). Nunca se edita código en el host. Todo cambio pasa por git → `scripts/aws/deploy.sh`.

## Topología de producción

- EC2 `i-0f42024c9a80e7f65` (`galer-cloud-prod`, us-east-2), nginx + `beatgaler-cloud.service` + `beatgaler-catalog-worker.service`.
- RDS PostgreSQL 18 `galer-cloud-prod`; credenciales en Secrets Manager (`beatgaler/prod/postgres`).
- Salida a Internet del Cloud para medición: con `BEATGALER_DEPLOYMENT_ENV=production`, cada compra confirmada envía un evento a `eu.i.posthog.com` (`billing-purchase-analytics.js`). Si no llega, el cobro y el acceso no cambian.
- Cloud: `/home/ec2-user/BeatGaler-releases/<sha12>/` (inmutable, `RELEASE_SHA`), activa = symlink `current`.
- Web: `/var/www/beatgaler-web/releases/<sha12>/` (con `.well-known/source-sha.txt`), activa = symlink `current`.
- **Estado persistente** (sesiones, vínculos de instalación, snapshots JSON, ciclo de vida, diagnóstico Direct): `/var/lib/beatgaler/state` (`BEATGALER_STATE_DIR`). Transporte (pool, MASTER, vaults): `/var/lib/beatgaler/runtime`. Ninguno vive dentro de una release.
- Arranque: `/usr/local/bin/beatgaler-start cloud|worker`, instalado desde `deploy/aws/beatgaler-start.sh` del SHA activo. Sin secretos en el script: los lee de `/etc/beatgaler-direct.env`, `/etc/beatgaler-production.env`, `/etc/beatgaler-oauth.env`, Secrets Manager y `LoadCredential`.

## Un solo Cloud por autoridad PostgreSQL (M7.4d)

- **Invariante:** un único proceso Cloud por autoridad PostgreSQL. Lo impone `cloud-server/single-cloud-guard.js`: advisory lock `0x424753434c4f5544` en un cliente dedicado, tomado antes de escuchar. Un segundo Cloud reintenta 30 s y sale con `STOP-ENV CLOUD_AUTHORITY_ALREADY_HELD`; si el Cloud pierde el lock (cae la conexión) drena y sale con código 1. El worker (`beatgaler-catalog-worker`) no lo toma.
- **Nota operativa:** el SQL de identidad hecho fuera del Cloud (SQL manual, `native-cli --reset`) con el Cloud vivo **no se ve hasta reiniciarlo** (el almacén de identidad es por proceso). Con dos procesos la contraseña antigua seguiría valiendo en el que no la cambió (X87/X110); por eso existe la guarda. X87 queda **acotada**, no cerrada: la solución completa (lectura por fila) es M7.5n-n5.
- **Requisitos para DESPLEGAR la guarda (NO VERIFICADOS; los confirma el propietario):**
  1. `Restart=` en `beatgaler-cloud.service` (unidad no versionada). Sin él, al perder el lock el Cloud queda caído.
  2. Confirmar por lectura en el host (A5) que corre un solo Cloud y que la base no la comparte otro entorno: `systemctl cat beatgaler-cloud beatgaler-catalog-worker`, `pgrep -fa 'cloud-server/server.js'`, `nginx -T` (upstream/`proxy_pass`).
  3. Comportamiento ante failover o reinicio de RDS: el Cloud sale y systemd lo reinicia.

## Presupuesto de conexiones PostgreSQL

- `BEATGALER_POSTGRES_EXTERNAL_WAIT_POOL_MAX` limita las sesiones que esperan a Polar o Telegram (entero 1–100, por defecto 3). La adquisición usa `BEATGALER_POSTGRES_CONNECT_TIMEOUT_MS`.
- Cloud con autoridad PostgreSQL: `BEATGALER_POSTGRES_POOL_MAX` + espera externa + 1 del cerrojo (14 por defecto). Worker de catálogo: solo el pool principal (10 por defecto). Ambos suman 24 por defecto.
- Por CLI adicional: conciliación 10 + espera, reparación Direct 3 + espera, sandbox e2e 6 + espera, daily 6 + espera + 1, failed-renewal 8 + espera + 1, daily-repair 10. Sumar también las conexiones administrativas que coincidan.
- El límite efectivo de RDS y la reserva administrativa siguen **NO VERIFICADOS**.

## Desplegar

```bash
aws login                      # sesión AWS válida
git push origin <rama>         # el SHA debe estar publicado
bash scripts/aws/deploy.sh
```

El script: comprueba árbol versionado limpio y push → `npm run build:web` + `source-sha.txt` → `git archive` del Cloud → S3 (`beatgaler-deploy-…/releases/<sha>/`) → URLs prefirmadas (1 h) → SSM ejecuta `deploy/aws/activate-release.sh` de ese SHA.

`activate-release.sh`: verifica SHA-256 de artefactos; crea las releases (reutiliza `node_modules` si el lock es idéntico); respalda scripts/unidades en `/home/ec2-user/beatgaler-backups/activate-*`; la primera vez migra el estado a `/var/lib/beatgaler/state` y extrae X OAuth/MASTER a `/etc/beatgaler-oauth.env` sin imprimirlos; cambia symlinks atómicamente; arranca y exige `/readyz` con `sourceSha` = SHA y `source-sha.txt` = SHA. **Si algo falla, NO hay rollback automático** (E5, corte P10+P11+E6): la release previa escribía cuentas en JSON y no es compatible con la autoridad PostgreSQL (0047); el script detiene Cloud y worker y pide restauración manual (`POSTGRES-RESTORE.md`). Solo migra `cloud-data.json`; los archivos JSON de cuentas ya no se exigen. Nunca borra releases antiguas.

## Rollback manual

```bash
ln -sfn /home/ec2-user/BeatGaler-releases/<sha12-anterior> /home/ec2-user/BeatGaler-releases/current.tmp && mv -T …/current.tmp …/current
ln -sfn /var/www/beatgaler-web/releases/<sha12-anterior> /var/www/beatgaler-web/current.tmp && mv -T …/current.tmp …/current
systemctl restart beatgaler-cloud beatgaler-catalog-worker
```

**Migraciones y vuelta atrás.** El Cloud aplica las migraciones nuevas al arrancar. Un binario anterior se niega a arrancar (Cloud y worker) si la base tiene migraciones que no conoce (`CATALOG_SCHEMA_AHEAD`, `cloud-server/postgres-migrations.js:263-271`), (desde el corte E5 ya no hay rollback automático en `activate-release.sh`). Antes de desplegar un SHA que añade migraciones (p. ej. `0043_account_tombstones.sql`, X111), hacer el respaldo SQL y decidir el procedimiento de vuelta atrás. Volver a un SHA sin esa migración exige retirar su fila de `schema_migrations`; la tabla aditiva puede quedarse, porque el código anterior no la usa. Esa operación es manual, sobre la base de producción, y necesita autorización del propietario.

**Primer despliegue tras la limpieza (0043–0047), simulado en laboratorio el 2026-12-03** (`POSTGRES-RESTORE.md` §9). Cada migración se aplica en su propia transacción. Si `0047` falla (en el simulacro, por `lock_timeout` con una sesión ajena abierta), `0043`–`0046` quedan aplicadas y ni el Cloud nuevo ni el anterior arrancan. La recuperación probada es corregir la causa y volver a arrancar el Cloud nuevo, o restaurar el backup previo en una base nueva y volver al binario anterior. Por eso hay que parar Cloud y worker antes de activar, y el backup previo es obligatorio.

## Proxy y límites por IP (A1)

`beatgaler-start` fija `BEATGALER_TRUST_PROXY_HOPS=1` si los archivos de entorno no dan otro valor: la API llega a través de nginx, un salto. El valor por defecto del código sigue siendo 0.
- Al arrancar, el registro del Cloud debe decir `[proxy] trust-proxy-hops=1`.
- El puerto 4000 del Cloud no debe ser accesible desde fuera de la instancia (grupo de seguridad y escucha). Si lo fuera, cualquiera podría falsificar `X-Forwarded-For` y saltarse los límites por IP: **STOP en el despliegue**.
- El vhost de `api.beatgaler.com` no está en el repositorio (`deploy/web/beatgaler.com.conf` es el de la Web). Comprobar en el host que es un solo salto (nada delante de nginx) y que nginx escribe la IP real como ÚLTIMA entrada: `proxy_set_header X-Forwarded-For $remote_addr;` o `$proxy_add_x_forwarded_for;` (como el bloque `/beatgaler-api/` de la Web; con 1 salto Express toma la última entrada, la que añade nginx). Si no fija la cabecera (reenvía la del cliente sin añadir nada) o hay otro proxy o CDN delante: **STOP en el despliegue**.

## Cierre de todas las sesiones (una vez, al publicar la retirada de Desktop)

Decisión del propietario (2026-12-02): desde ese despliegue, entrar, restaurar, renovar una sesión y darse de alta exigen la cabecera de la Web (`X-BeatGaler-Client: web`), y las sesiones existentes se cierran todas, porque no se pueden separar las de la app de escritorio. La cabecera retira Desktop; no es un control de acceso. Solo lo lanza el integrador, con autorización. **No se ejecuta al arrancar.**

El comando es `cloud-server/scripts/close-all-sessions.cjs`. **Por defecto solo cuenta; cierra solo con `--execute`.**
- No lee `.env` ni ningún otro archivo de configuración: solo el entorno del proceso.
- Se lanza con el entorno y el **usuario del servicio**, con `beatgaler-start close-sessions`, que reutiliza la preparación del Cloud sin mostrar valores. El usuario es `ec2-user`; comprobarlo con `systemctl show -p User beatgaler-cloud`.
- Se niega si falta `BEATGALER_STATE_DIR`, si el directorio no existe o es de otro usuario, o si `session-security-state.json` es de otro usuario o no tiene 0600, que son los permisos con que el Cloud lo reescribe. Lanzado como root dejaría un archivo que el servicio no podría leer, y las revocadas se perderían.
- Informa solo de recuentos: `DRY_RUN`, `STATE_FILE_FOUND`, `SESSIONS_FOUND`, `LOCAL_ALREADY_REVOKED` y `SESSIONS_CLOSED`.

1. Desplegar el SHA con la retirada (`scripts/aws/deploy.sh`). A partir de ahí no se crean sesiones nuevas fuera de la Web.
2. Parar solo el Cloud: `systemctl stop beatgaler-cloud`. Con el Cloud en marcha, su memoria y su archivo de estado devolverían las sesiones. `beatgaler-start close-sessions` lo comprueba con `systemctl is-active beatgaler-cloud`: solo sigue con `inactive` o `failed`; con cualquier otro estado, o sin `systemctl`, se niega (`STOP`, salida 2).
3. Comprobar dueño y permisos: `stat -c '%U %a' /var/lib/beatgaler/state /var/lib/beatgaler/state/session-security-state.json`. Deben ser del usuario del servicio, y el archivo, 600.
4. Ensayo y cierre:
   - `sudo -u ec2-user /usr/local/bin/beatgaler-start close-sessions`: cuenta, `SESSIONS_FOUND: N`.
   - `sudo -u ec2-user /usr/local/bin/beatgaler-start close-sessions --execute`: el cierre normal. Revoca en el estado local, revoca las capacidades vivas de Direct de esas sesiones y las borra de PostgreSQL en una transacción. Responde `SESSIONS_CLOSED: N`.
   - De nuevo sin `--execute`: `SESSIONS_FOUND: 0`.
5. Arrancar: `systemctl start beatgaler-cloud`, comprobar `/readyz` y `[proxy] trust-proxy-hops=1`.

**Qué ve el usuario:** su sesión deja de valer y tiene que volver a entrar en la Web; no pierde datos. Desktop ya no puede entrar ni darse de alta.
**Vuelta atrás:** se puede volver al código anterior (rollback manual), pero **las sesiones cerradas no vuelven**. Si el comando falla a medias, se repite: primero escribe el estado local y después PostgreSQL.

## Flags efectivos (catálogo)

| Flag | LOCAL (LAB real3) | AWS |
|---|---|---|
| `BEATGALER_CATALOG_NATIVE_ENABLED` | true | true |
| `BEATGALER_CATALOG_DIRECT_ENABLED` | true | true |
| `BEATGALER_CATALOG_PREFIX_PACKS_ENABLED` | true | true |
| `BEATGALER_CATALOG_GATEWAY_ENABLED` | real preload (sandbox) | true |
| `BEATGALER_CATALOG_OWNER_G2_RISK_ACCEPTED` | — | true (bots reutilizados sin rotar; **no** es G2 PASS) |
| `BEATGALER_CATALOG_DIRECT_PREWARM_BOTS` | 3 (por defecto) | 1 |
| `BEATGALER_CATALOG_JOURNAL_DIR` (eliminación física) | — | **no configurado** (deshabilitada a propósito) |
| Pool de bots | Bot20 `managed:false` | Bot01–Bot79 gestionados por MANAGER (`getManagedBotToken`) |
| `BEATGALER_DOORS_ENABLED` (puertas de acceso compartido, Ola 2) | — | **no configurado** (apagado: sus rutas responden 404) |
| `BEATGALER_SOCIAL_ENABLED` (amigos, Inbox y copias guardadas, Ola 5; exige también las puertas) | — | **no configurado** (apagado: `/social/v1` y `POST /catalog/v1/copies` responden 404) |
| `BEATGALER_HISTORY_ENABLED` (historial de versiones, Ola 6) | — | **no configurado** (apagado) |
| `BEATGALER_COWORK_ENABLED` (colaborar, Ola 6; exige también historial, puertas y social) | — | **no configurado** (apagado) |
| `BEATGALER_LOOKS_ENABLED` (foto de perfil, Create profile e invitaciones, Ola 8; ver [looks-launch.md](looks-launch.md)) | — | **no configurado** (apagado: `/looks/v1` responde 404) |

Desde el PC (Git Bash), sin entrar a la instancia: `bash scripts/aws/server.sh backup` (snapshot manual de RDS `galer-cloud-prod` en us-east-2, antes de cada deploy), `bash scripts/aws/server.sh env` (ver banderas), `set CLAVE=valor …` (cambiarlas;
guarda una copia del archivo antes), `restart` y `start <orden>` (`beatgaler-start` como ec2-user, p. ej. `start native inspect --environment prod-aws-307631711572 --allow-write-role`).

### Antes de encender historial o Cowork (Ola 6)

1. Migrar (0090–0093) y **reiniciar Cloud y worker**: los dos guardan en memoria `access_door_kinds` la primera vez que lo leen y no ven el tipo `COWORK` hasta reiniciar.
2. Ejecutar `beatgaler-start native inspect --environment prod-aws-307631711572 --allow-write-role` (solo lectura) y revisar la sección `ola6` hasta que diga `CLEAR`:
   - `legacy_cowork_doors`: puertas `COWORK` sin permiso en `catalog_cowork`. Revisarlas con el propietario antes de encender.
   - `history_not_intact`: archivos vigentes que no pasan la comprobación de historial. Con el historial encendido, editar ese beat falla con `BGN04` hasta reparar el archivo.
   - `delegated_in_flight`: operaciones de un colaborador sin terminar. Esperar a que terminen o cancelarlas; con Cowork apagado, cancelar las cierra (`FAILED`, `COWORK_CLOSED`).
3. Hacer un snapshot de RDS justo antes de cambiar las banderas (vuelta atrás: [POSTGRES-RESTORE.md](POSTGRES-RESTORE.md); un restore cierra todos los permisos de Cowork y sus operaciones en vuelo).
4. Encender las banderas **iguales en Cloud y worker** (`/etc/beatgaler-production.env` lo leen los dos) y reiniciar ambos. Con Cowork apagado solo en el worker, su commit cierra (`FAILED`) las operaciones de los colaboradores en vez de instalarlas.

## Cajones compartidos (Ola 2)

- Ninguna cuenta crea grupo propio: las bibliotecas guardan sus archivos cifrados en cajones compartidos. `BEATGALER_VAULT_CREATION` y la línea `vault-creation=` del arranque ya no existen.
- Los cajones y la pertenencia de sus bots los prepara el operador con `cloud-server/operator/drawers-cli.js` (MASTER, fuera del Cloud). Sin un cajón OPEN y al menos un bot elegible, el alta de biblioteca, la sesión Direct, los tickets y el MAIN responden `503 DRAWERS_NOT_READY`; `/readyz` no lo muestra.
- El Cloud arranca el monitor de membresía (cada 10 min, con su propia sesión MASTER, nunca dentro de una petición) y lo escribe en el log como `[catalog] drawer-monitor …` o `drawer-monitor-failed`. La línea de arranque `[catalog] …` dice `drawers=on|off doors=on|off share=on|off` (`share`: la API pública `/share/v1`, que pide puertas y Direct B).

### Preparar producción (M2): bots y cajones

Tras desplegar el SHA de la Ola 2. Todo en la instancia como `ec2-user` con `beatgaler-start drawers …`: usa el pool (`TRANSPORT_BOTS_FILE`), MANAGER y MASTER del Cloud, y le pasa la URL de PostgreSQL por nombre de variable. Ningún token sale en la salida. Sin `--apply` solo simula. Con `--apply`, `--confirm <destino>` hace de confirmación (por SSM no hay terminal). Se puede hacer con el Cloud en marcha. Si coincide con el monitor responde `MASTER_BUSY`: repetir en unos minutos. Ante `FLOOD_WAIT` o `MASTER_DEADLINE_EXCEEDED` se para: repetir más tarde (todo es idempotente).

Por SSM (cada orden, primero sin `--apply`; leer la salida con `aws ssm get-command-invocation --instance-id … --command-id …`):

```bash
aws ssm send-command --region us-east-2 --instance-ids i-0f42024c9a80e7f65 --document-name AWS-RunShellScript \
  --parameters 'commands=["sudo -u ec2-user /usr/local/bin/beatgaler-start drawers status"]'
```

1. `drawers status`: bots (papel, familia, identidad, `allowed`, `eligible`, arriendos), familias y cajones con `missing`.
2. Bots nuevos: el propietario los añade antes al archivo del pool (gestionados por MANAGER). Después, `drawers sync-bots` y `drawers sync-bots --apply --confirm transport_bots`. Da de alta los que faltan con su identidad (`getMe`). No toca los conflictos (`conflicts`) ni da de baja a nadie (`notInPool` solo avisa).
3. Si `sync-bots` lista `notAllowed`: `beatgaler-start native allow-bots --manifest /tmp/allow-bots.json`, y después con `--apply`. El manifiesto es `{ environment_id, add_bot_ids, approval_ref }`. Sin esto ese bot nunca es elegible.
4. `drawers create-drawer --family A`, después `--apply --confirm A`. Anotar el `drawerId` de la salida.
5. `drawers add-bots --family A --role TRANSPORT --bots Bot01,Bot02,Bot03`, después `--apply --confirm A`. Lo mismo con `--role VISITOR` para los de visitante. MASTER nombra admin a cada bot en cada cajón vivo de la familia, uno cada 2 s. Repetirlo solo completa lo que falte. Sin `--bots`, toma los bots de la familia con ese papel (sirve tras crear un cajón nuevo).
6. `drawers open-drawer --drawer dr-A-…`, después `--apply --confirm dr-A-…`.
7. `drawers status`: cada TRANSPORT con `eligible: true` y cada cajón con `missing: []`. Desde ahí el alta, la sesión Direct y los tickets dejan de responder `503 DRAWERS_NOT_READY`.

Retirar un bot: `drawers retire-bot --bot BotNN --reason "…"`, después `--apply --confirm BotNN`. Deja de ser elegible, sale de los cajones en SQL (REMOVED) y queda en `audit_events`; no borra historia. Sus arriendos vivos pasan a otro bot en la siguiente renovación. En Telegram sigue como admin hasta que MASTER lo quite (el monitor lo enseña en `unknownAdmins`).

Cambiar el papel de un bot de la familia: `drawers set-role --bot BotNN --role TRANSPORT|VISITOR --reason "…"`, después `--apply --confirm BotNN`; luego `add-bots` con el papel nuevo. Solo SQL y `audit_events`: sus miembros de cajón pasan a REMOVED (sin cuarentena); se niega si el bot está en cuarentena o tiene arriendos vivos. El admin viejo sigue en Telegram hasta que MASTER lo quite (el monitor lo enseña en `unknownAdmins`).

## Restauración de PostgreSQL

Procedimiento, alcance y pasos pendientes de verificar: [POSTGRES-RESTORE.md](POSTGRES-RESTORE.md).

## Nota de sucesión — X80-C E6 (2026-12-02, unión 2 · U3a)

- Las cuentas, sesiones y vínculos viven solo en PostgreSQL: `BEATGALER_STATE_DIR` ya no contiene estado de cuentas (los JSON antiguos no se leen; prueba `state-dir-account-writes.test.cjs`). Las líneas anteriores sobre sesiones/vínculos en `STATE_DIR` y la revocación con `session-security-state.json` son de la versión previa.
- `BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256` deja de exigirse (`scripts/v1-deploy-preflight.mjs`); la autoridad debe ser `postgres`.
- Host tras el proxy: el Cloud usa solo la cabecera `Host` (nginx envía `Host $host`) y la compara con el host exacto de `BEATGALER_OAUTH_PUBLIC_BASE`; `X-Forwarded-Host` se ignora.

## Correo transaccional (Resend principal, SES alternativo)

- Proveedor principal: Resend, remitente `BeatGaler <no-reply@beatgaler.com>` (`BEATGALER_MAIL_FROM` lo cambia). Plantillas y lógica de cuentas son las de siempre (`account-email-ses.js` las define).
- La API Key vive solo en Secrets Manager (`beatgaler/prod/resend`, us-east-2, texto plano). `beatgaler-start` la lee al arrancar y **falla cerrado** si falta: crear el secreto **antes** de desplegar este cambio.
- Alternativo: `BEATGALER_MAIL_PROVIDER=ses` en `/etc/beatgaler-production.env` (usa `BEATGALER_SES_REGION`/`BEATGALER_SES_FROM_EMAIL`). No hay conmutación automática: reenviar por otro proveedor tras un fallo ambiguo duplicaría códigos.
- Sin duplicados: cada entrega de la bandeja lleva su id como `Idempotency-Key`; un reintento de la misma fila no reenvía. Ni la clave ni el código ni el destinatario aparecen en errores o registros.

## Aviso de caídas (O1-13, creado el 2026-12-05)

Vigila desde fuera de nuestra cuenta que el servicio responde y avisa por correo al propietario cuando cae y cuando vuelve.

| Qué | Recurso |
|---|---|
| Web pública | Comprobación de Route 53 `beatgaler-web`: `https://beatgaler.com/` cada 30 s desde varias regiones; caída tras 3 fallos seguidos. |
| Servidor y base de datos | Comprobación de Route 53 `beatgaler-backend`: `https://api.beatgaler.com/readyz`, mismas condiciones. |
| Alarmas | CloudWatch en `us-east-1` (las métricas de Route 53 solo existen ahí): `beatgaler-web-caido` y `beatgaler-backend-caido`; saltan con 2 minutos seguidos de caída y avisan también al recuperarse. Sin datos cuenta como caída. |
| Aviso | Tema SNS `beatgaler-disponibilidad` (`us-east-1`) con una suscripción de correo. |

- Un fallo suelto no avisa: hacen falta unos 3–4 minutos de caída real.
- No ve el Worker ni lo que se queda atascado por dentro: eso lo vigila el propio Cloud cada 5 minutos (`cloud-server/stuck-watch.js`) y
  avisa por correo a `BEATGALER_MODERATION_ALERT_TO` cuando un problema empieza y cuando se resuelve.
- Ver qué está atascado: `bash scripts/aws/server.sh start moderation stuck`. Reintentar una cosa: `… start moderation retry job <id>
  --moderator <nombre>`; sin `--apply --confirm <id>` solo simula.
- Coste: unos 2 USD al mes.
- Probar sin parar producción: `aws route53 update-health-check --health-check-id <id> --inverted`, esperar el correo de caída, y `--no-inverted` para el de recuperación.
