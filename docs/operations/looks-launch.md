# Ola 8 · lanzamiento de la foto de perfil («nada público sin perfil»)

Solo con el sí del dueño, en el despliegue que enciende `BEATGALER_LOOKS_ENABLED=true`. Antes: snapshot de RDS.

## Orden

1. Migraciones (incluye `0110_looks.sql` y `0111_looks_invites.sql`).
2. Cargar el catálogo de piezas y la rotación de invitaciones:
   `node cloud-server/operator/looks-cli.js --database-url <url> sync` (revisar) y luego con `--apply` (escribir `sync`).
3. Contar lo que pasará a privado (no escribe nada):
   `node cloud-server/operator/looks-cli.js --database-url <url> launch`
4. Con el sí del dueño sobre esos números:
   `node cloud-server/operator/looks-cli.js --database-url <url> launch --apply` (enseña el conteo y pide escribir `launch`).
5. Encender `BEATGALER_LOOKS_ENABLED=true` y reiniciar el Cloud.

La URL se pasa siempre con `--database-url`; el entorno se ignora. Salida JSON. Códigos: 0 ok, 2 uso, 3 rechazo, 4 error.

## Qué hace `launch --apply` (una transacción)

Solo para las cuentas **sin** perfil creado (sin fila en `look_profiles`; al lanzar, todas):

- Carpetas `PUBLIC` → `PRIVATE` (sus beats pasan a `PRIVATE` en la misma sentencia por la FK en cascada de 0071).
- Beats sueltos `PUBLIC` → `PRIVATE` (`published_at` vuelve a `NULL`, versión + 1).
- Por biblioteca tocada: `revision + 1` y eventos `SHARING_CHANGED {all}` / `FOLDERS_CHANGED {folderIds}` para que la Web recargue.

No borra perfiles públicos (`catalog_public_profiles`): borrarlos soltaría el @ (otro podría tomarlo y `beatgaler.com/i/<@>` dejaría de
servir), dejaría huérfana la puerta PROFILE y perdería una retirada de moderación atada al `profile_id`. Con la bandera encendida, la
página pública de quien aún no hizo «Create profile» responde 404 y, sin beats públicos, su @ no sale en People ni en el descubrimiento.
Publicar de nuevo (beat, lote o carpeta) exige el perfil creado: `409 LOOK_PROFILE_REQUIRED`.

Devuelve `{before, folders, beats, libraries, after}`. Repetirlo no cambia nada más (idempotente). No hay vuelta atrás automática: lo
privado se vuelve a publicar a mano desde la app (o se restaura el snapshot).
