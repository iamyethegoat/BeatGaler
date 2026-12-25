'use strict';

// La compra confirmada se cuenta una sola vez, desde el servidor, y nunca estorba al cobro.
const test = require('node:test');
const assert = require('node:assert/strict');
const { CAPTURE_URL, createPurchaseReporter, purchaseEvent } = require('../billing-purchase-analytics');
const { createLifecycleWorker } = require('../billing-lifecycle-runtime');

const paidOrder = (overrides = {}) => ({
  eventId: 'evt_1', eventType: 'order.paid', subjectId: 'order_1', provider: 'polar', environment: 'sandbox',
  state: 'PROCESSED', resolvedUserId: 'user_1', providerCustomerId: 'cus_secret',
  validatedPayload: {
    type: 'order.paid', timestamp: '2026-12-05T10:00:00.000Z',
    data: {
      id: 'order_1', customer_id: 'cus_secret', amount: 699, currency: 'usd', billing_reason: 'subscription_create',
      metadata: { beatgaler_user_id: 'user_1', beatgaler_plan_id: 'paid_entry' },
    },
  },
  ...overrides,
});

function recorder(respond = async () => ({ ok: true, status: 200 })) {
  const calls = [];
  return { calls, fetchImpl: async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return respond(); } };
}

test('a processed paid order becomes one purchase event with the account, the plan and nothing personal', async () => {
  const { calls, fetchImpl } = recorder();
  await createPurchaseReporter({ enabled: true, fetchImpl }).report(paidOrder());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, CAPTURE_URL);
  assert.equal(calls[0].init.method, 'POST');
  const { api_key: apiKey, uuid, ...event } = calls[0].body;
  assert.match(apiKey, /^phc_/);
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(event, {
    event: 'purchase_completed', distinct_id: 'user_1', timestamp: '2026-12-05T10:00:00.000Z',
    properties: { plan: 'paid_entry', billing_reason: 'subscription_create', provider_environment: 'sandbox' },
  });
  assert.doesNotMatch(calls[0].init.body, /cus_secret|699|usd/);
});

test('the event id is fixed for an order and its date, and differs for another order or another payment date', () => {
  const id = (row) => purchaseEvent(row).uuid;
  assert.equal(id(paidOrder()), id(paidOrder({ eventId: 'evt_resent' })));
  assert.notEqual(id(paidOrder()), id(paidOrder({ subjectId: 'order_2' })));
  const renewal = paidOrder();
  renewal.validatedPayload = { ...renewal.validatedPayload, timestamp: '2027-01-05T10:00:00.000Z' };
  assert.notEqual(id(paidOrder()), id(renewal));
});

test('anything that is not a confirmed purchase of a known account sends nothing', async () => {
  const { calls, fetchImpl } = recorder();
  const reporter = createPurchaseReporter({ enabled: true, fetchImpl });
  for (const row of [
    null,
    paidOrder({ eventType: 'order.created' }),
    paidOrder({ eventType: 'subscription.active' }),
    paidOrder({ state: 'IGNORED' }),
    paidOrder({ state: 'FAILED' }),
    paidOrder({ resolvedUserId: null }),
  ]) await reporter.report(row);
  assert.deepEqual(calls, []);
});

test('outside production nothing leaves the server', async () => {
  const { calls, fetchImpl } = recorder();
  await createPurchaseReporter({ enabled: false, fetchImpl }).report(paidOrder());
  assert.deepEqual(calls, []);
});

test('a failing or unreachable analytics service is reported by code and never rejects', async () => {
  const codes = [];
  const onError = (code) => codes.push(code);
  await createPurchaseReporter({ enabled: true, onError, fetchImpl: async () => ({ ok: false, status: 503 }) }).report(paidOrder());
  await createPurchaseReporter({ enabled: true, onError, fetchImpl: async () => { throw new Error('offline'); } }).report(paidOrder());
  assert.deepEqual(codes, ['PURCHASE_ANALYTICS_HTTP_503', 'PURCHASE_ANALYTICS_UNREACHABLE']);
});

test('the worker announces each processed event once; a repeated webhook is not processed again and an observer cannot stop the pump', async () => {
  const queue = [paidOrder(), paidOrder({ eventId: 'evt_2', subjectId: 'order_2' })];
  const inbox = { provider: 'polar', environment: 'sandbox', processNext: async () => queue.shift() ?? null };
  const seen = [];
  const worker = createLifecycleWorker({
    pool: {}, adapter: { provider: 'polar', environment: 'sandbox' }, inbox,
    lifecycleFactory: () => ({ handlers: {} }), actionWorkerFactory: () => ({ processNext: async () => null }),
    onProcessed: (event) => { seen.push(event.eventId); throw new Error('observer failed'); },
  });
  worker.start();
  assert.equal((await worker.pumpOnce()).events, 2);
  // El mismo webhook entregado otra vez: la bandeja no lo devuelve y nadie vuelve a ser avisado.
  assert.equal((await worker.pumpOnce()).events, 0);
  await worker.stop();
  assert.deepEqual(seen, ['evt_1', 'evt_2']);
});
