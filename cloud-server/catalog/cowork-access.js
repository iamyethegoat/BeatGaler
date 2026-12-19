'use strict';

const { heldSql } = require('./public-visibility');
const { decideAccess } = require('./doors');
const { notFound, CatalogQueryError } = require('./cursor');

const enabled = config => config?.historyEnabled === true && config.coworkEnabled === true;
const validGrant = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const availableBeat = `b.state='ACTIVE' AND NOT ${heldSql('BEAT','b.user_id','b.beat_id')}
  AND NOT EXISTS (SELECT FROM catalog_beat_copies cp WHERE (cp.user_id,cp.generation_id,cp.beat_id)=(b.user_id,b.generation_id,b.beat_id))`;
const availableFolder = `NOT ${heldSql('FOLDER','f.user_id','f.folder_id')}`;

// Lo que autoriza un permiso, sea cual sea el beat: su puerta COWORK propia (restringida, sin token ni plazos, con el colaborador como único
// miembro activo y solo el beat del permiso o ninguno), la amistad y ningún bloqueo. `owner` y `guest` son expresiones SQL.
const grantJoinsSql = `JOIN catalog_libraries l ON l.user_id=c.user_id AND l.active_generation_id=c.generation_id
  JOIN access_doors d ON d.owner_user_id=c.user_id AND d.door_id=c.door_id
  JOIN access_door_members m ON m.owner_user_id=c.user_id AND m.door_id=c.door_id AND m.member_user_id=c.guest_id`;
const grantFactsSql = (owner, guest) => `l.authority='POSTGRES'
    AND d.kind='COWORK' AND d.mode='RESTRICTED' AND d.state='ACTIVE'
    AND d.token_hash IS NULL AND d.starts_at IS NULL AND d.expires_at IS NULL AND m.state='ACTIVE'
    AND NOT EXISTS (SELECT FROM access_door_members x WHERE x.owner_user_id=c.user_id AND x.door_id=c.door_id
      AND x.state='ACTIVE' AND x.member_user_id IS DISTINCT FROM c.guest_id)
    AND EXISTS (SELECT FROM social_friendships WHERE user_a=least(${owner},${guest}) AND user_b=greatest(${owner},${guest}))
    AND NOT EXISTS (SELECT FROM social_blocks WHERE (blocker_id,blocked_id) IN ((${owner},${guest}),(${guest},${owner})))
    AND NOT EXISTS (SELECT FROM access_door_beats x WHERE x.owner_user_id=c.user_id AND x.door_id=c.door_id
      AND x.beat_id IS DISTINCT FROM c.beat_id)`;

// Only this grant can contribute a door. Folder membership is evaluated in the owner's snapshot.
// $1 owner, $2 guest, $3 grant. Also used for paginated beat lists.
const scopeSql = `FROM catalog_cowork c
  ${grantJoinsSql}
  JOIN catalog_beats b ON b.user_id=c.user_id AND b.generation_id=c.generation_id
  WHERE c.user_id=$1 AND c.guest_id=$2 AND c.grant_id=$3 AND c.state='ACTIVE'
    AND ${grantFactsSql('$1', '$2')}
    AND ${availableBeat}
    AND ((c.beat_id=b.beat_id AND EXISTS (SELECT FROM access_door_beats x
      WHERE x.owner_user_id=c.user_id AND x.door_id=c.door_id AND x.beat_id=b.beat_id))
      OR EXISTS (SELECT FROM catalog_beat_sharing s JOIN catalog_folders f ON f.user_id=s.owner_user_id AND f.folder_id=s.folder_id
        WHERE s.owner_user_id=c.user_id AND s.folder_id=c.folder_id AND s.beat_id=b.beat_id AND ${availableFolder}))`;

// Ola 6 · los permisos ACTIVE que recibió un colaborador, con los hechos que los autorizan (los mismos que scopeSql) más lo que comprueba
// libraryTx.read del dueño (biblioteca POSTGRES en su generación activa, sin cuarentena). `guest` es la expresión del colaborador, `owners`
// la de los dueños con plan vigente (text[]) y `grant`, si se da, la de un solo permiso (uuid: la carpeta compartida abierta). Los hechos
// se evalúan una vez por permiso (OFFSET 0 = barrera del planificador). Columnas: owner_id, generation_id, grant_id, grant_beat_id,
// grant_folder_id, grant_version, era, epoch.
const guestGrantsSql = (guest, owners, grant = null) => `SELECT c.user_id AS owner_id, c.generation_id, c.grant_id, c.beat_id AS grant_beat_id,
      c.folder_id AS grant_folder_id, c.version::text AS grant_version, l.authority_era::text AS era, l.authority_epoch::text AS epoch
    FROM catalog_cowork c
    ${grantJoinsSql}
    WHERE c.guest_id=${guest} AND c.state='ACTIVE' AND c.user_id=ANY(${owners}::text[])${grant ? ` AND c.grant_id=${grant}::uuid` : ''}
      AND NOT EXISTS (SELECT FROM control_plane_flush_quarantine q WHERE q.user_id=c.user_id AND q.resolved_at IS NULL)
      AND ${grantFactsSql('c.user_id', 'c.guest_id')}
      AND (c.beat_id IS NULL OR EXISTS (SELECT FROM access_door_beats x
        WHERE x.owner_user_id=c.user_id AND x.door_id=c.door_id AND x.beat_id=c.beat_id))
    OFFSET 0`;

// Ola 6 · galería mixta: todos los beats que un colaborador recibió por permisos ACTIVE (guestGrantsSql), con el mismo alcance que
// scopeSql (una carpeta incluye lo que se le añada después). Una fila por (dueño, beat): si un beat llega por su permiso y por el de su
// carpeta (solo permisos de beat antiguos), gana el del beat. Las filas aún no comprueban el beat: unirlas con `sharedBeatJoinSql`.
const guestScopeSql = (guest, owners, grant = null) => `SELECT DISTINCT ON (g.owner_id, x.beat_id) g.owner_id, g.generation_id, x.beat_id,
    g.grant_id, g.grant_version, g.era, g.epoch
  FROM (${guestGrantsSql(guest, owners, grant)}) g
  CROSS JOIN LATERAL (
    SELECT g.grant_beat_id AS beat_id WHERE g.grant_beat_id IS NOT NULL
    UNION ALL
    SELECT s.beat_id FROM catalog_beat_sharing s JOIN catalog_folders f ON f.user_id=s.owner_user_id AND f.folder_id=s.folder_id
      WHERE g.grant_folder_id IS NOT NULL AND s.owner_user_id=g.owner_id AND s.folder_id=g.grant_folder_id AND ${availableFolder}) x
  ORDER BY g.owner_id, x.beat_id, g.grant_beat_id IS NULL, g.grant_id`;
const sharedBeatJoinSql = `JOIN catalog_beats b ON b.user_id=sh.owner_id AND b.generation_id=sh.generation_id AND b.beat_id=sh.beat_id
  AND ${availableBeat}`;

async function ownerOf(pool, config, actorId, grantId, side) {
  if (!enabled(config) || !validGrant(grantId)) throw notFound('cowork');
  const row = (await pool.query(`SELECT user_id FROM catalog_cowork WHERE grant_id=$1 AND
    ${side === 'mine' ? 'user_id' : 'guest_id'}=$2`, [grantId, actorId])).rows[0];
  if (!row) throw notFound('cowork');
  return row.user_id;
}

async function requirePlan(resolveAccess, ownerId) {
  const limits = await resolveAccess(ownerId);
  if (!limits) throw planRequired();
  return { ownerId, limits };
}
const planRequired = () => new CatalogQueryError('PLAN_REQUIRED', 403, 'owner plan unavailable', {});

// Resolve owner and plan before opening mutate. All writes (including final installation) recheck under both locks.
async function requireCoworkEditInTx({ client, uid, ctx }, { doorStore, lockUsers, plan, actorId, grantId, grantVersion, beatId }) {
  if (plan?.ownerId !== uid || !plan.limits) throw planRequired();
  if (!validGrant(grantId) || !actorId || actorId === uid) throw notFound('cowork');
  await lockUsers(client, uid, actorId);
  const facts = await doorStore.loadFacts(client, { ownerId: uid, viewerId: actorId, grantId, beatId });
  const door = facts.doors[0];
  if (!facts.beat || facts.doors.length !== 1 || door.kind !== 'COWORK' || door.grantId !== grantId || door.generationId !== ctx.generation_id ||
      !decideAccess({ ...facts, viewerId: actorId, now: Date.now() }).allowed) throw notFound('cowork');
  if (grantVersion !== door.grantVersion) throw new CatalogQueryError('VERSION_CONFLICT', 409, 'grant changed', {});
  return door;
}

module.exports = { enabled, validGrant, availableBeat, availableFolder, scopeSql, guestGrantsSql, guestScopeSql, sharedBeatJoinSql, ownerOf, requirePlan, requireCoworkEditInTx };
