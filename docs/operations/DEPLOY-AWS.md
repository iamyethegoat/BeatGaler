# Despliegue AWS reproducible (V1)

**Regla:** Web y Cloud salen del **mismo commit de `main`** (el script se niega desde otra rama). Nunca se edita código en el host. Todo cambio pasa por git → `scripts/aws/deploy.sh`.

## Topología de producción

- Una instancia EC2 (us-east-2) con nginx, `beatgaler-cloud.service` y `beatgaler-catalog-worker.service`. Los identificadores de AWS están en `scripts/aws/`.
- RDS PostgreSQL 18; credenciales en Secrets Manager (`beatgaler/prod/postgres`).
- Cloud: `/home/ec2-user/BeatGaler-releases/<sha12>/` (inmutable, `RELEASE_SHA`), activa = symlink `current`.
- Web: `/var/www/beatgaler-web/releases/<sha12>/` (con `.well-known/source-sha.txt`), activa = symlink `current`.
- Estado local del servidor: `/var/lib/beatgaler/state` (`BEATGALER_STATE_DIR`) y `/var/lib/beatgaler/runtime` (pool de bots, MASTER). Ninguno vive dentro de una release. Cuentas, sesiones y catálogo están solo en PostgreSQL.
- nginx: `deploy/web/beatgaler.com.conf` (Web) y `deploy/web/api.beatgaler.com.conf` (API).
- Arranque: `/usr/local/bin/beatgaler-start cloud|worker`, instalado desde `deploy/aws/beatgaler-start.sh` del SHA activo. Sin secretos en el script: los lee de `/etc/beatgaler-direct.env`, `/etc/beatgaler-production.env`, `/etc/beatgaler-oauth.env`, Secrets Manager y `LoadCredential`.
- Con `BEATGALER_DEPLOYMENT_ENV=production`, cada compra de plan confirmada envía un evento a PostHog (`billing-purchase-analytics.js`). Si no llega, el cobro y el acceso no cambian.

## Un solo Cloud por autoridad PostgreSQL

- **Invariante:** un único proceso Cloud por autoridad PostgreSQL. Lo impone `cloud-server/single-cloud-guard.js`: advisory lock `0x424753434c4f5544` en un cliente dedicado, tomado antes de escuchar. Un segundo Cloud reintenta 30 s y sale con `STOP-ENV CLOUD_AUTHORITY_ALREADY_HELD`; si el Cloud pierde el lock (cae la conexión) drena y sale con código 1. El worker (`beatgaler-catalog-worker`) no lo toma.
- El worker no toma el cerrojo. Al perderlo, el Cloud depende de que systemd lo reinicie (`Restart=` en la unidad, que no está versionada).

## Presupuesto de conexiones PostgreSQL

- `BEATGALER_POSTGRES_EXTERNAL_WAIT_POOL_MAX` limita las sesiones que esperan a Polar o Telegram (entero 1–100, por defecto 3). La adquisición usa `BEATGALER_POSTGRES_CONNECT_TIMEOUT_MS`.
- Cloud con autoridad PostgreSQL: `BEATGALER_POSTGRES_POOL_MAX` + espera externa + 1 del cerrojo (14 por defecto). Worker de catálogo: solo el pool principal (10 por defecto). Ambos suman 24 por defecto.
- Por CLI adicional: conciliación 10 + espera. Sumar también las conexiones administrativas que coincidan.
- El límite efectivo de RDS y la reserva administrativa siguen **NO VERIFICADOS**.

## Desplegar

Solo desde `main`, con autorización del propietario.

```bash
aws login                      # sesión AWS válida
git push origin main           # el SHA debe estar publicado
bash scripts/aws/server.sh backup   # snapshot manual de RDS antes de cada despliegue
bash scripts/aws/deploy.sh
```

`deploy.sh`: comprueba rama, árbol limpio y push → `npm run build:web` (se detiene si el build no lleva el cliente de Google del Publisher) + `source-sha.txt` → `git archive` del Cloud → S3 → URLs prefirmadas (1 h) → SSM ejecuta `deploy/aws/activate-release.sh` de ese SHA.

`activate-release.sh`: verifica el SHA-256 de los artefactos; crea las releases (reutiliza `node_modules` si el lock es idéntico); respalda scripts y unidades en `/home/ec2-user/beatgaler-backups/activate-*`; cambia los symlinks atómicamente; arranca y exige `/readyz` con `sourceSha` = SHA y `source-sha.txt` = SHA. **Si algo falla NO hay rollback automático:** detiene Cloud y worker y dice la orden para volver. Nunca borra releases antiguas.

## Volver a la release anterior

```bash
bash scripts/aws/server.sh rollback                    # lista las releases del servidor
bash scripts/aws/server.sh rollback <sha12-anterior>   # vuelve Cloud, worker y Web a esa release
```

Vale con todo en marcha o parado por un despliegue fallido. No toca la base: ni la restaura ni borra filas de `schema_migrations`. `deploy/aws/rollback-release.sh` comprueba primero que puede volver y, si no, se niega sin cambiar nada; luego para los servicios, instala el arranque de esa release, cambia los dos enlaces y exige `/readyz` con su SHA, el worker activo y la Web con su SHA. **No cambies los enlaces a mano:** la release anterior no arrancaría si hay migraciones nuevas.

**Migraciones y vuelta atrás.** El Cloud aplica las migraciones nuevas al arrancar, cada una en su transacción. Un binario anterior se niega a arrancar (Cloud y worker) si la base tiene migraciones que no conoce (`CATALOG_SCHEMA_AHEAD`, `cloud-server/postgres-migrations.js`). Por eso la vuelta atrás copia a la release anterior los `.sql` que le faltan y ya están aplicados, y solo si figuran en `cloud-server/migrations/rollback-safe.txt`: las que el código anterior aguanta sin conocerlas. Cada migración nueva se apunta ahí o no, al escribirla. Con una que no figure, la orden se niega: corregir la causa y volver a arrancar el Cloud nuevo, o restaurar el respaldo previo en una base nueva y volver al binario anterior ([POSTGRES-RESTORE.md](POSTGRES-RESTORE.md)). Si una migración falla, las anteriores quedan aplicadas y la que falló no se copia. Con migraciones que toquen tablas de cuentas, parar antes Cloud y worker: una sesión ajena abierta hace fallar la migración por `lock_timeout`. Tocar `schema_migrations` a mano es una operación sobre producción que necesita autorización.

## Proxy y límites por IP (A1)

`beatgaler-start` fija `BEATGALER_TRUST_PROXY_HOPS=1` si los archivos de entorno no dan otro valor: la API llega a través de nginx, un salto. El valor por defecto del código sigue siendo 0.
- Al arrancar, el registro del Cloud debe decir `[proxy] trust-proxy-hops=1`.
- El puerto 4000 del Cloud no debe ser accesible desde fuera de la instancia (grupo de seguridad y escucha). Si lo fuera, cualquiera podría falsificar `X-Forwarded-For` y saltarse los límites por IP: **STOP en el despliegue**.
- El proxy es un solo salto: nginx escribe la IP real del cliente en `X-Forwarded-For` (`deploy/web/api.beatgaler.com.conf`). Si se pone otro proxy o CDN delante: **STOP**.

## Cierre de todas las sesiones

Comando de operador para echar a todo el mundo (`cloud-server/scripts/close-all-sessions.cjs`). Solo con autorización del propietario; no se deshace.

1. Parar el Cloud: `systemctl stop beatgaler-cloud` (el comando se niega si está activo).
2. `sudo -u ec2-user /usr/local/bin/beatgaler-start close-sessions` solo cuenta (`SESSIONS_FOUND`); con `--execute` cierra en una transacción y revoca las capacidades vivas.
3. Arrancar: `systemctl start beatgaler-cloud` y comprobar `/readyz`.

Los usuarios vuelven a entrar; no pierden datos.

## Banderas

El arranque (`deploy/aws/beatgaler-start.sh`) fija las del catálogo nativo: `NATIVE`, `GATEWAY`, `DIRECT`, `PREFIX_PACKS` y `OWNER_G2_RISK_ACCEPTED` (bots reutilizados sin rotar: excepción aceptada por el propietario, **no** es G2 PASS), además de `DIRECT_PREWARM_BOTS=1`. `BEATGALER_CATALOG_JOURNAL_DIR` **no se configura**: la eliminación física está deshabilitada a propósito.

Las funciones opcionales se encienden en `/etc/beatgaler-production.env`, igual para Cloud y worker; apagadas, sus rutas responden 404. Su valor vigente se lee del servidor, no de este documento.

| Bandera | Enciende | Notas |
|---|---|---|
| `BEATGALER_DOORS_ENABLED` | Puertas, enlaces, perfiles públicos | Requisito de social y tienda |
| `BEATGALER_SOCIAL_ENABLED` | Amigos, Inbox, copias guardadas | |
| `BEATGALER_HISTORY_ENABLED` | Historial de versiones | |
| `BEATGALER_COWORK_ENABLED` | Colaborar | Exige historial y social |
| `BEATGALER_LOOKS_ENABLED` | Foto de perfil | [looks-launch.md](looks-launch.md) |
| `BEATGALER_STORE_ENABLED` | Tienda | [APERTURA.md](../plans/tienda/APERTURA.md) |

Desde el PC (Git Bash), sin entrar a la instancia: `bash scripts/aws/server.sh backup` (snapshot manual de RDS, antes de cada deploy), `bash scripts/aws/server.sh env` (ver banderas), `set CLAVE=valor …` (cambiarlas;
guarda una copia del archivo antes), `restart` y `start <orden>` (`beatgaler-start` como ec2-user, p. ej. `start native readiness`).

### Antes de encender historial o Cowork

1. Migrar (0090–0093) y **reiniciar Cloud y worker**: los dos guardan en memoria `access_door_kinds` la primera vez que lo leen y no ven el tipo `COWORK` hasta reiniciar.
2. Ejecutar `beatgaler-start native readiness` (solo lectura) y revisar la sección `ola6` hasta que diga `CLEAR`:
   - `legacy_cowork_doors`: puertas `COWORK` sin permiso en `catalog_cowork`. Revisarlas con el propietario antes de encender.
   - `history_not_intact`: archivos vigentes que no pasan la comprobación de historial. Con el historial encendido, editar ese beat falla con `BGN04` hasta reparar el archivo.
   - `delegated_in_flight`: operaciones de un colaborador sin terminar. Esperar a que terminen o cancelarlas; con Cowork apagado, cancelar las cierra (`FAILED`, `COWORK_CLOSED`).
3. Hacer un snapshot de RDS justo antes de cambiar las banderas (vuelta atrás: [POSTGRES-RESTORE.md](POSTGRES-RESTORE.md); un restore cierra todos los permisos de Cowork y sus operaciones en vuelo).
4. Encender las banderas **iguales en Cloud y worker** (`/etc/beatgaler-production.env` lo leen los dos) y reiniciar ambos. Con Cowork apagado solo en el worker, su commit cierra (`FAILED`) las operaciones de los colaboradores en vez de instalarlas.

## Cajones compartidos

- Ninguna cuenta crea grupo propio: las bibliotecas guardan sus archivos cifrados en cajones compartidos.
- Los cajones y la pertenencia de sus bots los prepara el operador con `cloud-server/operator/drawers-cli.js` (MASTER, fuera del Cloud). Sin un cajón OPEN y al menos un bot elegible, el alta de biblioteca, la sesión Direct, los tickets y el MAIN responden `503 DRAWERS_NOT_READY`; `/readyz` no lo muestra.
- El Cloud arranca el monitor de membresía (cada 10 min, con su propia sesión MASTER, nunca dentro de una petición) y lo escribe en el log como `[catalog] drawer-monitor …` o `drawer-monitor-failed`. La línea de arranque `[catalog] …` dice `drawers=on|off doors=on|off share=on|off` (`share`: la API pública `/share/v1`, que pide puertas y Direct B).

### Bots y cajones

Todo en la instancia como `ec2-user` con `beatgaler-start drawers …`: usa el pool (`TRANSPORT_BOTS_FILE`), MANAGER y MASTER del Cloud, y le pasa la URL de PostgreSQL por nombre de variable. Ningún token sale en la salida. Sin `--apply` solo simula. Con `--apply`, `--confirm <destino>` hace de confirmación (por SSM no hay terminal). Se puede hacer con el Cloud en marcha. Si coincide con el monitor responde `MASTER_BUSY`: repetir en unos minutos. Ante `FLOOD_WAIT` o `MASTER_DEADLINE_EXCEEDED` se para: repetir más tarde (todo es idempotente).

Por SSM (cada orden, primero sin `--apply`; leer la salida con `aws ssm get-command-invocation --instance-id … --command-id …`):

```bash
aws ssm send-command --region us-east-2 --instance-ids <instancia> --document-name AWS-RunShellScript \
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

## Correo transaccional (Resend principal, SES alternativo)

- Proveedor principal: Resend, remitente `BeatGaler <no-reply@beatgaler.com>` (`BEATGALER_MAIL_FROM` lo cambia). Plantillas y lógica de cuentas son las de siempre (`account-email-ses.js` las define).
- La API Key vive solo en Secrets Manager (`beatgaler/prod/resend`, us-east-2, texto plano). `beatgaler-start` la lee al arrancar y **falla cerrado** si falta: crear el secreto **antes** de desplegar este cambio.
- Alternativo: `BEATGALER_MAIL_PROVIDER=ses` en `/etc/beatgaler-production.env` (usa `BEATGALER_SES_REGION`/`BEATGALER_SES_FROM_EMAIL`). No hay conmutación automática: reenviar por otro proveedor tras un fallo ambiguo duplicaría códigos.
- Sin duplicados: cada entrega de la bandeja lleva su id como `Idempotency-Key`; un reintento de la misma fila no reenvía. Ni la clave ni el código ni el destinatario aparecen en errores o registros.

## Aviso de caídas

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
- Probar sin parar producción: `aws route53 update-health-check --health-check-id <id> --inverted`, esperar el correo de caída, y `--no-inverted` para el de recuperación.
