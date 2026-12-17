'use strict';
// Ola 4 · S6/S7 sin base de datos (`node scripts/catalog-check.cjs unit`): las entradas inválidas se rechazan antes de tocar PostgreSQL, la CLI
// de moderación no aplica nada sin --apply y confirmación, y las plantillas de los avisos no llevan datos de la otra parte.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createModeration, createModerationDesk } = require('../../catalog/moderation.js');
const { createProfileImages } = require('../../catalog/profile-images.js');
const { cipherSizeOf } = require('../../catalog/file-keys.js');
const { createModerationCli } = require('../../operator/moderation-cli.js');
const { TEMPLATE_OF } = require('../../moderation-mail.js');
const { renderAccountEmail } = require('../../account-email-ses.js');

// Una base que no se puede tocar: cualquier consulta hace fallar la prueba.
const untouchable = () => { const fail = () => { throw new Error('PostgreSQL touched'); }; return { connect: fail, query: fail }; };
const invalid = (reason) => (e) => { assert.equal(e.code, 'INPUT_INVALID', e.message); if (reason) assert.equal(e.detail.reason, reason); return true; };

test('report y appeal rechazan la entrada antes de tocar PostgreSQL', async () => {
  const mod = createModeration({ pool: untouchable(), libraryTx: { read: () => assert.fail('read') }, profiles: { resolveHandle: () => assert.fail('resolve') }, doorStore: { loadFacts: () => assert.fail('facts') } });
  const ok = { reporterId: 'u1', idempotencyKey: 'k1', target: { kind: 'BEAT', handle: 'someone', beatId: 'b1' }, reason: 'SPAM' };
  const cases = [
    [{ idempotencyKey: 'bad key!' }, 'IDEMPOTENCY_KEY'],
    [{ target: { kind: 'TRACK', handle: 'x', beatId: 'b' } }, 'TARGET_KIND'],
    [{ target: { kind: 'BEAT', beatId: 'b' } }, 'TARGET_VIA'],
    [{ target: { kind: 'BEAT', handle: 'x', doorToken: 'y'.repeat(20), beatId: 'b' } }, 'TARGET_VIA'],
    [{ target: { kind: 'FOLDER', doorToken: 'y'.repeat(20), folderId: `fo-${crypto.randomUUID()}` } }, 'TARGET_DOOR_TOKEN'],
    [{ target: { kind: 'BEAT', doorToken: 'short', beatId: 'b' } }, 'TARGET_DOOR_TOKEN'],
    [{ target: { kind: 'BEAT', handle: 'x' } }, 'TARGET_BEAT'],
    [{ target: { kind: 'FOLDER', handle: 'x', folderId: 'f1' } }, 'TARGET_FOLDER'],
    [{ reason: 'BORING' }, 'REASON'],
    [{ details: 'x'.repeat(2001) }, 'DETAILS'],
    [{ evidence: [{ url: 'http://example.com/a' }] }, 'EVIDENCE_URL'],
    [{ evidence: [{ url: 'https://user:pw@example.com/a' }] }, 'EVIDENCE_URL'],
    [{ evidence: [{ url: 'javascript:alert(1)' }] }, 'EVIDENCE_URL'],
    [{ evidence: Array.from({ length: 6 }, (_, i) => ({ url: `https://example.com/${i}` })) }, 'EVIDENCE'],
    [{ evidence: [{ url: 'https://example.com/a', note: 'n'.repeat(201) }] }, 'EVIDENCE_NOTE'],
    [{ sworn: 'yes' }, 'SWORN'],
    [{ reason: 'COPYRIGHT', sworn: false }, 'SWORN_REQUIRED'],
  ];
  for (const [patch, reason] of cases) await assert.rejects(mod.report({ ...ok, ...patch }), invalid(reason), reason);
  await assert.rejects(mod.report({ ...ok, reporterId: '' }), (e) => e.code === 'CATALOG_TENANT_REQUIRED');
  const ap = { userId: 'u1', idempotencyKey: 'k2', reportId: `rp-${crypto.randomUUID()}`, statement: 'mine' };
  await assert.rejects(mod.appeal({ ...ap, reportId: 'rp-1' }), invalid('REPORT_ID'));
  await assert.rejects(mod.appeal({ ...ap, statement: '   ' }), invalid('STATEMENT'));
  await assert.rejects(mod.appeal({ ...ap, evidence: [{ url: 'ftp://x' }] }), invalid('EVIDENCE_URL'));
});

test('la mesa del operador exige moderador, nota y una decisión válida antes de tocar PostgreSQL', async () => {
  const desk = createModerationDesk({ pool: untouchable() });
  const reportId = `rp-${crypto.randomUUID()}`;
  await assert.rejects(desk.action({ reportId, note: 'x' }), invalid('MODERATOR'));
  await assert.rejects(desk.action({ reportId, moderator: 'a b', note: 'x' }), invalid('MODERATOR'));
  await assert.rejects(desk.dismiss({ reportId, moderator: 'purp', note: ' ' }), invalid('NOTE'));
  await assert.rejects(desk.lift({ holdId: 'mh-1', moderator: 'purp', reason: 'r' }), invalid('HOLD_ID'));
  await assert.rejects(desk.decideAppeal({ appealId: `ma-${crypto.randomUUID()}`, decision: 'maybe', moderator: 'purp', note: 'x' }), invalid('DECISION'));
  await assert.rejects(desk.list({ state: 'WHATEVER' }), invalid('STATE'));
});

test('la CLI simula por defecto y solo aplica con --apply y el id confirmado', async () => {
  const calls = [];
  const fakeDesk = { action: async (a) => { calls.push(a.dryRun); return a.dryRun ? { dryRun: true, plan: { change: 'OPEN → ACTIONED' } } : { dryRun: false, result: { state: 'ACTIONED' } }; } };
  let answer = false;
  const cli = createModerationCli({ pool: {}, confirm: async () => answer, createDesk: () => fakeDesk });
  const id = `rp-${crypto.randomUUID()}`;
  const dry = await cli.run(['action', id, '--note', 'n', '--moderator', 'purp']);
  assert.deepEqual([dry.result.mode, calls], ['dry-run', [true]]);
  await assert.rejects(cli.run(['action', id, '--note', 'n', '--moderator', 'purp', '--apply']), (e) => cli.describeError(e).code === 'NOT_CONFIRMED');
  assert.deepEqual(calls, [true, true], 'sin confirmación no hay llamada que aplique');
  for (const argv of [['action', id, '--note', 'n'], ['action', '--note', 'n', '--moderator', 'p'], ['action', id, '--moderator', 'p'], ['nope'], []]) {
    await assert.rejects(cli.run(argv), (e) => cli.describeError(e).exit_code === 2, argv.join(' '));
  }
  answer = true;
  const applied = await cli.run(['action', id, '--note', 'n', '--moderator', 'purp', '--apply']);
  assert.deepEqual([applied.result.mode, applied.result.result.state, calls.slice(-2)], ['apply', 'ACTIONED', [true, false]]);
});

test('cada aviso tiene plantilla y no lleva token, datos de la otra parte ni dirección', () => {
  for (const [kind, template] of Object.entries(TEMPLATE_OF)) {
    const out = renderAccountEmail(template);
    assert.ok(out.subject.startsWith('BeatGaler: '), kind);
    assert.doesNotMatch(`${out.text}${out.html}`, /@|Telegram|undefined/, kind);
  }
  assert.match(renderAccountEmail(TEMPLATE_OF.OWNER_DECISION).text, /appeal within 30 days/);
});

test('la foto rechaza la entrada antes de tocar PostgreSQL y el acceso público sin @ resoluble es 404', async () => {
  const images = createProfileImages({ pool: untouchable(), authority: { requireLibraryForMutation() {}, availability: async () => {} }, gateway: { verifyMessage: () => assert.fail('verify') }, drawers: null, fileKeys: null, profiles: { resolveHandle: async () => null } });
  const k = { keyId: crypto.randomUUID(), key: crypto.randomBytes(32).toString('base64url') };
  const ok = { userId: 'u1', era: '1', epoch: '1', plainSize: 1000, sizeBytes: cipherSizeOf(1000), sha256: 'a'.repeat(64), ...k };
  for (const [patch, reason] of [[{ plainSize: 1024 * 1024 + 1, sizeBytes: cipherSizeOf(1024 * 1024 + 1) }, 'PLAIN_SIZE'], [{ sizeBytes: 1000 }, 'CIPHER_SIZE'], [{ keyId: 'x' }, 'KEY_ID'], [{ key: 'x' }, 'KEY_BYTES']]) {
    await assert.rejects(images.begin({ ...ok, ...patch }), invalid(reason), reason);
  }
  await assert.rejects(images.begin(ok), (e) => e.code === 'DRAWERS_NOT_READY' && e.status === 503, 'sin cajones no hay ticket');
  await assert.rejects(images.publish({ ...ok, imageId: 'pi-x', receipt: { messageId: 1 } }), invalid('IMAGE_ID'));
  await assert.rejects(images.cancel({ ...ok, imageId: 'nope' }), invalid('IMAGE_ID'));
  await assert.rejects(images.publicAccess({ handle: 'someone' }), (e) => e.code === 'FILE_KEY_UNAVAILABLE' && e.status === 503, 'sin anillo de claves');
  const keyed = createProfileImages({ pool: untouchable(), authority: { requireLibraryForMutation() {} }, fileKeys: { unwrapFileKey: () => assert.fail('unwrap') }, profiles: { resolveHandle: async () => null } });
  for (const handle of ['someone', '', 'x'.repeat(65), null]) await assert.rejects(keyed.publicAccess({ handle }), (e) => e.code === 'NOT_FOUND' && e.status === 404, String(handle));
});
