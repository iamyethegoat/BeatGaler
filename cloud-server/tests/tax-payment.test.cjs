'use strict';
// Ola 7 · la compra con impuesto sin base de datos: el impuesto (store/vat.js) y los dos cobros (store/tax-payment.js) con el cliente real de
// Stripe sobre un Stripe de mentira y las filas en memoria. Además de las situaciones con nombre, un barrido: se corta la red en CADA llamada y se
// mata el proceso en CADA guardado, y siempre se acaba con los dos cobros o con ninguno.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { RATES, WAITING, OWN_REGIME, createTaxRules } = require('../store/vat');
const { SCENARIOS, purchase } = require('./helpers/tax-payment-scenarios.cjs');

// Las filas de createTaxRows, en memoria: mismas reglas de arriendo y estado, y el disparador que devuelve el impuesto con la licencia.
function memoryStore() {
  const taxes = new Map(); const orders = new Map(); const events = [];
  const joined = (r) => (r ? { ...r, seller_account_id: 'acct_1Seller', order_status: orders.get(r.order_id).status } : null);
  const free = (r, now) => r && !r.settled_at && (!r.lease_until || r.lease_until <= now);
  const store = {
    async open({ tax, expiresAt }) {
      const orderId = crypto.randomUUID();
      orders.set(orderId, { status: 'PENDING', card: null, billing: null });
      taxes.set(orderId, { order_id: orderId, country: tax.country, tax_name: tax.name, base_minor: tax.baseMinor, tax_minor: tax.taxMinor, expires_at: expiresAt, state: 'CARD', attempt: 0, customer_id: null, card_id: null,
        license_payment_id: null, tax_payment_id: null, tax_refund_id: null, problem: null, collected_at: null, refunded_at: null, settled_at: null, tries: 0, next_attempt_at: expiresAt, last_error_code: null, lease_token: null, lease_until: null });
      return orderId;
    },
    async order(orderId, patch) {
      const o = Object.assign(orders.get(orderId), patch);
      const r = taxes.get(orderId);
      if ((o.refund_state === 'DONE' || (!o.refund_state && ['REFUNDED', 'REVOKED'].includes(o.status))) && r.state === 'COLLECTED') Object.assign(r, { state: 'BACK', problem: 'LICENSE_REFUNDED', settled_at: null, tries: 0, next_attempt_at: new Date(0) });
    },
    row: async (orderId) => ({ ...taxes.get(orderId) }),
    events: async (orderId) => events.filter((e) => e.orderId === orderId).map((e) => e.kind),
    evidence: async (orderId) => { const { card, billing } = orders.get(orderId); return { card, billing }; },
    rows: {
      read: async (orderId) => joined(taxes.get(orderId)),
      async take(orderId, { token, now, until }) {
        const r = taxes.get(orderId);
        return free(r, now) ? joined(Object.assign(r, { lease_token: token, lease_until: until })) : null;
      },
      async save(row, patch, { token, until, evidence = null, event = null }) {
        const r = taxes.get(row.order_id);
        if (r.lease_token !== token || r.state !== row.state) return null;
        Object.assign(r, patch, { lease_until: until });
        if (evidence) Object.assign(orders.get(row.order_id), { card: evidence.card, billing: evidence.billing });
        if (event) events.push({ orderId: row.order_id, kind: event });
        return joined(r);
      },
      async release(orderId, token) { const r = taxes.get(orderId); if (r.lease_token === token) Object.assign(r, { lease_token: null, lease_until: null }); },
      due: async ({ now }) => [...taxes.values()].filter((r) => free(r, now) && r.next_attempt_at <= now).map((r) => r.order_id),
    },
  };
  return store;
}

test('impuesto: los 27 países de la UE y Reino Unido, al centavo y a favor del comprador en la mitad exacta', () => {
  const every = new Set(Object.keys(RATES));
  const rules = createTaxRules({ buyers: every, taxed: every });
  assert.equal(Object.keys(RATES).length, 28);
  assert.deepEqual(rules.quote('DE', 2900), { country: 'DE', name: 'VAT', rateBps: 1900, baseMinor: 2900, taxMinor: 551, totalMinor: 3451 });
  const tax = (country, base) => rules.quote(country, base).taxMinor;
  assert.deepEqual([tax('GB', 2900), tax('HU', 2900), tax('LU', 4900), tax('GR', 9900)], [580, 783, 833, 2376]);
  assert.deepEqual([tax('FI', 2900), tax('FI', 2902), tax('FI', 2903)], [739, 740, 740], '739.5 → 739; 740.01 → 740; 740.265 → 740');
  for (const country of Object.keys(RATES)) for (const base of [2900, 4999, 19901, 1_000_000]) {
    const exact = (base * RATES[country]) / 10_000;
    assert.ok(Math.abs(tax(country, base) - exact) <= 0.5 && Number.isInteger(tax(country, base)), `${country} ${base}`);
  }
});

test('países: sin configurar nada cambia; uno de la tabla no se abre sin impuesto por error; lo no comprobado no se abre', () => {
  const lines = [];
  const today = createTaxRules({ buyers: new Set(['US', 'MX']), log: (l) => lines.push(l) });
  assert.deepEqual([[...today.open], today.quote('US', 2900), lines], [['US', 'MX'], null, []]);
  const rules = createTaxRules({ buyers: new Set(['US', 'DE', 'FR', 'IC', 'KR', 'MC']), taxed: new Set(['FR', 'GB', 'KR', 'US', 'MC', 'ZZ']), log: (l) => lines.push(l) });
  assert.deepEqual([...rules.open].sort(), ['FR', 'US']);
  assert.match(lines[0], /DE,GB,IC,KR,MC,ZZ$/);
  for (const country of ['DE', 'GB', 'IC', 'KR', 'MC', 'ZZ', 'toString', undefined]) assert.throws(() => rules.quote(country, 2900), (e) => e.code === 'COUNTRY_NOT_AVAILABLE');
  const all = [...Object.keys(RATES), ...WAITING, ...OWN_REGIME];
  assert.equal(createTaxRules({ buyers: new Set(all), taxed: new Set(['ZZ']) }).open.size, 0);
  // Vaciar la lista de compradores cierra la tienda, haya o no países con impuesto.
  const shut = createTaxRules({ taxed: new Set(['FR', 'GB']) });
  assert.deepEqual([shut.open.size, shut.taxes, shut.countryAllowed('FR', 'US')], [0, [], false]);
  // Sin países con impuesto manda la lista de compradores, como siempre, y ninguna tarjeta estorba.
  const plain = createTaxRules({ buyers: new Set(['US', 'ES']) });
  assert.deepEqual([plain.active, [...plain.open], plain.taxes, plain.quote('ES', 2900), plain.countryAllowed('DE', 'US'), plain.countryAllowed(null, 'US')], [false, ['US', 'ES'], [], null, true, true]);
  // Configurados, pero hoy no se puede cobrar su impuesto: cerrados, no abiertos sin él.
  const unpayable = createTaxRules({ buyers: new Set(['US', 'DE']), taxed: new Set(['DE']), payable: false });
  assert.deepEqual([[...unpayable.open], unpayable.countryAllowed('DE', 'US')], [['US'], false]);
  assert.equal(new Set(all).size, all.length);
  assert.throws(() => rules.quote('FR', 490), (e) => e.code === 'PRICE_TOO_LOW', 'Stripe would not take such a small tax');
  for (const bad of [0, -1, 2900.5, NaN, '2900']) assert.throws(() => rules.quote('FR', bad), TypeError);
  assert.deepEqual([['FR', 'FR'], ['US', 'FR'], ['DE', 'FR'], [null, 'FR'], ['FR', 'US'], ['DE', 'US'], ['CL', 'US'], ['US', 'US'], ['NG', 'US'], [null, 'US']].map(([card, declared]) => rules.countryAllowed(card, declared)),
    [true, true, false, false, false, false, false, true, true, true]);
});

for (const [name, run] of Object.entries(SCENARIOS)) test(name, () => run(memoryStore()));

// Una compra entera con cortes: el comprador paga (y confirma con su banco si se lo piden), y luego pasan los días.
const CARDS = [{}, { license: 'confirm', tax: 'confirm' }, { license: 'declined' }, { tax: 'declined' }];
async function buyThrough(card, disturb) {
  const w = await purchase(memoryStore());
  disturb(w);
  const buyer = async (fn) => { try { return await fn(); } catch (error) { assert.ok(['PAYMENT_PROVIDER_UNAVAILABLE', 'DEAD'].includes(error.code), error.stack); return null; } };
  const id = w.fake.card(card);
  await buyer(() => w.pay(id));
  for (let i = 0; i < 3; i++) {
    for (const p of [...w.fake.payments.values()]) w.fake.bank(p.id);
    await buyer(w.resume);
  }
  await w.wait();
  const row = await w.row();
  assert.ok(['COLLECTED', 'CLOSED'].includes(row.state), row.state);
  await w.closed(row.state);
  assert.deepEqual([...new Set(w.finals)], [row.state], 'the store hears one outcome');
  return { w, state: row.state };
}

test('se corta la red, o Stripe falla, en cualquier llamada (una o dos veces): los dos cobros o ninguno', async () => {
  let runs = 0;
  for (const card of CARDS) {
    const clean = await buyThrough(card, () => {});
    const total = clean.w.fake.calls.length;
    for (let n = 0; n < total; n++) for (const how of ['before', 'after', '500']) {
      const once = await buyThrough(card, (w) => { w.fake.cut = (i) => (i === n ? how : null); });
      if (how !== '500') assert.ok(once.state === clean.state || n === 0, `call ${n} ${how}: a lost answer must not lose the sale`);
      for (const gap of [1, 2, 3]) await buyThrough(card, (w) => { w.fake.cut = (i) => (i === n ? how : i === n + gap ? 'after' : null); });
      runs += 4;
    }
  }
  assert.ok(runs > 300, String(runs));
});

test('Stripe caído del todo a partir de cualquier llamada, durante horas: al volver, los dos cobros o ninguno', async () => {
  for (const card of CARDS) for (let n = 0; n < 24; n++) {
    await buyThrough(card, (w) => { const until = w.at + 5 * 3_600_000; w.fake.cut = (i) => (i >= n && w.at < until ? (i % 2 ? 'after' : 'before') : null); });
  }
});

test('el proceso muere antes o después de cualquier guardado: otro lo retoma cuando vence el arriendo', async () => {
  for (const card of CARDS) for (let k = 0; k < 16; k++) for (const how of ['before', 'after']) {
    await buyThrough(card, (w) => {
      let i = 0; let dead = false;
      const die = () => { dead = true; throw Object.assign(new Error('the process died'), { code: 'DEAD' }); };
      const { rows } = w.store;
      w.payments = w.make({ ...rows,
        async save(...args) { if (dead) die(); if (i++ !== k) return rows.save(...args); if (how === 'after') await rows.save(...args); return die(); },
        async release(...args) { if (!dead) await rows.release(...args); },
        // El proceso siguiente: la vida vuelve con la primera pasada.
        async due(...args) { dead = false; return rows.due(...args); } });
    });
  }
});
