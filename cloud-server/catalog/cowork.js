'use strict';

const { canonicalJson } = require('./authority');
const { requestHash } = require('./requests');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { COWORK, HISTORY_PAGE, expectedVersion } = require('./history-contract');
const { insertDoorInTx } = require('./door-store');
const { enabled, validGrant, availableBeat, availableFolder, ownerOf, requirePlan } = require('./cowork-access');

const conflict = code => new CatalogQueryError(code, 409, 'cowork request conflict', {});
const valid = id => typeof id === 'string' && id.length > 0 && id.length <= 256;
const result = 'grant_id AS "grantId", state, version::text AS version';
const notice = 'COWORK_INVITE';

async function checkTarget(graph, client, uid, gen, guestId, beatId, folderId) {
  if (!await graph.areFriends(client, uid, guestId) || await graph.blockedEitherWay(client, uid, guestId)) throw conflict('NOT_FRIENDS');
  const target = beatId
    ? await client.query(`SELECT b.name_display AS name FROM catalog_beats b
        WHERE b.user_id=$1 AND b.generation_id=$2 AND b.beat_id=$3 AND ${availableBeat}`, [uid, gen, beatId])
    : await client.query(`SELECT f.name FROM catalog_folders f
        WHERE f.user_id=$1 AND f.folder_id=$2 AND ${availableFolder}`, [uid, folderId]);
  if (!target.rowCount) throw notFound('target');
  return target.rows[0].name;
}

// Serialized by the owner's library lock. Keys belong to the actor, including when acting on another library.
async function coworkOnceInTx(client, { uid, actorId, idempotencyKey, hash }, apply) {
  const key = [uid, actorId, idempotencyKey];
  const prior = (await client.query(`SELECT request_hash,result_json FROM catalog_cowork_requests
    WHERE user_id=$1 AND actor_id=$2 AND idempotency_key=$3`, key)).rows[0];
  if (prior) {
    if (prior.request_hash !== hash) throw conflict('IDEMPOTENCY_MISMATCH');
    return { ...JSON.parse(prior.result_json), replay: true };
  }
  const value = await apply();
  await client.query(`INSERT INTO catalog_cowork_requests(user_id,actor_id,idempotency_key,request_hash,result_json)
    VALUES ($1,$2,$3,$4,$5)`, [...key, hash, canonicalJson(value)]);
  return { ...value, replay: false };
}

function createCowork({ pool, libraryTx, catalogConfig, resolveAccess, inbox, signer, graph }) {
  if (!enabled(catalogConfig)) return null;

  function command(op, owner, { userId, era, epoch, idempotencyKey }, body, apply) {
    const hash = requestHash('cowork.' + op, idempotencyKey, { era: era ?? null, epoch: epoch ?? null, ...body });
    return libraryTx.mutate(owner, { era, epoch }, tx =>
      coworkOnceInTx(tx.client, { uid: tx.uid, actorId: userId, idempotencyKey, hash }, () => apply(tx)));
  }

  async function invite(h) {
    const { userId, friendId, beatId = null, folderId = null } = h;
    if (!valid(friendId) || friendId === userId || (beatId === null) === (folderId === null) ||
        !valid(beatId ?? folderId)) throw inputInvalid('COWORK_TARGET');
    await requirePlan(resolveAccess, userId);
    return command('invite', userId, h, { friendId, beatId, folderId }, async ({ client, uid, ctx }) => {
      await graph.lockUsers(client, uid, friendId);
      const name = await checkTarget(graph, client, uid, ctx.generation_id, friendId, beatId, folderId);
      const args = [uid, ctx.generation_id, friendId, beatId, folderId];
      // Expiry is effective at read time. Release the unique slot lazily on reinvitation.
      await client.query(`UPDATE catalog_cowork SET state='CLOSED',reason='EXPIRED',closed_by='system',closed_at=now(),version=version+1
        WHERE user_id=$1 AND generation_id=$2 AND guest_id=$3 AND (beat_id=$4 OR folder_id=$5)
          AND state='PENDING' AND expires_at<=now()`, args);
      const grant = (await client.query(`INSERT INTO catalog_cowork(user_id,generation_id,guest_id,beat_id,folder_id)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING ${result}`, args)).rows[0];
      if (!grant) throw conflict('COWORK_EXISTS');
      const sent = await inbox.notify(client, { userId: friendId, actorUserId: uid, kind: notice, refId: grant.grantId,
        subject: { grantId: grant.grantId, target: beatId ? 'BEAT' : 'FOLDER', name } });
      if (sent.seq === null) throw conflict('NOT_FRIENDS');
      return grant;
    });
  }

  async function transition(op, h) {
    const { userId, grantId } = h;
    const version = expectedVersion(h.ifMatch, h.expectedVersion);
    const mine = op === 'revoke' || op === 'cancel';
    const owner = await ownerOf(pool, catalogConfig, userId, grantId, mine ? 'mine' : 'received');
    if (op === 'accept') await requirePlan(resolveAccess, owner);
    return command(op, owner, h, { grantId, version }, async ({ client, uid, ctx, publish }) => {
      const args = [uid, ctx.generation_id, grantId];
      const where = 'user_id=$1 AND generation_id=$2 AND grant_id=$3';
      const guest = (await client.query(`SELECT guest_id FROM catalog_cowork WHERE ${where}`, args)).rows[0]?.guest_id;
      if (!guest || (!mine && guest !== userId)) throw notFound('cowork');
      await graph.lockUsers(client, uid, guest);
      const row = (await client.query(`SELECT *,expires_at<=clock_timestamp() AS expired FROM catalog_cowork
        WHERE ${where} FOR UPDATE`, args)).rows[0];
      if (String(row.version) !== version) throw conflict('VERSION_CONFLICT');
      const pending = row.state === 'PENDING';
      const allowed = pending ? ['accept','decline','cancel','revoke'] : ['leave','revoke'];
      if (row.state === 'CLOSED' || (pending && row.expired) ||
          !allowed.includes(op)) throw notFound('cowork');

      let updated;
      if (op === 'accept') {
        await checkTarget(graph, client, uid, ctx.generation_id, guest, row.beat_id, row.folder_id);
        const door = await insertDoorInTx(client, uid, { kind: 'COWORK', mode: COWORK.mode, rights: COWORK.rights,
          beatIds: row.beat_id ? [row.beat_id] : [] });
        await client.query('INSERT INTO access_door_members(owner_user_id,door_id,member_user_id) VALUES ($1,$2,$3)',
          [uid, door.doorId, guest]);
        updated = await client.query(`UPDATE catalog_cowork SET state='ACTIVE',accepted_at=now(),door_id=$4,version=version+1
          WHERE ${where} AND expires_at>clock_timestamp() RETURNING ${result}`, [...args, door.doorId]);
        if (!updated.rowCount) throw notFound('cowork');
      } else {
        const reason = mine ? (pending ? 'CANCEL' : 'REVOKE') : op.toUpperCase();
        updated = await client.query(`UPDATE catalog_cowork SET state='CLOSED',closed_at=now(),reason=$4,closed_by=$5,version=version+1
          WHERE ${where} RETURNING ${result}`, [...args, reason, userId]);
      }
      if (pending) await inbox.retract(client, { userId: guest, kind: notice, refId: grantId });
      if (!pending || op === 'accept') await publish({ events: [{ kind: 'SHARING_CHANGED', payload: { all: true } }] });
      return updated.rows[0];
    });
  }

  // Pending grants expose only a description and the context needed to respond.
  async function list({ userId, side, limit = HISTORY_PAGE.default, cursor = null, grantId = null }) {
    if (!['mine','received'].includes(side) || !Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE.max ||
        (grantId !== null && !validGrant(grantId))) throw inputInvalid('COWORK_LIST');
    const scope = JSON.stringify(['cowork', userId, side, grantId]);
    const after = cursor === null ? null : signer.verify(cursor).payload;
    if (after && after.scope !== scope) throw inputInvalid('CURSOR');
    const rows = (await pool.query(`SELECT c.grant_id AS "grantId", c.state, c.version::text AS version,
      c.user_id AS "ownerId", c.guest_id AS "guestId", l.authority_era::text AS era, l.authority_epoch::text AS epoch,
      CASE WHEN c.beat_id IS NULL THEN 'FOLDER' ELSE 'BEAT' END AS target,
      CASE WHEN ${availableBeat} THEN b.name_display WHEN ${availableFolder} THEN f.name END AS name,
      CASE WHEN c.state='ACTIVE' THEN coalesce(c.beat_id,c.folder_id) END AS "targetId"
      FROM catalog_cowork c JOIN catalog_libraries l ON l.user_id=c.user_id AND l.active_generation_id=c.generation_id
      LEFT JOIN catalog_folders f ON f.user_id=c.user_id AND f.folder_id=c.folder_id
      LEFT JOIN catalog_beats b ON b.user_id=c.user_id AND b.generation_id=c.generation_id AND b.beat_id=c.beat_id
      WHERE c.${side === 'mine' ? 'user_id' : 'guest_id'}=$1 AND l.authority='POSTGRES'
        AND NOT EXISTS (SELECT FROM control_plane_flush_quarantine q WHERE q.user_id=c.user_id AND q.resolved_at IS NULL)
        AND NOT EXISTS (SELECT FROM social_blocks WHERE (blocker_id,blocked_id) IN ((c.user_id,c.guest_id),(c.guest_id,c.user_id)))
        AND (c.state='ACTIVE' OR (c.state='PENDING' AND c.expires_at>now()))
        AND ($2::uuid IS NULL OR c.grant_id>$2) AND ($3::uuid IS NULL OR c.grant_id=$3)
      ORDER BY c.grant_id LIMIT $4`, [userId, after?.id, grantId, limit + 1])).rows;
    const items = rows.slice(0, limit);
    return { items, next: rows.length > limit ? signer.sign({ scope, id: items.at(-1).grantId }) : null };
  }

  return Object.freeze({ invite, list, accept: h => transition('accept', h), decline: h => transition('decline', h),
    leave: h => transition('leave', h), revoke: h => transition('revoke', h), cancel: h => transition('cancel', h) });
}

module.exports = { createCowork, coworkOnceInTx };
