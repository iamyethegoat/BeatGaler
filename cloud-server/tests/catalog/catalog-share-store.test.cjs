'use strict';
// Ola 3 · S2 — órdenes del dueño sobre packs y enlaces sin base de datos: lo que se rechaza antes de abrir la transacción y lo que exige el
// constructor. La semántica SQL (límites del plan, idempotencia, versión, rutas, selección, resumen) se prueba contra PostgreSQL en
// catalog-share-store.integration.cjs (CI).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createShareStore } = require('../../catalog/share-store.js');
const { doorCommands, DOOR_BEATS_MAX } = require('../../catalog/door-store.js');
const { createDoorTokens } = require('../../catalog/door-tokens.js');
const { selectedBeatIdsInTx } = require('../../catalog/commands.js');
const { catalogLimits } = require('../../access-runtime.js');
const { testKeyring } = require('../helpers/catalog-file-keys.cjs');

const noTx = { read: () => assert.fail('no read expected'), mutate: () => assert.fail('validation must reject before opening a transaction') };
const DOOR = 'door-0b5c6a52-8a43-4f39-9d55-2f0a6f3c1e01';
const store = () => createShareStore({ libraryTx: noTx, doorCommands: doorCommands(noTx), tokens: createDoorTokens({ keyring: testKeyring() }),
  resolveAccess: async () => catalogLimits(null), selections: selectedBeatIdsInTx });
const h = { userId: 'u1', era: '1', epoch: '1', idempotencyKey: 'k-1' };
const rejects = (p, code, reason, label) => assert.rejects(p, (e) => {
  assert.deepEqual([e.code, e.detail && e.detail.reason], [code, reason], label);
  return true;
});

test('createPack: título, origen de los beats, descargas y caducidad se validan antes de la transacción', async () => {
  const s = store();
  const ok = { ...h, title: 'Quick Pack', beatIds: ['b1'], allowDownloads: false, expires: '7d' };
  const cases = [
    [{ title: '' }, 'TITLE'], [{ title: '   ' }, 'TITLE'], [{ title: 'x'.repeat(81) }, 'TITLE'], [{ title: 'a\nb' }, 'TITLE'], [{ title: 'a\u0085b' }, 'TITLE'], [{ title: 7 }, 'TITLE'],
    [{ beatIds: undefined }, 'SOURCE'], [{ selection: { selectionId: 's', selectionVersion: '1' } }, 'SOURCE'], [{ beatIds: undefined, selection: { selectionId: 's' } }, 'SOURCE'],
    [{ beatIds: [] }, 'BEAT_IDS'], [{ beatIds: ['b1', 'b1'] }, 'BEAT_IDS'], [{ beatIds: [''] }, 'BEAT_IDS'], [{ beatIds: 'b1' }, 'BEAT_IDS'],
    [{ beatIds: Array.from({ length: DOOR_BEATS_MAX + 1 }, (_, i) => `b${i}`) }, 'BEAT_IDS'],
    [{ allowDownloads: 'yes' }, 'ALLOW_DOWNLOADS'], [{ allowDownloads: undefined }, 'ALLOW_DOWNLOADS'],
    [{ expires: '1d' }, 'EXPIRES'], [{ expires: undefined }, 'EXPIRES'], [{ expires: 'constructor' }, 'EXPIRES'],
  ];
  for (const [over, reason] of cases) await rejects(s.createPack({ ...ok, ...over }), 'INPUT_INVALID', reason, JSON.stringify(over).slice(0, 80));
  await rejects(s.createPack({ ...ok, idempotencyKey: 'bad key' }), 'INPUT_INVALID', 'IDEMPOTENCY_KEY');
  // 80 caracteres (no unidades UTF-16) y espacios de los extremos fuera
  await assert.rejects(s.createPack({ ...ok, title: ` ${'🎵'.repeat(80)} ` }), /must reject before opening a transaction/);
});

test('cambios de un pack o enlace: 404 para un id que no es de puerta, 428 sin If-Match, 400 sin nada que cambiar o con tipos malos', async () => {
  const s = store();
  const change = { ...h, packId: DOOR, expectedVersion: '1' };
  for (const call of [() => s.updatePack({ ...change, packId: 'p-1', title: 'x' }), () => s.getPack({ userId: 'u1', packId: '../x' }),
    () => s.addPackBeats({ ...change, packId: 'door-1', beatIds: ['b1'] }), () => s.deletePack({ ...change, packId: undefined }),
    () => s.updateLink({ ...h, linkId: 'l-1', expectedVersion: '1', linkOn: true })]) {
    await rejects(call(), 'NOT_FOUND', undefined);
  }
  for (const call of [() => s.updatePack({ ...change, expectedVersion: undefined, title: 'x' }), () => s.addPackBeats({ ...change, expectedVersion: undefined, beatIds: ['b1'] }),
    () => s.removePackBeats({ ...change, expectedVersion: undefined, beatIds: ['b1'] }), () => s.deletePack({ ...change, expectedVersion: undefined }),
    () => s.updateLink({ ...h, linkId: DOOR, linkOn: false })]) {
    await assert.rejects(call(), (e) => e.code === 'PRECONDITION_REQUIRED' && e.status === 428);
  }
  await rejects(s.updatePack({ ...change, expectedVersion: 'W/"1"', title: 'x' }), 'INPUT_INVALID', 'EXPECTED_VERSION');
  await rejects(s.updatePack(change), 'INPUT_INVALID', 'PATCH_EMPTY');
  await rejects(s.updatePack({ ...change, linkOn: 'on' }), 'INPUT_INVALID', 'LINK_ON');
  await rejects(s.updatePack({ ...change, title: '' }), 'INPUT_INVALID', 'TITLE');
  await rejects(s.addPackBeats({ ...change, beatIds: [] }), 'INPUT_INVALID', 'BEAT_IDS');
  await rejects(s.removePackBeats({ ...change, beatIds: [42] }), 'INPUT_INVALID', 'BEAT_IDS');
  await rejects(s.updateLink({ ...h, linkId: DOOR, expectedVersion: '1' }), 'INPUT_INVALID', 'PATCH_EMPTY');
  await rejects(s.updateLink({ ...h, linkId: DOOR, expectedVersion: '1', allowDownload: 1 }), 'INPUT_INVALID', 'ALLOW_DOWNLOAD');
  await rejects(s.linkForBeat({ ...h, beatId: '' }), 'INPUT_INVALID', 'BEAT_ID');
  await rejects(s.linkForBeat({ ...h, beatId: 'b1', allowDownload: 'true' }), 'INPUT_INVALID', 'ALLOW_DOWNLOAD');
});

test('el constructor exige transacción, piezas de puertas, tokens, límites del plan y la selección', () => {
  const full = { libraryTx: noTx, doorCommands: doorCommands(noTx), tokens: createDoorTokens({ keyring: testKeyring() }), resolveAccess: async () => ({}), selections: selectedBeatIdsInTx };
  for (const [missing, re] of [['libraryTx', /library transaction/], ['doorCommands', /doorCommands/], ['tokens', /door tokens/], ['resolveAccess', /resolveAccess/], ['selections', /selectedBeatIdsInTx/]]) {
    assert.throws(() => createShareStore({ ...full, [missing]: undefined }), re, missing);
  }
});

test('límites del plan: free 3×20, Producer 20×100, Studio 50×500; sin cuota, los de Studio', () => {
  const { PLAN_DEFINITIONS } = require('../../plan-definitions.js');
  const limits = (id) => { const { maxPacks, maxPackBeats } = catalogLimits({ quotas: PLAN_DEFINITIONS[id].quotas }); return [maxPacks, maxPackBeats]; };
  assert.deepEqual([limits('free'), limits('paid_entry'), limits('highest_paid')], [[3, 20], [20, 100], [50, 500]]);
  assert.deepEqual([catalogLimits(null).maxPacks, catalogLimits({ quotas: { max_quick_packs: null } }).maxPackBeats], [50, 500]);
});
