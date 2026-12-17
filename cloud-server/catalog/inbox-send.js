'use strict';

const { CatalogQueryError, inputInvalid } = require('./cursor');

const validIds = (ids, max) => Array.isArray(ids) && ids.length > 0 && ids.length <= max &&
  ids.every(id => typeof id === 'string' && id.length && id.length <= 256) && new Set(ids).size === ids.length;
const notFriends = userIds => new CatalogQueryError('NOT_FRIENDS', 409, 'only friends can receive beats', { userIds });

function createInboxSend({ doorStore, inbox, limits, recipientsPerSend, areFriends, lockUsers }) {
  return async function send({ userId, era, epoch, idempotencyKey, beatIds, toUserIds, allowDownload }) {
    if (!validIds(beatIds, 20)) throw inputInvalid('BEAT_IDS');
    if (!validIds(toUserIds, recipientsPerSend)) throw inputInvalid('TO_USER_IDS');
    if (typeof allowDownload !== 'boolean') throw inputInvalid('PERMISSIONS');
    if (toUserIds.includes(userId)) throw notFriends([userId]);
    const recipients = [...toUserIds].sort();
    const rights = allowDownload ? 'LISTEN_DOWNLOAD' : 'LISTEN';
    await limits.consume('send', userId);
    const result = await doorStore.createDoor({
      userId, era, epoch, idempotencyKey, beatIds, memberUserIds: recipients, rights, kind: 'INBOX', mode: 'RESTRICTED',
      async inTx(client, uid, { doorId }) {
        await lockUsers(client, uid, ...recipients);
        const missing = [];
        for (const id of recipients) if (!await areFriends(client, uid, id)) missing.push(id);
        if (missing.length) throw notFriends(missing);
        const beats = (await client.query(`SELECT b.beat_id AS "beatId", b.name_display AS name, b.bpm_display AS bpm, b.key_display AS key
          FROM catalog_libraries l JOIN catalog_beats b ON b.user_id = l.user_id AND b.generation_id = l.active_generation_id
          WHERE l.user_id = $1 AND b.beat_id = ANY($2::text[]) ORDER BY array_position($2::text[], b.beat_id)`, [uid, beatIds])).rows;
        await inbox.lockInboxes(client, recipients);
        // One playable row per beat also keeps long selections within the 4 KiB notice budget.
        for (const id of recipients) for (const beat of beats) {
          const notice = await inbox.notify(client, { userId: id, actorUserId: uid, kind: 'BEAT_RECEIVED', refId: doorId,
            subject: { ownerId: uid, doorId, rights, beats: [beat], beatCount: 1 } });
          if (notice.seq === null) throw notFriends([id]);
        }
      },
    });
    return { ...result, recipients: recipients.length };
  };
}

module.exports = { createInboxSend };
