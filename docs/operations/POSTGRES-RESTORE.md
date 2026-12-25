# Restauración de PostgreSQL

Lo que el repositorio implementa. **NO VERIFICADO** marca lo que nunca se ha ejecutado y necesita comprobarse en AWS antes de fiarse. Toda operación sobre producción exige autorización del propietario.

## 1. Alcance

| Se restaura | No se restaura |
|---|---|
| Catálogo, cuentas, sesiones, versiones, referencias, pedidos y operaciones que viven en PostgreSQL | **Los bytes** de audio, portadas, WAV, PROJECT y MAIN: viven solo en Telegram, sin segunda copia |
| | El estado local del servidor (`/var/lib/beatgaler/state` y `runtime`: pool de bots, MASTER) |

No hay vuelta a INDEX ni a JSON: la recuperación es restaurar PostgreSQL.

## 2. Respaldos

- **Lógico en S3 (la vía con código):** `beatgaler-pg-backup.timer` diario → `scripts/backup/pg-runtime-env.py` → `pg-backup-s3-kms.sh` (`pg_dump -Fc` con snapshot, manifiesto con recuentos, SSE-KMS). Ver `deploy/backup/README.md` y `deploy/backup/systemd/README.md`.
- **Snapshot manual de RDS:** `bash scripts/aws/server.sh backup`, antes de cada despliegue.
- Restaurar desde snapshot o a un punto en el tiempo de RDS: **NO VERIFICADO**.

## 3. Antes de empezar

1. Parar `beatgaler-cloud`, `beatgaler-catalog-worker` y el timer de respaldo.
2. Credenciales de **lectura** del bucket (distintas de las de escritura).
3. Un host con `psql`, `pg_restore`, `aws`, Python 3 y el repositorio en el SHA desplegado.
4. Destino: una base **nueva**. Nunca el PostgreSQL local de desarrollo.

## 4. Restaurar un volcado

1. Elegir `BACKUP_ID` (`bk-…`) y comprobar que existen `.dump`, `.manifest.json` y `.manifest.json.sha256`.
2. `BACKUP_SOURCE=s3://BUCKET/ python3 scripts/backup/pg-runtime-env.py --restore <BACKUP_ID> beatgaler_restore_<sufijo>`. Ojo: toma el host y la credencial del Cloud, es decir, crea la base **dentro de la instancia de producción**. Para una instancia nueva, exportar `PGHOST/PGUSER/PGPASSWORD` propios y llamar a `pg-restore-s3-kms.sh` (**NO VERIFICADO**).
3. Éxito = `RESTORE_VERIFIED` y `RESTORE_NATIVE_CATALOG_VERIFIED`; cualquier otra salida deja la base aislada para revisarla. El volcado va con `--no-owner --no-acl`: no restaura roles ni permisos.
4. Comprobar que `max(version)` de `schema_migrations` corresponde al SHA desplegado (un binario más viejo que la base no arranca), que existe `catalog_native_activation` (si no, STOP) y que el rol de ejecución del catálogo tiene permisos sobre la base restaurada (cómo volver a otorgarlos no está en el repositorio).
5. Dejarla retenida: `DATABASE_URL_ADOPT=<url> node scripts/backup/adopt-restored.cjs <BACKUP_ID> <sha256 del manifiesto>`. Sube la época de las bibliotecas, activa `restore_hold` y revoca capacidades. El nombre de la base debe contener `restore`.

## 5. Cambiar la aplicación a la base restaurada

El arranque toma host y credencial de Secrets Manager (`beatgaler/prod/postgres`) con la base fija `/postgres` (`deploy/aws/beatgaler-start.sh`). Cambiar de destino es cambiar el `host` del secreto (instancia nueva) o el nombre de la base en ese script (por git y `scripts/aws/deploy.sh`), y la credencial del catálogo (`catalog-runtime-db.env`) si cambia. Reiniciar Cloud y worker y exigir `/readyz`. **NO VERIFICADO.**

## 6. Antes de abrir el tráfico

- **Bytes:** `scripts/backup/verify-bytes.cjs --restore-id <id>` compara cada parte con Telegram y anota lo que falta o no coincide. Nunca se ha ejecutado contra Telegram real.
- **`restore_hold`:** con él quedan retenidos los borrados y sus trabajos. Liberarlo en producción no tiene comando y sin journal de borrado no está resuelto: **decisión pendiente del propietario**.
- No reenviar archivos a ciegas ni borrar mensajes en Telegram.

## 7. Vuelta atrás

La base original no se toca: devolver el `host` o el nombre de base anterior y reiniciar. Lo escrito en la base restaurada después del cambio no vuelve solo.

## 8. Simulacro de laboratorio

`scripts/backup/pg-drill.sh` ensaya respaldo cifrado, restauración y fallos esperados con un PostgreSQL desechable ([copias](../../deploy/backup/README.md)). No prueba S3, KMS, roles, Telegram ni tiempos de producción.
