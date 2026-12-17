# 0008 · Amigos, Inbox y copias guardadas

**Contexto.** La Ola 5 añade lo social de V2 sobre las puertas de [ADR-0005](0005-cajones-cifrado-puertas.md): amigos, avisos y guardar un beat ajeno. Diseño: `BeatGaler-arq/plan-v2-20261214/DISENO-OLA5-borrador.md` (§7 manda sobre §6).

**Decisión.**
- **Amigos mutuos, sin seguidores** (`cloud-server/social/graph.js`, tablas `social_*` de 0080). Una amistad es un par ordenado; una solicitud PENDING por par y una cruzada se acepta sola. Rechazar es silencioso (el remitente sigue viendo «pendiente» 90 días). Bloquear borra la amistad, cancela solicitudes y limpia el Inbox de ambos; el bloqueado ve 404, como si el otro no existiera. Límites iguales en todos los planes: 20 solicitudes al día, 1000 amigos, 10 destinatarios por envío y 50 envíos al día (`social/limits.js`, contadores durables).
- **Inbox = avisos tipados** (`social/inbox.js`, 0081). Los tipos viven en una tabla y en `notification-kinds.js`, y una prueba compara ambas: `FRIEND_REQUEST`, `FRIEND_ACCEPTED`, `BEAT_RECEIVED`, `COPY_SAVED` y `PACK_ACTIVITY` (los dos últimos agrupados). Un aviso se escribe en la transacción de su causa. Tope de 500 por usuario y retención por tipo.
- **Tiempo real por sondeo condicional.** `GET /social/v1/inbox/summary` con ETag/304. Sin SSE ni WebSocket: nada cambia en nginx.
- **Copia guardada** (`catalog/saved-copies.js`, 0083). `POST /catalog/v1/copies` crea en la biblioteca de quien guarda un beat nuevo que apunta a los mismos mensajes del autor: ningún byte se mueve. La clave del autor se envuelve de nuevo para el receptor (`catalog_key_holds`), así la copia suena aunque el autor destruya su clave o purgue su beat (sus mensajes quedan KEPT mientras alguien los use). Un solo interruptor: se puede guardar por cualquier puerta usable que permita descargar, con sesión; no hace falta ser amigos. Límite de copias = límite de beats del plan, sin ocupar cuota de beats. La copia es de solo lectura (sin REPLACE, puertas ni compartir) y revocar no es retroactivo.
- **El catálogo no importa `social/`.** `catalog-assembly.js` inyecta el Inbox en las copias guardadas; `social/` sí depende de `catalog/`.
- **Una bandera, `BEATGALER_SOCIAL_ENABLED`** (apagada por defecto; exige `BEATGALER_DOORS_ENABLED`). Apagada, `/social/v1` y `POST /catalog/v1/copies` responden 404 y no arranca el barrido. `/catalog/v1/context` anuncia `capabilities.social`.
- **Barrido horario del Inbox en el proceso Cloud** (`social/inbox-sweep.js` sobre `periodic-pass.js`, el mismo temporizador del monitor de cajones). La guarda de proceso único ([ADR-0004](0004-un-solo-proceso-cloud-por-autoridad.md)) asegura que corre uno solo; un fallo se registra y no detiene el siguiente; al apagar se espera a la pasada en curso antes de cerrar PostgreSQL.

**«Send to friend» sigue en V2 (propietario, 2026-12-17) y aún no está construido.** Su base ya existe: el aviso `BEAT_RECEIVED`, `access_door_kinds.requires_friend` en la puerta `INBOX` (0082: «solo entre amigos» vive en la regla de puertas, así que dejar de ser amigos o bloquear la cierra sin escribir en ella) y los límites de envío. Falta el envío en sí (puertas INBOX y su pantalla).

**Consecuencias.**
- Migraciones aditivas 0080–0083, inertes con la bandera apagada. 0083 exige `catalog_key_holds` vacía.
- Antes de activar cualquier borrado físico, la purga debe seguir respetando las referencias de otros usuarios (`purge.crossUserLiveRefs`).
- `social_*` queda fuera del backup del catálogo; las copias y sus retenciones de clave entran.
- Sin correo de avisos y sin texto libre en V2.

**Estado.** Integrada en el servidor y apagada por defecto. Evidencia con dobles y PostgreSQL efímero; sin proveedor real.
