# Ola 8 · lanzamiento de la foto de perfil («nada público sin perfil»)

Solo con el sí del dueño, en el despliegue que enciende `BEATGALER_LOOKS_ENABLED=true`. Antes: snapshot de RDS.

## Orden

En la instancia, como `ec2-user`, con `beatgaler-start looks …` (usa la `DATABASE_URL` del Cloud por nombre de variable y TLS hacia RDS).
Por SSM no hay terminal: la confirmación va con `--confirm <palabra>`.

1. Snapshot de RDS.
2. Desplegar el SHA (las migraciones `0110`–`0112` las aplica el Cloud al arrancar), con `BEATGALER_LOOKS_ENABLED` todavía apagada.
3. Cargar el catálogo de piezas y la rotación de invitaciones: `beatgaler-start looks sync` (revisar) y luego
   `beatgaler-start looks sync --apply --confirm sync`.
4. Contar lo que pasará a privado (no escribe nada): `beatgaler-start looks launch`.
5. Con el sí del dueño sobre esos números: `beatgaler-start looks launch --apply --confirm launch`.
6. Encender `BEATGALER_LOOKS_ENABLED=true` en `/etc/beatgaler-production.env` y reiniciar Cloud y worker.

Fuera de producción: `node cloud-server/operator/looks-cli.js --database-url <url> …` (en una terminal pide escribir la palabra).
Salida JSON. Códigos: 0 ok, 2 uso, 3 rechazo, 4 error.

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

## Desbloqueos y temporadas (0113, pendientes del 19-dic)

- Desde `0113` nadie depende de `looks backfill`: `/looks/v1/me` da al leerse las metas que la cuenta ya cumple (la misma medida que
  el avance, `look_metric`) y la pieza de temporada del mes, y avisa una vez por pieza en el Inbox (`LOOK_UNLOCK`). La subida llama a la
  misma regla (`look_reach_due`). `backfill` queda solo para adelantar lo de quien no vuelve a entrar.
- Al desplegar `0113`: `beatgaler-start looks sync` (revisar) y `beatgaler-start looks sync --apply --confirm sync`, para cargar el
  gorrito de Navidad (`hat-christmas`) y su mes (`seasons` en `looks/catalog.json`).
- Una temporada nueva: el SVG en el marco 1024 en `public/looks/`, la pieza en `items`, su mes en `seasons` y `sync`.
