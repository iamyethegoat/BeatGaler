'use strict';

const crypto = require('crypto');
const { once, requestHash } = require('./requests');
const { CatalogQueryError, inputInvalid, notFound } = require('./cursor');
const { COWORK, HISTORY_PAGE, expectedVersion } = require('./history-contract');
const { insertDoorInTx } = require('./door-store');
const { TOKEN_RE, tokenHashOf } = require('./door-tokens');
const { enabled, validGrant, availableBeat, availableFolder, ownerOf, requirePlan } = require('./cowork-access');
const { publicProfileSql } = require('./public-visibility');

const CONFLICT = 'cowork request conflict';
const conflict = (code) => new CatalogQueryError(code, 409, CONFLICT, {});
const valid = (id) => typeof id === 'string' && id.length > 0 && id.length <= 256;
const result = 'grant_id AS "grantId", state, version::text AS version';
const notice = 'COWORK_INVITE';
// The Web page that opens an invite link. The token stays in the fragment, away from server logs.
const invitePath = (token) => `/collab#${token}`;
const targetSql = `CASE WHEN c.beat_id IS NULL THEN 'FOLDER' ELSE 'BEAT' END AS target,
  CASE WHEN ${availableBeat} THEN b.name_display WHEN ${availableFolder} THEN f.name END AS name`;
const describedSql = `FROM catalog_cowork c JOIN catalog_libraries l ON l.user_id=c.user_id AND l.active_generation_id=c.generation_id
  LEFT JOIN catalog_folders f ON f.user_id=c.user_id AND f.folder_id=c.folder_id
  LEFT JOIN catalog_beats b ON b.user_id=c.user_id AND b.generation_id=c.generation_id AND b.beat_id=c.beat_id
  WHERE l.authority='POSTGRES'
    AND NOT EXISTS (SELECT FROM control_plane_flush_quarantine q WHERE q.user_id=c.user_id AND q.resolved_at IS NULL)`;
// The owner's card on a link's preview, as the gallery shows it (cowork-gallery OWNER_CARD_SQL): public handle or username, never more.
const ownerCardSql = `(SELECT json_build_object('userId', ou.id, 'handle', coalesce(op.handle, ou.username), 'displayName',
  coalesce(op.handle, ou.username))
  FROM users ou
  LEFT JOIN catalog_public_profiles op ON op.user_id = ou.id AND ${publicProfileSql('op')}
  WHERE ou.id = c.user_id) AS owner`;
const unblockedSql = (other) =>
  `NOT EXISTS (SELECT FROM social_blocks WHERE (blocker_id,blocked_id) IN ((c.user_id,${other}),(${other},c.user_id)))`;

async function targetName(client, uid, gen, beatId, folderId) {
  const target = beatId
    ? await client.query(
        `SELECT b.name_display AS name FROM catalog_beats b
          WHERE b.user_id=$1 AND b.generation_id=$2 AND b.beat_id=$3 AND ${availableBeat}`,
        [uid, gen, beatId],
      )
    : await client.query(
        `SELECT f.name FROM catalog_folders f
          WHERE f.user_id=$1 AND f.folder_id=$2 AND ${availableFolder}`,
        [uid, folderId],
      );
  if (!target.rowCount) throw notFound('cowork');
  return target.rows[0].name;
}

async function checkTarget(graph, client, uid, gen, guestId, beatId, folderId) {
  if (!(await graph.areFriends(client, uid, guestId)) || (await graph.blockedEitherWay(client, uid, guestId)))
    throw conflict('NOT_FRIENDS');
  return targetName(client, uid, gen, beatId, folderId);
}

// Expiry is effective at read time. The unique slot of a target is released lazily, when it is needed again.
const expirePending = (client, uid, gen, guestId, beatId, folderId) =>
  client.query(
    `UPDATE catalog_cowork
      SET state='CLOSED',reason='EXPIRED',closed_by='system',closed_at=now(),version=version+1
      WHERE user_id=$1 AND generation_id=$2 AND guest_id IS NOT DISTINCT FROM $3 AND (beat_id=$4 OR folder_id=$5)
        AND state='PENDING' AND expires_at<=now()`,
    [uid, gen, guestId, beatId, folderId],
  );

// PENDING to ACTIVE with its own door. A link grant gets its guest here, already a friend of the owner.
async function activate(client, row, guest) {
  const door = await insertDoorInTx(client, row.user_id, { kind: 'COWORK', mode: COWORK.mode, beatIds: row.beat_id ? [row.beat_id] : [] });
  await client.query(
    `INSERT INTO access_door_members(owner_user_id,door_id,member_user_id)
      VALUES ($1,$2,$3)`,
    [row.user_id, door.doorId, guest],
  );
  const updated = (
    await client.query(
      `UPDATE catalog_cowork SET state='ACTIVE',guest_id=$4,accepted_at=now(),door_id=$5,version=version+1
        WHERE user_id=$1 AND generation_id=$2 AND grant_id=$3 AND expires_at>clock_timestamp() RETURNING ${result}`,
      [row.user_id, row.generation_id, row.grant_id, guest, door.doorId],
    )
  ).rows[0];
  if (!updated) throw notFound('cowork');
  return updated;
}

// Serialized by the owner's library lock. Keys belong to the actor, including when acting on another library.
const coworkOnceInTx = (client, { uid, actorId, idempotencyKey, hash }, apply) =>
  once(
    client,
    {
      table: 'catalog_cowork_requests',
      key: { user_id: uid, actor_id: actorId, idempotency_key: idempotencyKey },
      hash,
      mismatch: CONFLICT,
    },
    apply,
  );

function createCowork({ pool, libraryTx, catalogConfig, resolveAccess, inbox, signer, graph, tokens }) {
  if (!enabled(catalogConfig)) return null;

  function command(op, owner, { userId, era, epoch, idempotencyKey }, body, apply) {
    const hash = requestHash('cowork.' + op, idempotencyKey, { era: era ?? null, epoch: epoch ?? null, ...body });
    return libraryTx.mutate(owner, { era, epoch }, (tx) =>
      coworkOnceInTx(tx.client, { uid: tx.uid, actorId: userId, idempotencyKey, hash }, () => apply(tx)),
    );
  }

  // Decisión del propietario (2026-12-19): solo se colabora en carpetas. Una invitación o un enlace nuevo de un beat suelto se rechaza
  // (400 SCOPE_FOLDER_ONLY); los permisos de beat que ya existieran se siguen leyendo, respondiendo y cerrando como siempre.
  const targetOf = ({ beatId = null, folderId = null }) => {
    if ((beatId === null) === (folderId === null) || !valid(beatId ?? folderId)) throw inputInvalid('COWORK_TARGET');
    if (beatId !== null) throw inputInvalid('SCOPE_FOLDER_ONLY');
    return { beatId, folderId };
  };

  async function invite(h) {
    const { userId, friendId } = h;
    if (!valid(friendId) || friendId === userId) throw inputInvalid('COWORK_TARGET');
    const { beatId, folderId } = targetOf(h);
    await requirePlan(resolveAccess, userId);
    return command('invite', userId, h, { friendId, beatId, folderId }, async ({ client, uid, ctx }) => {
      await graph.lockUsers(client, uid, friendId);
      const name = await checkTarget(graph, client, uid, ctx.generation_id, friendId, beatId, folderId);
      const args = [uid, ctx.generation_id, friendId, beatId, folderId];
      await expirePending(client, ...args);
      const grant = (
        await client.query(
          `INSERT INTO catalog_cowork(user_id,generation_id,guest_id,beat_id,folder_id)
            VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING ${result}`,
          args,
        )
      ).rows[0];
      if (!grant) throw conflict('COWORK_EXISTS');
      const sent = await inbox.notify(client, {
        userId: friendId,
        actorUserId: uid,
        kind: notice,
        refId: grant.grantId,
        subject: { grantId: grant.grantId, target: beatId ? 'BEAT' : 'FOLDER', name },
      });
      if (sent.seq === null) throw conflict('NOT_FRIENDS');
      return grant;
    });
  }

  // One open link per target, for one person: the first to accept. Asking again returns the same link (its token is derived, never stored),
  // so the owner can copy it at any time. An expired one is replaced. Cancel it like any pending invitation.
  async function inviteLink(h) {
    const { userId } = h;
    const { beatId, folderId } = targetOf(h);
    await requirePlan(resolveAccess, userId);
    const { kekVersion, ...grant } = await command('link', userId, h, { beatId, folderId }, async ({ client, uid, ctx }) => {
      await targetName(client, uid, ctx.generation_id, beatId, folderId);
      const args = [uid, ctx.generation_id, null, beatId, folderId];
      await expirePending(client, ...args);
      const fields = `${result}, expires_at AS "expiresAt", token_kek_version AS "kekVersion"`;
      let link = (
        await client.query(
          `SELECT ${fields} FROM catalog_cowork WHERE user_id=$1 AND generation_id=$2
            AND guest_id IS NOT DISTINCT FROM $3 AND (beat_id=$4 OR folder_id=$5) AND state='PENDING'`,
          args,
        )
      ).rows[0];
      if (!link) {
        const grantId = crypto.randomUUID();
        const token = tokens.tokenFor({ ownerId: uid, doorId: grantId });
        link = (
          await client.query(
            `INSERT INTO catalog_cowork(user_id,generation_id,beat_id,folder_id,grant_id,token_hash,token_kek_version)
              VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${fields}`,
            [uid, ctx.generation_id, beatId, folderId, grantId, token.tokenHash, token.kekVersion],
          )
        ).rows[0];
      }
      return { ...link, expiresAt: link.expiresAt.toISOString() };
    });
    if (grant.replay) {
      // Una repetición describe el enlace tal como está ahora: aceptado, cancelado o caducado ya no se entrega para copiarlo.
      const now = (
        await pool.query(
          `SELECT state, version::text AS version, expires_at AS "expiresAt",
            guest_id IS NULL AND state='PENDING' AND expires_at>now() AS open FROM catalog_cowork WHERE user_id=$1 AND grant_id=$2`,
          [userId, grant.grantId],
        )
      ).rows[0];
      if (!now) throw notFound('cowork');
      if (!now.open)
        return {
          grantId: grant.grantId,
          state: now.state,
          version: now.version,
          expiresAt: now.expiresAt.toISOString(),
          path: null,
          replay: true,
        };
    }
    return { ...grant, path: invitePath(tokens.tokenFor({ ownerId: userId, doorId: grant.grantId, kekVersion }).token) };
  }

  // What the signed-in holder of a link may know before deciding. Every refusal is the same 404: unknown, used by someone else, expired,
  // cancelled, the owner's own, a block either way, an unavailable target or owner. Once accepted, it keeps describing the grant to its guest.
  async function linkOf(userId, token) {
    const link =
      typeof token === 'string' && TOKEN_RE.test(token) && valid(userId)
        ? (
            await pool.query(
              `SELECT c.grant_id AS "grantId", c.state, c.user_id AS "ownerId", l.authority_era::text AS era,
                l.authority_epoch::text AS epoch, c.expires_at AS "expiresAt", ${targetSql}, ${ownerCardSql} ${describedSql}
                AND c.token_hash=$1 AND c.user_id<>$2 AND ${unblockedSql('$2')}
                AND ((c.state='ACTIVE' AND c.guest_id=$2) OR (c.state='PENDING' AND c.guest_id IS NULL AND c.expires_at>now()))
                AND EXISTS (SELECT FROM users u WHERE u.id=$2 AND u.provisional_id IS NULL)`,
              [tokenHashOf(token), userId],
            )
          ).rows[0]
        : null;
    if (!link || link.name === null || !(await resolveAccess(link.ownerId))) throw notFound('cowork');
    return link;
  }

  // → { state, target, name, ownerId, owner{userId,handle,displayName}, era, epoch, expiresAt, grantId, alreadyFriends } (grantId only once it is
  // the caller's own active grant; alreadyFriends: the caller and the owner are friends already, so accepting doesn't make them friends)
  async function previewLink({ userId, token }) {
    const { grantId, expiresAt, ...link } = await linkOf(userId, token);
    const alreadyFriends = await graph.areFriends(pool, userId, link.ownerId);
    return { ...link, expiresAt: expiresAt.toISOString(), grantId: link.state === 'ACTIVE' ? grantId : null, alreadyFriends };
  }

  // The first acceptance wins: the two become friends and the grant becomes ACTIVE in one transaction.
  // Someone who already collaborates on that target gets that grant back and the link stays unspent.
  async function acceptLink(h) {
    const { userId, token } = h;
    const { ownerId } = await linkOf(userId, token);
    const tokenHash = tokenHashOf(token);
    return command('accept-link', ownerId, h, { tokenHash }, async ({ client, uid, ctx, publish }) => {
      await graph.lockUsers(client, uid, userId);
      const link = (
        await client.query(
          `SELECT *,expires_at<=clock_timestamp() AS expired FROM catalog_cowork
            WHERE user_id=$1 AND generation_id=$2 AND token_hash=$3 FOR UPDATE`,
          [uid, ctx.generation_id, tokenHash],
        )
      ).rows[0];
      const own = link?.guest_id === userId && link.state === 'ACTIVE';
      if (
        !own &&
        (!link || link.guest_id || link.state !== 'PENDING' || link.expired || (await graph.blockedEitherWay(client, uid, userId)))
      )
        throw notFound('cowork');
      const target = [uid, ctx.generation_id, userId, link.beat_id, link.folder_id];
      if (!own) await expirePending(client, ...target);
      const mine = own
        ? link
        : (
            await client.query(
              `SELECT * FROM catalog_cowork WHERE user_id=$1 AND generation_id=$2 AND guest_id=$3
                AND (beat_id=$4 OR folder_id=$5) AND state<>'CLOSED' FOR UPDATE`,
              target,
            )
          ).rows[0];
      if (mine?.state === 'ACTIVE') return { grantId: mine.grant_id, state: mine.state, version: String(mine.version) };
      await targetName(client, uid, ctx.generation_id, link.beat_id, link.folder_id);
      if (!(await graph.areFriends(client, uid, userId))) await graph.befriendInTx(client, inbox, uid, userId);
      // A pending invitation to this same person and target is the one accepted; the link stays open for someone else.
      const grant = await activate(client, mine ?? link, userId);
      if (mine) await inbox.retract(client, { userId, kind: notice, refId: mine.grant_id });
      await publish({ events: [{ kind: 'SHARING_CHANGED', payload: { all: true } }] });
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
      const found = (await client.query(`SELECT guest_id FROM catalog_cowork WHERE ${where}`, args)).rows[0];
      if (!found || (!mine && found.guest_id !== userId)) throw notFound('cowork');
      const guest = found.guest_id; // null: an invite link nobody has accepted, which only its owner can close
      if (guest) await graph.lockUsers(client, uid, guest);
      const row = (
        await client.query(
          `SELECT *,expires_at<=clock_timestamp() AS expired FROM catalog_cowork
            WHERE ${where} FOR UPDATE`,
          args,
        )
      ).rows[0];
      if (String(row.version) !== version) throw conflict('VERSION_CONFLICT');
      const pending = row.state === 'PENDING';
      const allowed = pending ? ['accept', 'decline', 'cancel', 'revoke'] : ['leave', 'revoke'];
      if (row.state === 'CLOSED' || (pending && row.expired) || !allowed.includes(op)) throw notFound('cowork');

      let updated;
      if (op === 'accept') {
        await checkTarget(graph, client, uid, ctx.generation_id, guest, row.beat_id, row.folder_id);
        updated = await activate(client, row, guest);
      } else {
        const reason = mine ? (pending ? 'CANCEL' : 'REVOKE') : op.toUpperCase();
        updated = (
          await client.query(
            `UPDATE catalog_cowork SET state='CLOSED',closed_at=now(),reason=$4,closed_by=$5,version=version+1
              WHERE ${where} RETURNING ${result}`,
            [...args, reason, userId],
          )
        ).rows[0];
      }
      if (pending && guest) await inbox.retract(client, { userId: guest, kind: notice, refId: grantId });
      if (!pending || op === 'accept') await publish({ events: [{ kind: 'SHARING_CHANGED', payload: { all: true } }] });
      return updated;
    });
  }

  // Pending grants expose only a description and the context needed to respond. An open invite link is a pending grant without guestId.
  // The owner sees the target of their own pending grants too (who is invited to what); a guest sees it once active.
  async function list({ userId, side, limit = HISTORY_PAGE.default, cursor = null, grantId = null }) {
    if (
      !['mine', 'received'].includes(side) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > HISTORY_PAGE.max ||
      (grantId !== null && !validGrant(grantId))
    )
      throw inputInvalid('COWORK_LIST');
    const scope = JSON.stringify(['cowork', userId, side, grantId]);
    const after = cursor === null ? null : signer.verify(cursor).payload;
    if (after && after.scope !== scope) throw inputInvalid('CURSOR');
    const rows = (
      await pool.query(
        `SELECT c.grant_id AS "grantId", c.state, c.version::text AS version, c.user_id AS "ownerId", c.guest_id AS "guestId",
          l.authority_era::text AS era, l.authority_epoch::text AS epoch, ${targetSql},
          ${side === 'mine' ? 'coalesce(c.beat_id,c.folder_id)' : "CASE WHEN c.state='ACTIVE' THEN coalesce(c.beat_id,c.folder_id) END"} AS "targetId"
          ${describedSql}
          AND c.${side === 'mine' ? 'user_id' : 'guest_id'}=$1 AND ${unblockedSql('c.guest_id')}
          AND (c.state='ACTIVE' OR (c.state='PENDING' AND c.expires_at>now())) AND ($2::uuid IS NULL OR c.grant_id>$2)
          AND ($3::uuid IS NULL OR c.grant_id=$3)
          ORDER BY c.grant_id LIMIT $4`,
        [userId, after?.id, grantId, limit + 1],
      )
    ).rows;
    const items = rows.slice(0, limit);
    return { items, next: rows.length > limit ? signer.sign({ scope, id: items.at(-1).grantId }) : null };
  }

  return Object.freeze({
    invite,
    inviteLink,
    previewLink,
    acceptLink,
    list,
    accept: (h) => transition('accept', h),
    decline: (h) => transition('decline', h),
    leave: (h) => transition('leave', h),
    revoke: (h) => transition('revoke', h),
    cancel: (h) => transition('cancel', h),
  });
}

module.exports = { createCowork, coworkOnceInTx };
