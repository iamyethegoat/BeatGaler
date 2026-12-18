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

test('0083 populated upgrade keeps data, isolates grants and permanently closes on unfriend', async () => {
  const h = await db.createCatalogTestDb();
  const pool = new Pool(h.config);
  try {
    await applyMigrations(pool, listMigrations().filter((m) => m.version <= '0083'));
    await pool.query(`INSERT INTO users(id,email) VALUES ('a','a@fake.invalid'),('b','b@fake.invalid');
      INSERT INTO vaults(id,user_id,telegram_chat_id) VALUES ('v','a','-1001');
      INSERT INTO catalog_libraries(user_id,vault_id) VALUES ('a','v');
      INSERT INTO catalog_generations(user_id,generation_id,snapshot_id) VALUES ('a','g','snap');
      INSERT INTO catalog_beats(user_id,generation_id,beat_id,state,manual_rank,legacy_json,legacy_sha256,legacy_export_bytes,
        bpm_sort_class,name_display,name_search,key_display,key_search,bpm_display,rating_display)
        VALUES ('a','g','song','ACTIVE',1,'{}',encode(sha256(convert_to('{}','UTF8')),'hex'),2,3,'Song','song','','','',0);
      INSERT INTO social_friendships(user_a,user_b) VALUES ('a','b')`);
    assert.deepEqual((await applyMigrations(pool)).applied, ['0090','0091']);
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
    await pool.query("INSERT INTO access_doors(owner_user_id,door_id,kind,mode,rights) VALUES('a',$1,'COWORK','RESTRICTED','LISTEN_DOWNLOAD')", [door]);
    await pool.query("INSERT INTO access_door_members(owner_user_id,door_id,member_user_id) VALUES ('a',$1,'b')", [door]);
    await pool.query("UPDATE catalog_cowork SET state='ACTIVE',version=2,accepted_at=now(),door_id=$1", [door]);
    for (const plan of ['highest_paid','paid_entry','free']) {
      assert.ok(catalogLimits(PLAN_DEFINITIONS[plan]).maxBeats > 0);
      assert.equal((await pool.query('SELECT state FROM catalog_cowork')).rows[0].state, 'ACTIVE');
    }
    await pool.query("DELETE FROM social_friendships; INSERT INTO social_friendships(user_a,user_b) VALUES ('a','b')");
    assert.equal((await pool.query('SELECT state FROM catalog_cowork')).rows[0].state, 'CLOSED');
    assert.equal((await pool.query('SELECT state FROM access_doors')).rows[0].state, 'REVOKED');
    assert.deepEqual((await pool.query('SELECT action FROM catalog_edit_audit ORDER BY to_version')).rows.map((r) => r.action), ['INVITE','ACCEPT','CLOSE']);
  } finally {
    await pool.end();
    await h.cleanup();
  }
});
