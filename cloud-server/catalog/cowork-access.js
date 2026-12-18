'use strict';

const { heldSql } = require('./public-visibility');
const { decideAccess } = require('./doors');
const { notFound, CatalogQueryError } = require('./cursor');

const enabled = config => config?.historyEnabled === true && config.coworkEnabled === true;
const validGrant = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const availableBeat = `b.state='ACTIVE' AND NOT ${heldSql('BEAT','b.user_id','b.beat_id')}
  AND NOT EXISTS (SELECT FROM catalog_beat_copies cp WHERE (cp.user_id,cp.generation_id,cp.beat_id)=(b.user_id,b.generation_id,b.beat_id))`;
const availableFolder = `NOT ${heldSql('FOLDER','f.user_id','f.folder_id')}`;

// Only this grant can contribute a door. Folder membership is evaluated in the owner's snapshot.
// $1 owner, $2 guest, $3 grant. Also used for paginated beat lists.
const scopeSql = `FROM catalog_cowork c
  JOIN catalog_libraries l ON l.user_id=c.user_id AND l.active_generation_id=c.generation_id
  JOIN access_doors d ON d.owner_user_id=c.user_id AND d.door_id=c.door_id
  JOIN access_door_members m ON m.owner_user_id=c.user_id AND m.door_id=c.door_id AND m.member_user_id=c.guest_id
  JOIN catalog_beats b ON b.user_id=c.user_id AND b.generation_id=c.generation_id
  WHERE c.user_id=$1 AND c.guest_id=$2 AND c.grant_id=$3 AND c.state='ACTIVE'
    AND l.authority='POSTGRES'
    AND d.kind='COWORK' AND d.mode='RESTRICTED' AND d.rights='LISTEN_DOWNLOAD' AND d.state='ACTIVE'
    AND d.token_hash IS NULL AND d.starts_at IS NULL AND d.expires_at IS NULL AND m.state='ACTIVE'
    AND NOT EXISTS (SELECT FROM access_door_members x WHERE x.owner_user_id=c.user_id AND x.door_id=c.door_id
      AND x.state='ACTIVE' AND x.member_user_id IS DISTINCT FROM c.guest_id)
    AND EXISTS (SELECT FROM social_friendships WHERE user_a=least($1,$2) AND user_b=greatest($1,$2))
    AND NOT EXISTS (SELECT FROM social_blocks WHERE (blocker_id,blocked_id) IN (($1,$2),($2,$1)))
    AND ${availableBeat}
    AND NOT EXISTS (SELECT FROM access_door_beats x WHERE x.owner_user_id=c.user_id AND x.door_id=c.door_id
      AND x.beat_id IS DISTINCT FROM c.beat_id)
    AND ((c.beat_id=b.beat_id AND EXISTS (SELECT FROM access_door_beats x
      WHERE x.owner_user_id=c.user_id AND x.door_id=c.door_id AND x.beat_id=b.beat_id))
      OR EXISTS (SELECT FROM catalog_beat_sharing s JOIN catalog_folders f ON f.user_id=s.owner_user_id AND f.folder_id=s.folder_id
        WHERE s.owner_user_id=c.user_id AND s.folder_id=c.folder_id AND s.beat_id=b.beat_id AND ${availableFolder}))`;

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
      !decideAccess({ ...facts, viewerId: actorId, purpose: 'DOWNLOAD', now: Date.now() }).allowed) throw notFound('cowork');
  if (grantVersion !== door.grantVersion) throw new CatalogQueryError('VERSION_CONFLICT', 409, 'grant changed', {});
  return door;
}

module.exports = { enabled, validGrant, availableBeat, availableFolder, scopeSql, ownerOf, requirePlan, requireCoworkEditInTx };
