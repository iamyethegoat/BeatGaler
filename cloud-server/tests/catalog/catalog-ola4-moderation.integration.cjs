'use strict';
// Ola 4 · S6 denuncias contra PostgreSQL real aislado (`node scripts/catalog-check.cjs T14`): catalog/moderation.js (denunciar, mis retiradas,
// apelar, mesa del operador), operator/moderation-cli.js y moderation-mail.js con un notificador doble (sin correo real). Perfil y puertas
// sembrados por SQL; resolveHandle es un doble con el contrato de S2. Sin Telegram.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const db = require('../helpers/catalog-test-db.cjs');
const mig = require('../../postgres-migrations.js');
const authority = require('../../catalog/authority.js');
const codec = require('../../catalog/beat-projection.js');
const { createLibraryTx } = require('../../catalog/library-tx.js');
const { createDoorStore } = require('../../catalog/door-store.js');
const { decideAccess } = require('../../catalog/doors.js');
const { createModeration, createModerationDesk, LIMITS } = require('../../catalog/moderation.js');
const { createModerationCli } = require('../../operator/moderation-cli.js');
const { createModerationMail, MAX_ATTEMPTS } = require('../../moderation-mail.js');
const { emailHash } = require('../../email-verification-authority.js');

const { Pool } = require(path.join(__dirname, '..', '..', 'node_modules', 'pg'));
db.validateAdminTarget();
const ENV_ON = { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
let seq = 0; let keyN = 0;
const key = () => `k-${++keyN}`;

async function withDb(fn) {
  const h = await db.createCatalogTestDb();
  const pool = new Pool({ ...h.config, max: 8 });
  try {
    await mig.applyMigrations(pool);
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory)
      VALUES ('lab', 'run-1', '["Bot20"]', 'FRESH_BOTS', $1, '[]')`, [sha('x')]);
    return await fn(pool);
  } finally { await pool.end(); await h.cleanup(); }
}
const auth = (pool) => authority.createCatalogAuthority({ pool, env: ENV_ON, controlPlaneAuthority: 'postgres' });
// Doble de profiles.resolveHandle (contrato §2.2): null si no existe o tiene una retirada PROFILE activa.
const profiles = {
  async resolveHandle(queryable, handle) {
    const r = (await queryable.query(`SELECT p.user_id, p.profile_id, p.handle FROM catalog_public_profiles p WHERE p.handle = lower($1)
      AND NOT EXISTS (SELECT 1 FROM moderation_holds h WHERE h.target_owner_id = p.user_id AND h.target_kind = 'PROFILE' AND h.state = 'ACTIVE')`, [String(handle).replace(/^@/, '')])).rows[0];
    return r ? { ownerId: r.user_id, profileId: r.profile_id, handle: r.handle, moved: false } : null;
  },
};
function modules(pool, options = {}) {
  const libraryTx = createLibraryTx({ pool, authority: auth(pool), variant: 'moderation' });
  const doorStore = createDoorStore({ libraryTx });
  return { libraryTx, doorStore, mod: createModeration({ pool, libraryTx, profiles, doorStore, ...options }), desk: createModerationDesk({ pool }) };
}
async function account(pool, { verified = true, email = undefined } = {}) {
  const id = `u${++seq}`;
  const address = email === undefined ? `${id}@fake.invalid` : email;
  await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [id, address]);
  if (verified && address) await pool.query('INSERT INTO user_email_verifications(user_id, email_hash, verified_at) VALUES ($1, $2, now())', [id, emailHash(address)]);
  return id;
}
// Dueño con biblioteca nativa, beats (b000.. PUBLIC salvo `privateBeats`), perfil @handle con su puerta PROFILE.
async function owner(pool, { beats = 3, privateBeats = ['b001'], handle = null } = {}) {
  const userId = await account(pool);
  await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id) VALUES ($1, $2, $3, 'Bot20')", [`v-${userId}`, userId, `-100${seq}`]);
  await pool.query('UPDATE vaults SET index_bootstrap_pending = true WHERE id = $1', [`v-${userId}`]);
  const ctx = (await auth(pool).provisionLibrary({ userId })).context;
  const ids = [];
  for (let i = 0; i < beats; i++) {
    const beat = { id: `b${String(i).padStart(3, '0')}`, name: `Beat ${i}`, bpm: '90', key: 'Am', rating: 0, tags: ['trap', 'dark'] };
    const p = codec.projectBeat(beat); const json = JSON.stringify(beat);
    await pool.query(`INSERT INTO catalog_beats(user_id, generation_id, beat_id, state, name, bpm_text, key_text, rating, color, color2, bpm_sort_class, bpm_sort, sort_order, manual_rank,
        has_artwork, legacy_json, legacy_sha256, legacy_export_bytes, name_display, name_search, key_display, key_search, bpm_display, rating_display)
      VALUES ($1,$2,$3,'ACTIVE',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
    [userId, ctx.generation_id, beat.id, p.name, p.bpmText, p.keyText, p.rating, p.color, p.color2, p.bpmSortClass, p.bpmSort, p.sortOrder, String((seq * 1000 + i) * 1000),
      p.hasArtwork, json, sha(json), Buffer.byteLength(json, 'utf8'), p.nameDisplay, p.nameSearch, p.keyDisplay, p.keySearch, p.bpmDisplay, p.ratingDisplay]);
    for (const t of p.tags) await pool.query('INSERT INTO catalog_beat_tags(user_id, generation_id, beat_id, position, label, norm_key, search_key) VALUES ($1,$2,$3,$4,$5,$6,$7)', [userId, ctx.generation_id, beat.id, t.position, t.label, t.normKey, t.searchKey]);
    await pool.query('INSERT INTO catalog_beat_sharing(owner_user_id, beat_id, privacy) VALUES ($1, $2, $3)', [userId, beat.id, privateBeats.includes(beat.id) ? 'PRIVATE' : 'PUBLIC']);
    ids.push(beat.id);
  }
  await pool.query("UPDATE catalog_libraries SET active_count = $2 WHERE user_id = $1", [userId, beats]);
  const doorId = `door-${crypto.randomUUID()}`;
  await pool.query("INSERT INTO access_doors(owner_user_id, door_id, kind, mode, rights) VALUES ($1, $2, 'PROFILE', 'OPEN', 'LISTEN_DOWNLOAD')", [userId, doorId]);
  const h = handle || `user${seq}.1234`;
  const profileId = `pf-${crypto.randomUUID()}`;
  await pool.query('INSERT INTO catalog_public_profiles(user_id, profile_id, handle, line, profile_door_id) VALUES ($1, $2, $3, $4, $5)', [userId, profileId, h, 'Producer · Somewhere', doorId]);
  return { userId, handle: h, profileId, beats: ids, generationId: ctx.generation_id };
}
async function linkDoor(pool, o, beatIds) {
  const token = crypto.randomBytes(32).toString('base64url'); const doorId = `door-${crypto.randomUUID()}`;
  await pool.query("INSERT INTO access_doors(owner_user_id, door_id, kind, mode, rights, token_hash, token_kek_version) VALUES ($1, $2, 'LINK', 'OPEN', 'LISTEN', $3, 1)", [o.userId, doorId, sha(token)]);
  for (const b of beatIds) await pool.query('INSERT INTO access_door_beats(owner_user_id, door_id, beat_id) VALUES ($1, $2, $3)', [o.userId, doorId, b]);
  return token;
}
async function publicFolder(pool, o, visibility = 'PUBLIC') {
  const folderId = `fo-${crypto.randomUUID()}`;
  await pool.query('INSERT INTO catalog_folders(user_id, folder_id, name, visibility) VALUES ($1, $2, $3, $4)', [o.userId, folderId, `Folder ${folderId.slice(3, 9)}`, visibility]);
  return folderId;
}
const rejects = (p, code, status) => assert.rejects(p, (e) => { assert.equal(e.code, code, e.message); if (status) assert.equal(e.status, status); return true; });
const count = async (pool, table, where = 'true', params = []) => (await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, params)).rows[0].n;
const beatTarget = (o, beatId = 'b000') => ({ kind: 'BEAT', handle: o.handle, beatId });
const reportOf = (pool, reportId) => pool.query('SELECT * FROM moderation_reports WHERE report_id = $1', [reportId]).then((r) => r.rows[0]);
const outbox = async (pool, reportId) => (await pool.query('SELECT kind, to_user_id, to_moderators FROM moderation_mail_outbox WHERE report_id = $1 ORDER BY mail_id', [reportId])).rows
  .map((m) => `${m.kind}:${m.to_moderators ? 'MODERATORS' : m.to_user_id}`);
const eventsOf = async (pool, reportId) => (await pool.query('SELECT kind, actor FROM moderation_events WHERE report_id = $1 ORDER BY event_id', [reportId])).rows.map((e) => `${e.kind}:${e.actor}`);
// ¿Lo oye un visitante por la puerta PROFILE? (los hechos y la regla de verdad, sin retirada aplicada aquí: eso es S3).
async function audible(m, o, beatId, viewerId) {
  return m.libraryTx.read(o.userId, async ({ client }) => {
    const facts = await m.doorStore.loadFacts(client, { ownerId: o.userId, beatId, viewerId });
    return decideAccess({ viewerId, beat: facts.beat, doors: facts.doors, kinds: facts.kinds, purpose: 'LISTEN', now: new Date() }).allowed;
  });
}

test('S6 report: sesión con correo verificado, objetivo visible, instantánea, auditoría y avisos; idempotente y sin duplicar la OPEN', () => withDb(async (pool) => {
  const m = modules(pool);
  const o = await owner(pool);
  const unverified = await account(pool, { verified: false });
  await rejects(m.mod.report({ reporterId: unverified, idempotencyKey: key(), target: beatTarget(o), reason: 'SPAM' }), 'EMAIL_NOT_VERIFIED', 403);
  assert.equal(await count(pool, 'moderation_reports'), 0, 'sin correo verificado no se escribe nada');

  const reporter = await account(pool);
  const k1 = key();
  const body = { target: beatTarget(o), reason: 'COPYRIGHT', details: '  It is my beat.  ', evidence: [{ url: 'https://example.com/original', note: 'release' }], sworn: true };
  const first = await m.mod.report({ reporterId: reporter, idempotencyKey: k1, ...body });
  assert.match(first.reportId, /^rp-/);
  assert.deepEqual([first.state, first.replay], ['OPEN', false]);
  const row = await reportOf(pool, first.reportId);
  assert.deepEqual([row.target_kind, row.target_owner_id, row.target_id, row.reason, row.details, row.sworn, row.reporter_user_id], ['BEAT', o.userId, 'b000', 'COPYRIGHT', 'It is my beat.', true, reporter]);
  assert.deepEqual(JSON.parse(row.evidence_json), [{ url: 'https://example.com/original', note: 'release' }]);
  assert.deepEqual(JSON.parse(row.snapshot_json), { handle: o.handle, beatId: 'b000', name: 'Beat 0', tags: ['trap', 'dark'], artwork: null });
  assert.deepEqual(await eventsOf(pool, first.reportId), [`REPORTED:USER:${reporter}`]);
  assert.deepEqual(await outbox(pool, first.reportId), [`REPORT_RECEIVED:${reporter}`, 'MODERATOR_ALERT:MODERATORS']);

  // Misma clave y mismo contenido: el mismo resultado sin escribir nada; otro contenido con esa clave: 409.
  assert.deepEqual(await m.mod.report({ reporterId: reporter, idempotencyKey: k1, ...body }), { ...first, replay: true });
  await rejects(m.mod.report({ reporterId: reporter, idempotencyKey: k1, ...body, details: 'other' }), 'IDEMPOTENCY_MISMATCH', 409);
  // Otra clave, mismo objetivo: la denuncia OPEN existente, sin otra fila ni otro aviso.
  const again = await m.mod.report({ reporterId: reporter, idempotencyKey: key(), target: beatTarget(o), reason: 'SPAM' });
  assert.deepEqual([again.reportId, again.state, again.replay], [first.reportId, 'OPEN', false]);
  assert.equal(await count(pool, 'moderation_reports'), 1);
  assert.equal(await count(pool, 'moderation_mail_outbox'), 2);

  // Nada se oculta solo (D4): ni con declaración jurada ni con varios denunciantes; el beat sigue sonando por el perfil.
  for (let i = 0; i < 3; i++) await m.mod.report({ reporterId: await account(pool), idempotencyKey: key(), ...body });
  assert.equal(await count(pool, 'moderation_reports', "state = 'OPEN'"), 4);
  assert.equal(await count(pool, 'moderation_holds'), 0);
  assert.equal(await audible(m, o, 'b000', null), true);
}));

test('S6 report: solo lo que quien denuncia puede ver; cualquier otra cosa es el mismo 404', () => withDb(async (pool) => {
  const m = modules(pool);
  const o = await owner(pool, { beats: 2, privateBeats: ['b001'] });
  const empty = await owner(pool, { beats: 1, privateBeats: ['b000'] }); // perfil sin nada público (D11)
  const reporter = await account(pool);
  const send = (target, reason = 'OTHER') => m.mod.report({ reporterId: reporter, idempotencyKey: key(), target, reason });
  const privateFolder = await publicFolder(pool, o, 'PRIVATE');
  for (const target of [
    beatTarget(o, 'b001'), // privado por el @
    beatTarget(o, 'nope'),
    { kind: 'BEAT', handle: 'nobody.0000', beatId: 'b000' },
    { kind: 'FOLDER', handle: o.handle, folderId: privateFolder },
    { kind: 'FOLDER', handle: o.handle, folderId: `fo-${crypto.randomUUID()}` },
    { kind: 'PROFILE', handle: empty.handle },
    { kind: 'BEAT', doorToken: crypto.randomBytes(32).toString('base64url'), beatId: 'b001' },
  ]) await rejects(send(target), 'NOT_FOUND', 404);
  assert.equal(await count(pool, 'moderation_reports'), 0);

  // Por el token de su enlace, el beat privado sí; el dueño no se denuncia a sí mismo.
  const token = await linkDoor(pool, o, ['b001']);
  const byLink = await send({ kind: 'BEAT', doorToken: token, beatId: 'b001' });
  assert.equal(JSON.parse((await reportOf(pool, byLink.reportId)).snapshot_json).handle, null);
  await rejects(m.mod.report({ reporterId: o.userId, idempotencyKey: key(), target: beatTarget(o), reason: 'OTHER' }), 'INPUT_INVALID', 400);

  // Carpeta pública y perfil con algo público.
  const folderId = await publicFolder(pool, o);
  const f = await send({ kind: 'FOLDER', handle: o.handle, folderId }, 'SPAM');
  const p = await send({ kind: 'PROFILE', handle: `@${o.handle}` }, 'IMPERSONATION');
  assert.deepEqual([(await reportOf(pool, f.reportId)).target_id, (await reportOf(pool, p.reportId)).target_id], [folderId, o.profileId]);
  assert.deepEqual(JSON.parse((await reportOf(pool, p.reportId)).snapshot_json), { handle: o.handle, profileId: o.profileId, line: 'Producer · Somewhere' });
}));

test('S6 report: 10 al día por cuenta; la 11.ª es 429 con retryAfterMs y no escribe', () => withDb(async (pool) => {
  const m = modules(pool);
  const o = await owner(pool, { beats: 11, privateBeats: [] });
  const reporter = await account(pool);
  for (let i = 0; i < LIMITS.REPORTS_PER_DAY; i++) await m.mod.report({ reporterId: reporter, idempotencyKey: key(), target: beatTarget(o, o.beats[i]), reason: 'SPAM' });
  const k = key();
  await assert.rejects(m.mod.report({ reporterId: reporter, idempotencyKey: k, target: beatTarget(o, o.beats[10]), reason: 'SPAM' }), (e) => {
    assert.deepEqual([e.code, e.status], ['REPORT_RATE_LIMITED', 429]);
    assert.ok(e.detail.retryAfterMs > 23 * 3600_000 && e.detail.retryAfterMs <= 24 * 3600_000, String(e.detail.retryAfterMs));
    return true;
  });
  assert.equal(await count(pool, 'moderation_reports'), 10);
  assert.equal(await count(pool, 'catalog_requests', 'idempotency_key = $1', [k]), 0);
  // Un día después vuelve a poder.
  await pool.query("UPDATE moderation_reports SET created_at = created_at - interval '1 day'");
  await m.mod.report({ reporterId: reporter, idempotencyKey: key(), target: beatTarget(o, o.beats[10]), reason: 'SPAM' });
}));

test('S6 mesa: simulación sin cambios; actuar oculta; mis retiradas sin denunciante; una apelación en 30 días; upheld levanta y RESTORED', () => withDb(async (pool) => {
  const m = modules(pool);
  const o = await owner(pool);
  const reporter = await account(pool);
  const { reportId } = await m.mod.report({ reporterId: reporter, idempotencyKey: key(), target: beatTarget(o), reason: 'COPYRIGHT', sworn: true, details: 'secret details' });
  const who = { moderator: 'purp', note: 'Matches the original release.' };

  const dry = await m.desk.action({ reportId, ...who });
  assert.equal(dry.dryRun, true);
  assert.match(dry.plan.change, /OPEN → ACTIONED/);
  assert.deepEqual([await count(pool, 'moderation_holds'), (await reportOf(pool, reportId)).state, await count(pool, 'moderation_events')], [0, 'OPEN', 1], 'la simulación no escribe');
  await rejects(m.desk.action({ reportId, moderator: 'bad name!', note: 'x', dryRun: false }), 'INPUT_INVALID', 400);

  const done = await m.desk.action({ reportId, ...who, dryRun: false });
  assert.deepEqual([done.result.state, (await reportOf(pool, reportId)).state, (await reportOf(pool, reportId)).decided_by], ['ACTIONED', 'ACTIONED', 'MODERATOR:purp']);
  const holdId = done.result.holdId;
  assert.deepEqual((await pool.query('SELECT target_owner_id, target_kind, target_id, state FROM moderation_holds WHERE hold_id = $1', [holdId])).rows[0], { target_owner_id: o.userId, target_kind: 'BEAT', target_id: 'b000', state: 'ACTIVE' });
  assert.deepEqual(await eventsOf(pool, reportId), [`REPORTED:USER:${reporter}`, 'ACTIONED:MODERATOR:purp', 'HELD:MODERATOR:purp']);
  assert.deepEqual((await outbox(pool, reportId)).slice(2), [`REPORT_DECIDED:${reporter}`, `OWNER_DECISION:${o.userId}`]);
  await rejects(m.desk.action({ reportId, ...who, dryRun: false }), 'REPORT_STATE_CONFLICT', 409);

  // El dueño ve su retirada (motivo, fecha y plazo de apelación) y nada de quien denunció.
  const mine = await m.mod.mine({ userId: o.userId });
  assert.equal(mine.holds.length, 1);
  const h = mine.holds[0];
  assert.deepEqual([h.holdId, h.targetKind, h.targetId, h.reason, h.reportId, h.appeal], [holdId, 'BEAT', 'b000', 'COPYRIGHT', reportId, null]);
  assert.equal(new Date(h.appealUntil) - new Date(h.since) > 29 * 86400_000, true);
  assert.doesNotMatch(JSON.stringify(mine), new RegExp(`${reporter}|secret details|fake\\.invalid`));
  assert.deepEqual(await m.mod.mine({ userId: reporter }), { holds: [] });

  // Apelación: solo el dueño, una vez.
  await rejects(m.mod.appeal({ userId: reporter, idempotencyKey: key(), reportId, statement: 'not mine' }), 'NOT_FOUND', 404);
  const k = key();
  const ap = await m.mod.appeal({ userId: o.userId, idempotencyKey: k, reportId, statement: 'I made it in 2025.', evidence: [{ url: 'https://example.com/session' }] });
  assert.deepEqual([ap.state, ap.replay], ['OPEN', false]);
  assert.deepEqual(await m.mod.appeal({ userId: o.userId, idempotencyKey: k, reportId, statement: 'I made it in 2025.', evidence: [{ url: 'https://example.com/session' }] }), { ...ap, replay: true });
  await rejects(m.mod.appeal({ userId: o.userId, idempotencyKey: key(), reportId, statement: 'again' }), 'APPEAL_EXISTS', 409);
  assert.deepEqual((await m.mod.mine({ userId: o.userId })).holds[0].appeal, { appealId: ap.appealId, state: 'OPEN' });
  assert.deepEqual((await outbox(pool, reportId)).slice(4), [`APPEAL_RECEIVED:${o.userId}`, 'MODERATOR_ALERT:MODERATORS']);

  const listed = await m.desk.list();
  assert.deepEqual(listed.openAppeals.map((a) => a.appealId), [ap.appealId]);
  assert.deepEqual((await m.desk.list({ state: 'ACTIONED' })).reports.map((r) => r.reportId), [reportId]);

  const upheld = await m.desk.decideAppeal({ appealId: ap.appealId, decision: 'upheld', ...who, dryRun: false });
  assert.deepEqual([upheld.result.state, upheld.result.liftedHoldId], ['UPHELD', holdId]);
  assert.equal((await reportOf(pool, reportId)).state, 'RESTORED');
  assert.equal((await pool.query('SELECT state, lifted_reason FROM moderation_holds WHERE hold_id = $1', [holdId])).rows[0].state, 'LIFTED');
  assert.deepEqual(await m.mod.mine({ userId: o.userId }), { holds: [] });
  const shown = await m.desk.show({ reportId });
  assert.deepEqual(shown.events.map((e) => e.kind), ['REPORTED', 'ACTIONED', 'HELD', 'APPEALED', 'APPEAL_UPHELD', 'LIFTED']);
  assert.equal(shown.appeal.state, 'UPHELD');
  assert.equal((await outbox(pool, reportId)).at(-1), `APPEAL_DECIDED:${o.userId}`);
}));

test('S6 mesa: desestimar, apelación rechazada y fuera de plazo, levantar a mano', () => withDb(async (pool) => {
  const m = modules(pool);
  const o = await owner(pool, { beats: 4, privateBeats: [] });
  const reporter = await account(pool);
  const report = async (beatId) => (await m.mod.report({ reporterId: reporter, idempotencyKey: key(), target: beatTarget(o, beatId), reason: 'SPAM' })).reportId;
  const who = { moderator: 'purp', note: 'checked' };

  const r1 = await report('b000');
  await m.desk.dismiss({ reportId: r1, ...who, dryRun: false });
  assert.equal((await reportOf(pool, r1)).state, 'DISMISSED');
  assert.equal(await count(pool, 'moderation_holds'), 0);
  assert.deepEqual((await outbox(pool, r1)).at(-1), `REPORT_DECIDED:${reporter}`);
  await rejects(m.mod.appeal({ userId: o.userId, idempotencyKey: key(), reportId: r1, statement: 'x' }), 'NOT_FOUND', 404);

  const r2 = await report('b001');
  const hold2 = (await m.desk.action({ reportId: r2, ...who, dryRun: false })).result.holdId;
  const ap = await m.mod.appeal({ userId: o.userId, idempotencyKey: key(), reportId: r2, statement: 'please' });
  await m.desk.decideAppeal({ appealId: ap.appealId, decision: 'rejected', ...who, dryRun: false });
  assert.deepEqual([(await reportOf(pool, r2)).state, (await pool.query('SELECT state FROM moderation_holds WHERE hold_id = $1', [hold2])).rows[0].state], ['ACTIONED', 'ACTIVE']);
  await rejects(m.desk.decideAppeal({ appealId: ap.appealId, decision: 'upheld', ...who, dryRun: false }), 'APPEAL_STATE_CONFLICT', 409);

  const r3 = await report('b002');
  await m.desk.action({ reportId: r3, ...who, dryRun: false });
  await pool.query("UPDATE moderation_reports SET decided_at = now() - interval '31 days' WHERE report_id = $1", [r3]);
  await rejects(m.mod.appeal({ userId: o.userId, idempotencyKey: key(), reportId: r3, statement: 'late' }), 'APPEAL_WINDOW_CLOSED', 409);

  const lifted = await m.desk.lift({ holdId: hold2, moderator: 'purp', reason: 'Owner showed a licence.', dryRun: false });
  assert.equal(lifted.result.state, 'LIFTED');
  await rejects(m.desk.lift({ holdId: hold2, moderator: 'purp', reason: 'again', dryRun: false }), 'HOLD_STATE_CONFLICT', 409);
  assert.deepEqual((await m.mod.mine({ userId: o.userId })).holds.map((h) => h.targetId), ['b002']);
  // Con la retirada levantada ya no hay nada que apelar.
  const r4 = await report('b003');
  await m.desk.action({ reportId: r4, ...who, dryRun: false });
  const hold4 = (await m.mod.mine({ userId: o.userId })).holds.find((h) => h.reportId === r4).holdId;
  await m.desk.lift({ holdId: hold4, moderator: 'purp', reason: 'mistake', dryRun: false });
  await rejects(m.mod.appeal({ userId: o.userId, idempotencyKey: key(), reportId: r4, statement: 'x' }), 'NOT_FOUND', 404);
}));

test('S6 CLI: sin --apply no cambia nada; --apply sin confirmar tampoco; con el id escrito aplica', () => withDb(async (pool) => {
  const m = modules(pool);
  const o = await owner(pool);
  const { reportId } = await m.mod.report({ reporterId: await account(pool), idempotencyKey: key(), target: beatTarget(o), reason: 'SPAM' });
  let answer = false; const asked = [];
  const cli = createModerationCli({ pool, confirm: async (x) => { asked.push(x.target); return answer; } });

  const dry = await cli.run(['action', reportId, '--note', 'spam', '--moderator', 'purp']);
  assert.equal(dry.result.mode, 'dry-run');
  await assert.rejects(cli.run(['action', reportId, '--note', 'spam', '--moderator', 'purp', '--apply']), (e) => cli.describeError(e).code === 'NOT_CONFIRMED');
  assert.deepEqual([(await reportOf(pool, reportId)).state, await count(pool, 'moderation_holds')], ['OPEN', 0]);
  await assert.rejects(cli.run(['action', reportId, '--note', 'spam', '--apply']), (e) => cli.describeError(e).exit_code === 2);

  answer = true;
  const applied = await cli.run(['action', reportId, '--note', 'spam', '--moderator', 'purp', '--apply']);
  assert.deepEqual([applied.result.mode, applied.result.result.state, asked], ['apply', 'ACTIONED', [reportId, reportId]]);
  assert.equal((await cli.run(['list', '--state', 'ACTIONED'])).result.reports[0].reportId, reportId);
  assert.equal((await cli.run(['show', reportId])).result.report.state, 'ACTIONED');
}));

test('S6 correo: dirección verificada al enviar, moderación por config, SKIPPED sin destino, reintento y FAILED tras el máximo', () => withDb(async (pool) => {
  const m = modules(pool);
  const o = await owner(pool);
  const reporter = await account(pool);
  const { reportId } = await m.mod.report({ reporterId: reporter, idempotencyKey: key(), target: beatTarget(o), reason: 'SPAM' });
  const sent = [];
  let failing = false;
  const send = async (msg) => { if (failing) throw new Error('provider down'); sent.push(msg); };
  const mailer = createModerationMail({ pool, send, alertTo: 'mod@fake.invalid' });

  assert.deepEqual((await mailer.deliverOnce()).outcome, 'SENT');
  assert.deepEqual((await mailer.deliverOnce()).outcome, 'SENT');
  assert.equal(await mailer.deliverOnce(), null);
  assert.deepEqual(sent.map((s) => [s.kind, s.to]), [['moderation_report_received', `${reporter}@fake.invalid`], ['moderation_alert', 'mod@fake.invalid']]);
  assert.match(sent[0].idempotency_key, /^moderation-[0-9]+$/);
  assert.equal(await count(pool, 'moderation_mail_outbox', "state = 'SENT' AND sent_at IS NOT NULL AND claim_id IS NULL"), 2);

  // El dueño sin correo verificado y la moderación sin dirección: SKIPPED (el aviso del dueño sigue en la app).
  await pool.query('DELETE FROM user_email_verifications WHERE user_id = $1', [o.userId]);
  await m.desk.action({ reportId, moderator: 'purp', note: 'x', dryRun: false });
  const silent = createModerationMail({ pool, send, alertTo: '' });
  const outcomes = [await silent.deliverOnce(), await silent.deliverOnce()].map((x) => `${x.kind}:${x.outcome}`);
  assert.deepEqual(outcomes, ['REPORT_DECIDED:SENT', 'OWNER_DECISION:SKIPPED']);
  await m.mod.report({ reporterId: await account(pool), idempotencyKey: key(), target: beatTarget(o, 'b002'), reason: 'SPAM' });
  await silent.deliverOnce();
  assert.equal((await silent.deliverOnce()).outcome, 'SKIPPED', 'MODERATOR_ALERT sin BEATGALER_MODERATION_ALERT_TO');

  // Fallo del proveedor: la fila espera (claim_until) y vuelve; tras MAX_ATTEMPTS, FAILED.
  await m.mod.report({ reporterId: await account(pool), idempotencyKey: key(), target: beatTarget(o, 'b002'), reason: 'OTHER' });
  failing = true;
  assert.equal((await mailer.deliverOnce()).outcome, 'RETRY');
  assert.equal((await pool.query("SELECT claim_until > now() AS waiting FROM moderation_mail_outbox WHERE state = 'SENDING'")).rows[0].waiting, true);
  assert.equal((await mailer.deliverOnce()).kind, 'MODERATOR_ALERT', 'la fila en espera no se reclama antes de tiempo');
  for (let i = 2; i <= MAX_ATTEMPTS; i++) {
    await pool.query("UPDATE moderation_mail_outbox SET claim_until = now() - interval '1 second' WHERE state = 'SENDING'");
    const r = await mailer.deliverOnce(); // la más antigua primero
    assert.deepEqual([r.kind, r.outcome], ['REPORT_RECEIVED', i === MAX_ATTEMPTS ? 'FAILED' : 'RETRY']);
  }
  assert.equal(await count(pool, 'moderation_mail_outbox', "kind = 'REPORT_RECEIVED' AND state = 'FAILED' AND attempts = $1", [MAX_ATTEMPTS]), 1);
}));
