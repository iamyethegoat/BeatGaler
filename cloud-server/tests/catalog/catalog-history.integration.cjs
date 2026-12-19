'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../helpers/catalog-test-db.cjs');
const { Pool } = require('../../node_modules/pg');
const { listMigrations, applyMigrations } = require('../../postgres-migrations');
const { NOTIFICATION_KINDS } = require('../../social/notification-kinds');
const { DOOR_KINDS } = require('../../catalog/doors');
const { catalogLimits } = require('../../access-runtime');
const { PLAN_DEFINITIONS } = require('../../plan-definitions');
db.validateAdminTarget();

test('0083 populated upgrade keeps data, isolates grants and permanently closes on unfriend, open links included', async () => {
  const h = await db.createCatalogTestDb();
  const pool = new Pool(h.config);
  try {
    await applyMigrations(pool, listMigrations().filter((m) => m.version <= '0084'));
    await pool.query(`INSERT INTO users(id,email) VALUES ('a','a@fake.invalid'),('b','b@fake.invalid');
      INSERT INTO vaults(id,user_id,telegram_chat_id) VALUES ('v','a','-1001');
      INSERT INTO catalog_libraries(user_id,vault_id) VALUES ('a','v');
      INSERT INTO catalog_generations(user_id,generation_id,snapshot_id) VALUES ('a','g','snap');
      INSERT INTO catalog_beats(user_id,generation_id,beat_id,state,manual_rank,legacy_json,legacy_sha256,legacy_export_bytes,
        bpm_sort_class,name_display,name_search,key_display,key_search,bpm_display,rating_display)
        VALUES ('a','g','song','ACTIVE',1,'{}',encode(sha256(convert_to('{}','UTF8')),'hex'),2,3,'Song','song','','','',0);
      INSERT INTO social_friendships(user_a,user_b) VALUES ('a','b')`);
    assert.deepEqual((await applyMigrations(pool, listMigrations().filter((m) => m.version <= '0094'))).applied, ['0090','0091','0092','0093','0094']);
    assert.equal((await pool.query('SELECT beat_id FROM catalog_beats')).rows[0].beat_id, 'song');
    assert.equal((await pool.query('SELECT * FROM catalog_beat_history')).rowCount, 0);
    for (const r of (await pool.query('SELECT * FROM access_door_kinds')).rows)
      assert.equal(r.requires_friend, DOOR_KINDS[r.kind].requiresFriend);
    for (const r of (await pool.query('SELECT * FROM social_notification_kinds')).rows)
      assert.deepEqual(NOTIFICATION_KINDS[r.kind], { retentionDays: r.retention_days, grouped: r.grouped });
    const invite = "INSERT INTO catalog_cowork(user_id,generation_id,guest_id,beat_id) VALUES ('a','g','b','song')";
    await pool.query(invite);
    await assert.rejects(pool.query(invite), { code: '23505' });
    await assert.rejects(pool.query(invite.replace("'g'", "'other'")), { code: '23503' });
    await assert.rejects(pool.query("UPDATE catalog_cowork SET state='ACTIVE',version=2,accepted_at=now(),door_id='missing'"), { code: 'BGN04' });
    const door = 'door-00000000-0000-4000-8000-000000000001';
    await pool.query("INSERT INTO access_doors(owner_user_id,door_id,kind,mode) VALUES('a',$1,'COWORK','RESTRICTED')", [door]);
    await pool.query("INSERT INTO access_door_members(owner_user_id,door_id,member_user_id) VALUES ('a',$1,'b')", [door]);
    await pool.query("UPDATE catalog_cowork SET state='ACTIVE',version=2,accepted_at=now(),door_id=$1", [door]);
    for (const plan of ['highest_paid','paid_entry','free']) {
      assert.ok(catalogLimits(PLAN_DEFINITIONS[plan]).maxBeats > 0);
      assert.equal((await pool.query('SELECT state FROM catalog_cowork')).rows[0].state, 'ACTIVE');
    }
    // 0093: an open link of either side does not survive the end of the friendship (a new one needs another invitation).
    await pool.query("INSERT INTO catalog_cowork(user_id,generation_id,beat_id,token_hash,token_kek_version) VALUES ('a','g','song',repeat('a',64),1)");
    await pool.query("DELETE FROM social_friendships; INSERT INTO social_friendships(user_a,user_b) VALUES ('a','b')");
    assert.deepEqual((await pool.query('SELECT state,reason FROM catalog_cowork ORDER BY guest_id NULLS LAST')).rows,
      [{ state:'CLOSED', reason:'UNFRIEND' }, { state:'CLOSED', reason:'UNFRIEND' }]);
    assert.equal((await pool.query('SELECT state FROM access_doors')).rows[0].state, 'REVOKED');
    assert.deepEqual((await pool.query('SELECT action FROM catalog_edit_audit WHERE grant_id=(SELECT grant_id FROM catalog_cowork WHERE guest_id IS NOT NULL) ORDER BY to_version')).rows.map((r) => r.action), ['INVITE','ACCEPT','CLOSE']);
    assert.deepEqual((await pool.query('SELECT action FROM catalog_edit_audit WHERE grant_id=(SELECT grant_id FROM catalog_cowork WHERE guest_id IS NULL) ORDER BY to_version')).rows.map((r) => r.action), ['INVITE','CLOSE']);
  } finally {
    await pool.end();
    await h.cleanup();
  }
});

test('archived message survives copy purge past retention, restore and concurrent claims', async () => {
  const lab = require('../helpers/catalog-copies-lab.cjs');
  const { createHistoryMedia } = require('../../catalog/history-media');
  const { createLibraryTx } = require('../../catalog/library-tx');
  const { createCatalogBackup, createMemoryBackupStore } = require('../../catalog/backup');
  const h = await db.createCatalogTestDb();
  const pool = new Pool(h.config);
  try {
    await applyMigrations(pool);
    await lab.prepareLab(pool);
    const owner = await lab.nativeLibrary(pool);
    const viewer = await lab.nativeLibrary(pool);
    const m = lab.modules(pool);
    const beatId = await lab.seedBeat(pool, m, owner, 'Archive');
    const uid = owner.userId;
    const master = await lab.currentFile(pool, uid, beatId, 'MASTER');
    await lab.sharing(pool, owner, beatId, 'PRIVATE', true);
    const { doorToken } = await lab.linkFor(m, owner, beatId);
    const copy = await m.copies.saveCopy({ ...lab.hdrOf(viewer), ownerId:uid, beatId, doorToken, idempotencyKey:lab.key() });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows:[msg] } = await client.query(`SELECT o.chat_id,o.message_id FROM catalog_media_objects o
        JOIN catalog_part_locations l USING(user_id,object_id) WHERE l.user_id=$1 AND l.file_id=$2`, [uid,master]);
      await client.query('SELECT catalog_lock_message($1,$2)', [msg.chat_id,msg.message_id]);
      // A second connection cannot admit a reference while the deletion decision is pending.
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await other.query("SET LOCAL lock_timeout='250ms'");
        await assert.rejects(other.query('UPDATE catalog_current_files SET file_id=file_id WHERE user_id=$1 AND file_id=$2',
          [uid,master]), { code:'55P03' });
      } finally { await other.query('ROLLBACK'); other.release(); }
      await client.query("UPDATE catalog_media_objects SET status='DELETING' WHERE user_id=$1 AND chat_id=$2 AND message_id=$3",
        [viewer.userId,msg.chat_id,msg.message_id]);
      await assert.rejects(client.query('UPDATE catalog_current_files SET file_id=file_id WHERE user_id=$1 AND file_id=$2',
        [uid,master]), { code:'BGN04' });
    } finally { await client.query('ROLLBACK'); client.release(); }

    const { rows:[snap] } = await pool.query(`INSERT INTO catalog_beat_history(user_id,generation_id,beat_id,beat_version,metadata_json,action,changed_json)
      SELECT user_id,generation_id,beat_id,version,'{}','REPLACE','{"fields":[],"slots":["MASTER"]}'
      FROM catalog_beats WHERE user_id=$1 AND beat_id=$2 RETURNING history_id`, [uid,beatId]);
    await pool.query(`INSERT INTO catalog_history_files(user_id,generation_id,beat_id,history_id,slot_key,file_id)
      SELECT user_id,generation_id,beat_id,$3,slot_key,file_id FROM catalog_current_files WHERE user_id=$1 AND beat_id=$2`, [uid,beatId,snap.history_id]);
    await pool.query('DELETE FROM catalog_current_files WHERE user_id=$1 AND file_id=$2', [uid,master]);
    await pool.query("UPDATE catalog_file_versions SET status='RETIRED',retained_until=now()-interval '36 days' WHERE user_id=$1 AND file_id=$2", [uid,master]);
    await assert.rejects(pool.query(`UPDATE catalog_file_keys SET state='DESTROYED',wrapped_key=NULL,kek_version=NULL,
      destroyed_at=now(),destroy_reason='lab' WHERE user_id=$1 AND file_id=$2`, [uid,master]), { code:'BGN04' });
    const api = createHistoryMedia({ media: require('../../catalog/media'), libraryTx:createLibraryTx({ pool, authority:m.a, variant:'media' }),
      catalogConfig:{ historyEnabled:true }, fileKeys:m.fileKeys });
    const input = { userId:uid, beatId, historyId:snap.history_id, slotKey:'MASTER' };
    assert.equal((await api.getHistory(input)).files.length, 2);
    await assert.rejects(api.issueHistoryAccess({ ...input, userId:viewer.userId }), { status:404 });
    await assert.rejects(m.media.issueAccess({ userId:uid, fileId:master }), { code:'ACCESS_DENIED' });
    const purge = async (lib, id) => {
      const { rows:[row] } = await pool.query('SELECT version::text FROM catalog_beats WHERE user_id=$1 AND beat_id=$2', [lib.userId,id]);
      await m.cmd.trashBeats({ ...lab.hdrOf(lib), idempotencyKey:lab.key(), items:[{ beatId:id, expectedVersion:row.version }] });
      await m.purge.requestPurge({ ...lab.hdrOf(lib), idempotencyKey:lab.key(), beatIds:[id] });
      await lab.drain(m,pool,lib,['PURGE']);
    };
    await purge(viewer,copy.beatId);
    assert.equal(m.server.messages().length, 2);
    assert.equal((await api.issueHistoryAccess(input)).fileId, master);
    const store = createMemoryBackupStore();
    await pool.query('INSERT INTO social_friendships(user_a,user_b) VALUES(least($1::text,$2::text),greatest($1,$2))', [uid,viewer.userId]);
    await pool.query('INSERT INTO catalog_cowork(user_id,generation_id,beat_id,guest_id) VALUES($1,$2,$3,$4)', [uid,owner.generationId,beatId,viewer.userId]);
    await createCatalogBackup({ pool }).createBackup({ store, backupId:'archive' });
    const target = await db.createCatalogTestDb();
    const dst = new Pool(target.config);
    try {
      await applyMigrations(dst);
      const backup = createCatalogBackup({ pool:dst, fileKeys:m.fileKeys });
      const { restoreId } = await backup.restoreBackup({ store, backupId:'archive' });
      assert.equal((await dst.query('SELECT state FROM catalog_cowork')).rows[0].state, 'CLOSED');
      assert.equal((await dst.query('SELECT * FROM catalog_history_files')).rowCount, 2);
      assert.equal((await backup.finalizeRestore({ restoreId })).status, 'BLOCKED');
      const { Api } = require('../../node_modules/telegram');
      const bigInt = require('../../node_modules/big-integer');
      const reader = require('../../operator/telegram-file-io').createOperatorTelegram({
        client: m.server.session({ selfId:'20' }), sdk:{ Api, bigInt }, senderId:'20', botId:'Bot20',
        resolvePeer: async chatId => ({ channel:true, peer:new Api.InputPeerChannel({
          channelId:bigInt(String(chatId).replace(/^-100/, '')), accessHash:bigInt('7') }) }),
      });
      const rec = await backup.reconcileRestore({ restoreId, journal:{ list:async () => [] }, reader, gateway:reader });
      assert.equal(rec.bytes.ok, 2);
      assert.equal(rec.status, 'RECONCILED');
      assert.ok((await dst.query('SELECT restore_hold FROM catalog_libraries')).rows.every(r => r.restore_hold));
    } finally { await dst.end(); await target.cleanup(); }
    await purge(owner,beatId);
    assert.equal((await pool.query('SELECT FROM catalog_beat_history')).rowCount, 0);
    assert.equal(m.server.messages().length, 0);
  } finally { await pool.end(); await h.cleanup(); }
});
