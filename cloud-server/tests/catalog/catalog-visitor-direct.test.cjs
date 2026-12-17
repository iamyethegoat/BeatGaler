'use strict';
// Ola 3 · S4 — visitor-direct.js sin PostgreSQL: drawers es un doble con papel VISITOR y la frontera de autorización temporal es la real
// (transformSession con la autorización del bot y el bloque de vinculación simulados). El comportamiento SQL de los arriendos de visitante
// (bots VISITOR, topes, relevo, flood) se prueba en catalog-visitor-leases.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createVisitorDirect, FLOOD_MIN_MS, FLOOD_QUORUM_MS } = require('../../catalog/visitor-direct.js');
const { CatalogQueryError } = require('../../catalog/cursor.js');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const VISITOR = sha('visitor-1');
const OWNER = { userId: `vs-${VISITOR.slice(0, 32)}`, webSessionHash: VISITOR };
const DOOR = 'door-00000000-0000-4000-8000-000000000001';
const ORIGIN = sha('origin-1');
const SID = 'ds-00000000-0000-4000-8000-000000000001';
const T = 1_800_000_000;

function harness({ eligible = true } = {}) {
  const { transformSession } = require('../../productive-temp-auth-boundary.js');
  const calls = []; const sourced = []; const clock = { ms: T * 1000 };
  const lease = (over = {}) => ({ sessionId: SID, userId: OWNER.userId, botId: 'Bot90', familyId: 'A', status: 'RESERVED', replaces: null, ...over });
  const leases = new Map([[SID, lease()]]);
  const drawers = {
    principal: 'VISITOR',
    async reserveLease(a) { calls.push(['reserve', a]); return lease(); },
    async renewLease(a) { calls.push(['renew', a]); return eligible ? { lease: lease({ status: 'ACTIVE' }) } : { handover: lease({ sessionId: 'ds-00000000-0000-4000-8000-000000000002', botId: 'Bot91', replaces: a.sessionId }) }; },
    async bindLease(a) { calls.push(['bind', a]); return lease({ status: 'ACTIVE' }); },
    async releaseLease(a) { calls.push(['release', a]); return { released: true }; },
    async liveDrawers() { return [{ chatId: '-1009000000001', writable: false }, { chatId: '-1009000000002', writable: false }]; },
    async prewarmCandidates(n) { calls.push(['candidates', n]); return ['Bot90', 'Bot91'].slice(0, n); },
    async liveLease(a) {
      calls.push(['liveLease', a]);
      const l = leases.get(a.sessionId);
      if (!l || a.userId !== OWNER.userId || a.webSessionHash !== VISITOR) throw new CatalogQueryError('SESSION_LEASE_INVALID', 409, 'no lease', { reason: 'UNKNOWN' });
      return l;
    },
    async markFlood(a) { calls.push(['flood', a]); return { marked: true, retryAfterMs: a.retryAfterMs }; },
  };
  const v = createVisitorDirect({ drawers, now: () => new Date(clock.ms),
    sessionSource: async (a) => { sourced.push(a); return { ok: true, mode: 'catalog-v1-direct', session_id: a.sessionId, transport_id: a.botId, transport_user_id: '90', chat_id: '-1009999999999', resolver_chat_id: null,
      bot_token: '123456789:SECRET-TOKEN-SECRET-TOKEN-SECRET-TOKEN', telegram_api_id: 1, telegram_api_hash: 'SECRET-HASH', generation: 1, credential_version: 1, heartbeat_interval_ms: 1, heartbeat_timeout_ms: 2, token_rotation_enabled: false, lease_state: 'ACTIVE' }; },
    bindBuilder: (session, metadata) => transformSession(session, metadata, {
      authorizePermanent: async (s) => ({ dcId: s.transport_id === 'Bot90' ? 2 : 4, apiId: 1, authorizedBotId: s.transport_id === 'Bot90' ? '90' : '91' }),
      buildBindingEnvelope: async () => ({ perm_auth_key_id: { low: 1, high: 2, unsigned: false }, encrypted_message: 'AA==' }) }) });
  return { v, calls, sourced, clock, leases, lease };
}
const noSecrets = (body) => { const blob = JSON.stringify(body); for (const s of ['SECRET-TOKEN', 'SECRET-HASH', 'bot_token', 'api_hash', 'chat_id', 'resolver_chat_id']) assert.ok(!blob.includes(s), `la sesión no debe contener ${s}`); };

test('visitor-direct: solo acepta cajones VISITOR y un transporte completo', () => {
  const ok = { principal: 'VISITOR' }; const fn = async () => {};
  assert.throws(() => createVisitorDirect({ drawers: { principal: 'USER' }, sessionSource: fn, bindBuilder: fn }), /VISITOR drawers/, 'unos cajones de cuenta darían bots TRANSPORT');
  assert.throws(() => createVisitorDirect({ sessionSource: fn, bindBuilder: fn }), /VISITOR drawers/);
  assert.throws(() => createVisitorDirect({ drawers: ok, bindBuilder: fn }), /sessionSource/);
});

test('visitor-direct: reserva con puerta y origen, renueva, vincula y releva; Bootstrap sin catálogo, sin cajones escribibles y nunca bot_token', async () => {
  const { v, calls, sourced } = harness();
  const boot = await v.reserve({ visitorHash: VISITOR, doorId: DOOR, originHash: ORIGIN });
  noSecrets(boot);
  assert.deepEqual([boot.session_id, boot.transport_id, boot.lease_state, boot.temp_auth_required, boot.temp_auth.expected_bot_id, boot.protocol], [SID, 'Bot90', 'RESERVED', true, '90', 'catalog-v1-direct']);
  assert.equal(boot.catalog, undefined, 'un visitante no recibe la era ni la época del catálogo');
  assert.ok(boot.drawers.length === 2 && boot.drawers.every((d) => d.writable === false));
  assert.deepEqual(calls[0], ['reserve', { ...OWNER, warmBotIds: [], doorId: DOOR, originHash: ORIGIN }], 'usuario vs- + 32 hex y la sesión web es el hash del visitante');
  assert.deepEqual(sourced[0], { botId: 'Bot90', sessionId: SID });
  const same = await v.session({ visitorHash: VISITOR, sessionId: SID });
  assert.deepEqual([same.session_id, same.lease_state, same.handover], [SID, 'ACTIVE', undefined]);
  assert.deepEqual(calls.at(-1), ['renew', { ...OWNER, sessionId: SID }]);
  const bound = await v.session({ visitorHash: VISITOR, sessionId: SID, tempAuthMetadata: { expiresAt: T + 600 } });
  noSecrets(bound);
  assert.deepEqual([bound.temp_auth_required, bound.lease_state, Boolean(bound.temp_auth.binding)], [false, 'ACTIVE', true]);
  assert.deepEqual(calls.at(-1), ['bind', { ...OWNER, sessionId: SID, expiresAt: new Date((T + 600) * 1000), rebind: false }]);
  await v.session({ visitorHash: VISITOR, sessionId: SID, tempAuthMetadata: { expiresAt: T + 600 }, rebind: true });
  assert.equal(calls.at(-1)[1].rebind, true);
  for (const exp of [T + 30, T + 901]) await assert.rejects(v.session({ visitorHash: VISITOR, sessionId: SID, tempAuthMetadata: { expiresAt: exp } }), (e) => e.code === 'INPUT_INVALID', String(exp));
  await assert.rejects(v.session({ visitorHash: VISITOR, tempAuthMetadata: { expiresAt: T + 600 } }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'SESSION_ID', 'vincular exige un arriendo');
  await assert.rejects(v.reserve({ visitorHash: 'X'.repeat(64), doorId: DOOR, originHash: ORIGIN }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'VISITOR');
  await v.reserve({ visitorHash: VISITOR, doorId: DOOR, originHash: ORIGIN });
  assert.deepEqual(calls.filter((c) => c[0] === 'reserve').at(-1)[1].warmBotIds, ['Bot90'], 'a igual carga, un bot ya autorizado');
  assert.deepEqual(await v.stop({ visitorHash: VISITOR, sessionId: SID }), { released: true });
  assert.deepEqual(calls.at(-1), ['release', { ...OWNER, sessionId: SID }]);
  const relay = await harness({ eligible: false }).v.session({ visitorHash: VISITOR, sessionId: SID });
  assert.deepEqual([relay.transport_id, relay.handover], ['Bot91', { replaces: SID, session_id: 'ds-00000000-0000-4000-8000-000000000002', expected_bot_id: '91', dc_id: 4 }]);
});

test('visitor-direct flood: más de 5 s y un arriendo propio; un origen no basta; dos orígenes en 60 s marcan el bot; fuera de la ventana vuelve a empezar', async () => {
  const { v, calls, clock } = harness();
  const report = (origin, retryAfterMs = 30_000, over = {}) => v.reportFlood({ visitorHash: VISITOR, sessionId: SID, retryAfterMs, originHash: sha(origin), ...over });
  const floods = () => calls.filter((c) => c[0] === 'flood');
  assert.deepEqual(await report('a', FLOOD_MIN_MS), { accepted: false }, 'una espera corta no cuenta');
  assert.deepEqual(await report('a', 30_000, { sessionId: 'ds-00000000-0000-4000-8000-0000000000ff' }), { accepted: false }, 'arriendo ajeno o desconocido');
  assert.deepEqual(await report('a', 30_000, { visitorHash: sha('other') }), { accepted: false }, 'el arriendo de otro visitante');
  assert.deepEqual(await report('a'), { accepted: true });
  assert.deepEqual(await report('a'), { accepted: true });
  assert.equal(floods().length, 0, 'un solo origen no saca al bot del reparto');
  clock.ms += FLOOD_QUORUM_MS + 1;
  assert.deepEqual(await report('b'), { accepted: true });
  assert.equal(floods().length, 0, 'el informe anterior ya caducó');
  clock.ms += 10_000;
  assert.deepEqual(await report('c', 45_000), { accepted: true });
  assert.deepEqual(floods(), [['flood', { botId: 'Bot90', retryAfterMs: 45_000 }]], 'segundo origen en 60 s: quórum');
  assert.deepEqual(await report('d'), { accepted: true });
  assert.equal(floods().length, 1, 'el quórum vuelve a empezar tras marcar el bot');
  await assert.rejects(report('a', 'x'), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'RETRY_AFTER');
  await assert.rejects(report('a', 30_000, { originHash: 'ip' }), (e) => e.code === 'INPUT_INVALID' && e.detail.reason === 'ORIGIN');
});

test('visitor-direct prewarm: los 4 bots VISITOR candidatos, sin vinculación, y quedan como precalentados', async () => {
  const { v, calls, sourced } = harness();
  const out = await v.prewarm({ gapMs: 0, sleep: async () => {} });
  assert.deepEqual(out.map((x) => [x.botId, x.ok]), [['Bot90', true], ['Bot91', true]]);
  assert.deepEqual(calls.find((c) => c[0] === 'candidates'), ['candidates', 4]);
  assert.deepEqual(sourced, [{ botId: 'Bot90', sessionId: null }, { botId: 'Bot91', sessionId: null }]);
  await v.reserve({ visitorHash: VISITOR, doorId: DOOR, originHash: ORIGIN });
  assert.deepEqual(calls.at(-1)[1].warmBotIds, ['Bot90', 'Bot91']);
});
