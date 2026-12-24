'use strict';
// La compra con impuesto (store/tax-payment.js), paso a paso y con cada fallo. Las mismas situaciones corren dos veces: sobre filas en memoria
// (tax-payment.test.cjs, con cortes en cada llamada) y sobre PostgreSQL (tax-payment.integration.cjs).
const assert = require('node:assert/strict');
const { createStripeClient } = require('../../store/stripe');
const { CARDS_MAX, createTaxPayments } = require('../../store/tax-payment');
const { createTaxRules } = require('../../store/vat');
const { createCardsFake } = require('./stripe-cards-fake.cjs');

const MINUTE = 60_000;
const rules = createTaxRules({ buyers: new Set(['US', 'MX', 'DE', 'FR', 'GB']), taxed: new Set(['DE', 'FR', 'GB']) });

// store: { rows, open({ tax, expiresAt }) → orderId, order(orderId, { status, refund_state? }), row(orderId), events(orderId) → [kind] }
// → la tienda con un pedido alemán de 29 US$ abierto. final: cómo respondería la tienda al desenlace.
async function purchase(store, { final = async () => {} } = {}) {
  const w = { store, fake: createCardsFake(), at: Date.parse('2026-12-24T12:00:00Z'), finals: [], logs: [], tax: rules.quote('DE', 2900) };
  const stripe = createStripeClient({ secretKey: 'sk_test_unitkey0123456789', fetchImpl: w.fake.fetch });
  w.make = (rows = store.rows) => createTaxPayments({ rows, stripe, countryAllowed: rules.countryAllowed, now: () => new Date(w.at), log: (l) => w.logs.push(l),
    onFinal: async (f) => { await final(f, w); w.finals.push(f.state); await store.order(f.orderId, { status: f.state === 'COLLECTED' ? 'PAID' : 'EXPIRED' }); } });
  w.payments = w.make();
  w.orderId = await store.open({ tax: w.tax, expiresAt: new Date(w.at + 31 * MINUTE) });
  w.pay = (card) => w.payments.pay({ orderId: w.orderId, cardId: card });
  w.resume = () => w.payments.resume({ orderId: w.orderId });
  w.row = () => store.row(w.orderId);
  w.ids = async () => { const r = await w.row(); return { license: r.license_payment_id, tax: r.tax_payment_id }; };
  // Pasa el tiempo, con la pasada de cada minuto, hasta que no quede nada por hacer.
  w.wait = async (minutes = 3 * 24 * 60) => {
    const end = w.at + minutes * MINUTE;
    while (w.at < end && !(await w.row()).settled_at) {
      const next = new Date((await w.row()).next_attempt_at).getTime();
      w.at = Math.min(end, Math.max(w.at + MINUTE, next));
      await w.payments.pass();
    }
  };
  // Los dos cobros o ninguno; nada reservado; ninguna tarjeta guardada; la tienda supo el desenlace.
  w.closed = async (state) => {
    const row = await w.row();
    const paid = state === 'COLLECTED';
    assert.deepEqual({ state: row.state, settled: row.settled_at !== null, ...w.fake.money(), cards: w.fake.kept() },
      { state, settled: true, license: paid ? 2900 : 0, tax: paid ? 551 : 0, held: 0, cards: 0 }, `${state} · ${w.fake.calls.length} calls`);
  };
  return w;
}

const SCENARIOS = {
  'tarjeta normal: se reserva la licencia, se cobra el impuesto y se cobra la licencia; de la tarjeta solo queda el país': async (store) => {
    const w = await purchase(store);
    assert.deepEqual(await w.resume(), { status: 'CARD', problem: null, action: null });
    assert.deepEqual(await w.pay(w.fake.card({ billing: 'DE' })), { status: 'PAID', problem: null, action: null });
    await w.closed('COLLECTED');
    const steps = w.fake.calls.filter((c) => /confirm|capture/.test(c));
    assert.deepEqual(steps, ['POST /v1/payment_intents/:id/confirm @seller', 'POST /v1/payment_intents/:id/confirm', 'POST /v1/payment_intents/:id/capture @seller']);
    assert.deepEqual([w.finals, await store.evidence(w.orderId), await store.events(w.orderId)], [['COLLECTED'], { card: 'DE', billing: 'DE' }, ['TAX_COLLECTED']]);
    // Volver a mandar la misma tarjeta, u otra, a un pedido pagado no hace nada.
    const calls = w.fake.calls.length;
    assert.equal((await w.pay(w.fake.card())).status, 'PAID');
    assert.equal(w.fake.calls.length, calls);
  },
  'tarjeta de otro país con impuesto o cerrado: se dice y no se cobra nada; una de un país sin impuesto sí vale': async (store) => {
    const w = await purchase(store);
    for (const country of ['FR', 'IT', null]) assert.deepEqual(await w.pay(w.fake.card({ country })), { status: 'CARD', problem: 'CARD_COUNTRY', action: null });
    assert.deepEqual([w.fake.payments.size, w.fake.kept(), await store.events(w.orderId)], [0, 0, ['COUNTRY_MISMATCH', 'COUNTRY_MISMATCH', 'COUNTRY_MISMATCH']]);
    assert.equal((await w.pay(w.fake.card({ country: 'US' }))).status, 'PAID');
    await w.closed('COLLECTED');
    assert.equal((await store.evidence(w.orderId)).card, 'US');
  },
  'algo que no es una tarjeta, o que no existe, no cobra nada': async (store) => {
    const w = await purchase(store);
    assert.equal((await w.pay(w.fake.card({ type: 'sepa_debit' }))).problem, 'CARD_INVALID');
    assert.equal((await w.pay('pm_nothere')).problem, 'CARD_INVALID');
    await assert.rejects(w.pay('../refunds'), (e) => e.code === 'INPUT_INVALID');
    await assert.rejects(w.payments.resume({ orderId: '00000000-0000-4000-8000-000000000000' }), (e) => e.status === 404);
    assert.equal(w.fake.payments.size, 0);
  },
  'confirmar un pago que ya se cobró: Stripe se niega (400), se vuelve a leer y se sigue': async (store) => {
    const w = await purchase(store);
    // Entre leerlo y confirmarlo, otra petición ya lo confirmó.
    const other = { ' @seller': (p) => { p.status = 'requires_capture'; }, '': (p) => { p.status = 'succeeded'; p.received = p.amount; } };
    w.fake.cut = (_n, name) => {
      const confirmed = /^POST \/v1\/payment_intents\/:id\/confirm( @seller)?$/.exec(name);
      if (confirmed) other[confirmed[1] || ''](w.fake.payments.get([...w.fake.payments.keys()].at(-1)));
      return null;
    };
    assert.deepEqual(await w.pay(w.fake.card()), { status: 'PAID', problem: null, action: null });
    await w.closed('COLLECTED');
    assert.deepEqual(w.logs, []);
  },
  'rechazada al guardarla, en la licencia o en el impuesto: no queda nada cobrado ni reservado y otra tarjeta puede pagar': async (store) => {
    const w = await purchase(store);
    for (const bad of [{ attach: 'declined' }, { license: 'declined' }, { tax: 'declined' }]) {
      assert.deepEqual(await w.pay(w.fake.card(bad)), { status: 'CARD', problem: 'CARD_DECLINED', action: null });
      assert.deepEqual(w.fake.money(), { license: 0, tax: 0, held: 0 });
    }
    assert.equal((await w.pay(w.fake.card())).status, 'PAID');
    await w.closed('COLLECTED');
    assert.deepEqual(w.finals, ['COLLECTED']);
  },
  'demasiadas tarjetas: el pedido se cierra': async (store) => {
    const w = await purchase(store);
    let last;
    for (let i = 0; i < CARDS_MAX; i++) last = await w.pay(w.fake.card({ license: 'declined' }));
    assert.equal(last.status, 'CLOSED');
    assert.equal((await w.pay(w.fake.card())).status, 'CLOSED');
    await w.closed('CLOSED');
    assert.deepEqual(w.finals, ['CLOSED']);
  },
  'el banco pide confirmar los dos cobros: el comprador confirma cada uno en su cuenta y la compra termina': async (store) => {
    const w = await purchase(store);
    const card = w.fake.card({ license: 'confirm', tax: 'confirm' });
    const first = await w.pay(card);
    let ids = await w.ids();
    assert.deepEqual([first.status, first.action], ['ACTION', { clientSecret: `${ids.license}_secret_x`, account: 'acct_1Seller' }]);
    assert.deepEqual((await w.resume()).action, first.action, 'asking again gives the same confirmation');
    assert.equal(ids.tax, null, 'no tax while the license is not held');
    w.fake.bank(ids.license);
    const second = await w.resume();
    ids = await w.ids();
    assert.deepEqual([second.status, second.action, w.fake.money()], ['ACTION', { clientSecret: `${ids.tax}_secret_x`, account: null }, { license: 0, tax: 0, held: 2900 }]);
    w.fake.bank(ids.tax);
    assert.equal((await w.resume()).status, 'PAID');
    await w.closed('COLLECTED');
  },
  'el comprador dice que no en su banco, en cualquiera de los dos: no se queda nada y puede poner otra tarjeta': async (store) => {
    const w = await purchase(store);
    for (const which of ['license', 'tax']) {
      assert.equal((await w.pay(w.fake.card({ [which]: 'confirm' }))).status, 'ACTION');
      w.fake.bank((await w.ids())[which], false);
      assert.deepEqual(await w.resume(), { status: 'CARD', problem: 'CARD_DECLINED', action: null });
      assert.deepEqual(w.fake.money(), { license: 0, tax: 0, held: 0 });
    }
    // O prueba otra sin contestar a su banco.
    assert.equal((await w.pay(w.fake.card({ tax: 'confirm' }))).status, 'ACTION');
    assert.equal((await w.pay(w.fake.card())).status, 'PAID');
    await w.closed('COLLECTED');
  },
  'confirma en su banco y cierra la pestaña: la pasada termina la compra sin él': async (store) => {
    const w = await purchase(store);
    await w.pay(w.fake.card({ license: 'confirm' }));
    w.fake.bank((await w.ids()).license);
    await w.wait(5);
    await w.closed('COLLECTED');
    assert.deepEqual(w.finals, ['COLLECTED']);
  },
  'cierra la pestaña sin poner tarjeta o sin confirmar: al caducar se suelta todo y el pedido se cierra': async (store) => {
    for (const card of [null, { license: 'confirm' }, { tax: 'confirm' }]) {
      const w = await purchase(store);
      if (card) assert.equal((await w.pay(w.fake.card(card))).status, 'ACTION');
      await w.wait(20);
      assert.equal((await w.row()).settled_at, null, 'still in time');
      await w.wait(15);
      await w.closed('CLOSED');
      assert.deepEqual(w.finals, ['CLOSED']);
      assert.equal((await w.pay(w.fake.card())).status, 'CLOSED', 'late is late');
      await w.closed('CLOSED');
    }
  },
  'la reserva de la licencia se pierde con el impuesto ya cobrado: el impuesto vuelve': async (store) => {
    const w = await purchase(store);
    w.fake.cut = (_n, route) => (route.includes('/capture') ? 'before' : null);
    assert.equal((await w.pay(w.fake.card())).status, 'WAITING');
    assert.deepEqual(w.fake.money(), { license: 0, tax: 551, held: 2900 });
    w.fake.seller.release((await w.ids()).license); // caducó, o la soltó el productor en su panel
    w.fake.cut = () => null;
    assert.deepEqual([(await w.resume()).problem, w.fake.money()], ['LICENSE_RELEASED', { license: 0, tax: 0, held: 0 }]);
    await w.wait();
    await w.closed('CLOSED');
  },
  'Stripe no deja cobrar la licencia reservada: se suelta y el impuesto vuelve': async (store) => {
    const w = await purchase(store);
    w.fake.refuseCapture = true;
    assert.deepEqual([(await w.pay(w.fake.card())).problem, w.fake.money()], ['CAPTURE_FAILED', { license: 0, tax: 0, held: 0 }]);
    w.fake.refuseCapture = false;
    assert.equal((await w.pay(w.fake.card())).status, 'PAID');
    await w.closed('COLLECTED');
  },
  'Stripe caído al cobrar la licencia: se insiste; si no vuelve en un día, se devuelve': async (store) => {
    const back = await purchase(store);
    let down = true;
    back.fake.cut = (_n, route) => (down && route.includes('/capture') ? 'before' : null);
    await back.pay(back.fake.card());
    await back.wait(3 * 60);
    assert.deepEqual(back.fake.money(), { license: 0, tax: 551, held: 2900 });
    down = false;
    await back.wait();
    await back.closed('COLLECTED');
    const never = await purchase(store);
    never.fake.cut = (_n, route) => (route.includes('/capture') ? 'before' : null);
    await never.pay(never.fake.card());
    await never.wait();
    await never.closed('CLOSED');
  },
  'el productor desconecta su cuenta con la licencia reservada y el impuesto cobrado: se espera un día; luego vuelve el impuesto, el pedido se cierra y queda avisado': async (store) => {
    const cutAtCapture = async () => {
      const w = await purchase(store);
      w.fake.cut = (_n, route) => (route.includes('/capture') ? 'before' : null);
      assert.equal((await w.pay(w.fake.card())).status, 'WAITING');
      w.fake.cut = () => null;
      w.fake.shut = true;
      await w.wait(20 * 60);
      assert.deepEqual([(await w.row()).state, w.fake.money()], ['FORWARD', { license: 0, tax: 551, held: 2900 }], 'it may still come back');
      return w;
    };
    const gone = await cutAtCapture();
    await gone.wait();
    const row = await gone.row();
    assert.deepEqual([row.state, row.problem, row.settled_at !== null, gone.finals, gone.fake.money().tax, gone.fake.kept()], ['CLOSED', 'LICENSE_UNREACHABLE', true, ['CLOSED'], 0, 0]);
    assert.match(row.license_payment_id, /^pi_/, 'the operator sees which payment to look at');
    assert.equal((await store.events(gone.orderId)).at(-1), 'LICENSE_UNREACHABLE');
    assert.equal((await gone.pay(gone.fake.card())).status, 'CLOSED');
    // La conecta otra vez a tiempo: la compra termina.
    const back = await cutAtCapture();
    back.fake.shut = false;
    await back.wait();
    await back.closed('COLLECTED');
  },
  'el impuesto falla con la cuenta del productor ya desconectada: no se da por cerrado hasta que pasa el plazo, por si vuelve': async (store) => {
    const w = await purchase(store);
    await w.pay(w.fake.card({ tax: 'confirm' }));
    w.fake.bank((await w.ids()).tax, false);
    w.fake.shut = true;
    await w.wait(3 * 60);
    w.fake.shut = false;
    await w.wait();
    await w.closed('CLOSED');
    assert.notEqual((await w.row()).problem, 'LICENSE_UNREACHABLE');
  },
  'Stripe caído, o la clave de la plataforma rechazada, no es una cuenta perdida: nada se cierra sin saber de los dos pagos': async (store) => {
    for (const how of ['before', '500', '401']) {
      const w = await purchase(store);
      w.fake.cut = (_n, route) => (route.includes('/capture') ? 'before' : null);
      await w.pay(w.fake.card());
      w.fake.cut = (_n, route) => (how !== '401' || route.endsWith('@seller') ? how : null);
      await w.wait(4 * 24 * 60);
      const row = await w.row();
      assert.deepEqual([row.settled_at, row.state === 'FORWARD' || row.state === 'BACK'], [null, true], how);
      w.fake.cut = () => null;
      await w.wait();
      await w.closed('CLOSED'); // tarde para cobrar: se suelta y se devuelve todo
      assert.notEqual((await w.row()).problem, 'LICENSE_UNREACHABLE');
    }
  },
  'el productor cobra la reserva por su cuenta: si el impuesto falla, se devuelve también la licencia': async (store) => {
    const w = await purchase(store);
    await w.pay(w.fake.card({ tax: 'confirm' }));
    const ids = await w.ids();
    w.fake.seller.capture(ids.license);
    w.fake.bank(ids.tax, false);
    assert.deepEqual([(await w.resume()).status, w.fake.money()], ['CARD', { license: 0, tax: 0, held: 0 }]);
    // Y si el impuesto pasa, la compra vale.
    await w.pay(w.fake.card({ tax: 'confirm' }));
    const again = await w.ids();
    w.fake.seller.capture(again.license);
    w.fake.bank(again.tax);
    assert.equal((await w.resume()).status, 'PAID');
    await w.closed('COLLECTED');
  },
  'el pedido se cierra a media compra (el vendedor borró su cuenta): no se cobra y se suelta lo reservado': async (store) => {
    const w = await purchase(store);
    await w.pay(w.fake.card({ license: 'confirm' }));
    w.fake.bank((await w.ids()).license);
    await store.order(w.orderId, { status: 'EXPIRED' });
    assert.deepEqual(await w.resume(), { status: 'CLOSED', problem: 'ORDER_CLOSED', action: null });
    await w.closed('CLOSED');
  },
  'la licencia se devuelve o se pierde en una disputa: el impuesto vuelve solo, una vez': async (store) => {
    for (const patch of [{ status: 'REFUNDED' }, { status: 'REVOKED' }, { status: 'REVOKED', refund_state: 'DONE' }]) {
      const w = await purchase(store);
      await w.pay(w.fake.card());
      await w.closed('COLLECTED');
      w.fake.seller.refund((await w.ids()).license);
      if (patch.refund_state) { // la devolución de la licencia aún puede fallar: hasta que vuelve, el impuesto no se mueve
        await store.order(w.orderId, { ...patch, refund_state: 'PENDING' });
        assert.equal((await w.row()).state, 'COLLECTED');
      }
      await store.order(w.orderId, patch);
      w.fake.cut = (_n, route) => (route === 'POST /v1/refunds' ? 'after' : null); // devuelto, pero no nos enteramos
      w.at += MINUTE;
      await w.payments.pass();
      assert.equal((await w.row()).state, 'BACK');
      w.fake.cut = () => null;
      await w.wait();
      await w.closed('REFUNDED');
      assert.match((await w.row()).tax_refund_id, /^re_/);
      assert.deepEqual([w.finals, (await store.events(w.orderId)).at(-1), (await w.resume()).status], [['COLLECTED'], 'TAX_REFUNDED', 'CLOSED']);
    }
  },
  'cobrado, pero la tienda no pudo entregar todavía: se le avisa otra vez hasta que lo consigue': async (store) => {
    let fails = 3;
    const w = await purchase(store, { final: async (f) => { if (fails-- > 0) throw Object.assign(new Error('not yet'), { code: 'BEAT_FILES' }); assert.ok(f.tries >= 3 && f.licensePaymentId); } });
    assert.equal((await w.pay(w.fake.card())).status, 'PAID');
    assert.equal((await w.row()).settled_at, null);
    await w.wait();
    await w.closed('COLLECTED');
    assert.deepEqual(w.finals, ['COLLECTED']);
  },
  'la misma petición muchas veces a la vez, con la pasada en medio: un solo cobro de cada': async (store) => {
    const w = await purchase(store);
    const card = w.fake.card();
    const answers = await Promise.all([...Array.from({ length: 6 }, () => w.pay(card)), w.resume(), w.payments.pass()]);
    assert.ok(answers.slice(0, 7).every((a) => ['PAID', 'WAITING', 'CARD'].includes(a.status)));
    await w.wait();
    await w.closed('COLLECTED');
    assert.deepEqual([w.fake.payments.size, w.finals], [2, ['COLLECTED']]);
  },
  'dos tarjetas distintas a la vez: paga una sola': async (store) => {
    const w = await purchase(store);
    await Promise.all([w.pay(w.fake.card()), w.pay(w.fake.card()), w.pay(w.fake.card())]);
    await w.wait();
    await w.closed('COLLECTED');
  },
};

module.exports = { SCENARIOS, purchase, MINUTE };
