'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client, Pool } = require('pg');
const { applyMigrations, listMigrations } = require('../postgres-migrations');
const { createAccessRuntime } = require('../access-runtime');
const { createCheckoutHandlers } = require('../billing-web-checkout-route');
const {
  PersistentCheckoutError,
  checkoutRequestHash,
  createPersistentCheckoutService,
} = require('../billing-checkout-persistent');

const { POLAR_SDK_ENTRY, PolarSandboxAdapterError } = require('../billing-polar-sandbox');
const { createBetaLink, redeemBetaLink } = require('../beta-testers');

const ADMIN_URL = process.env.BILLING_CHECKOUT_TEST_ADMIN_URL || '';
let providerCheckoutSequence = 0;

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function databaseUrl(adminUrl, databaseName) {
  const url = new URL(adminUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function adapterHarness({
  createDelayMs = 0,
  createError = null,
  offerError = null,
} = {}) {
  const calls = [];
  // What Polar answers about any checkout already created: a status, or a function that decides (or fails) when asked.
  const polar = { status: 'open', reads: [] };
  return {
    calls,
    polar,
    adapter: {
      provider: 'polar',
      environment: 'sandbox',
      getCheckoutOffer(offerId) {
        if (offerError) throw offerError;
        if (!['paid_entry_monthly_v1', 'highest_paid_monthly_v1'].includes(offerId)) {
          const error = new Error('unknown offer');
          error.code = offerId.endsWith('_annual_v1') ? 'BILLING_OFFER_DISABLED' : 'BILLING_OFFER_UNKNOWN';
          throw error;
        }
        return Object.freeze({
          id: offerId,
          planId: offerId.startsWith('highest') ? 'highest_paid' : 'paid_entry',
        });
      },
      async createCheckout(input) {
        calls.push(input);
        if (createDelayMs) await delay(createDelayMs);
        if (polar.createError ?? createError) throw polar.createError ?? createError;
        providerCheckoutSequence += 1;
        const sequence = providerCheckoutSequence;
        return {
          id: `polar_checkout_${sequence}`,
          url: `https://sandbox.polar.test/checkout/${sequence}`,
        };
      },
      async getCheckout(id) {
        polar.reads.push(id);
        const status = typeof polar.status === 'function' ? await polar.status(id) : polar.status;
        return { id, status, expires_at: polar.expiresAt };
      },
      async getCustomerByExternalId(userId) {
        return { id: `polar_customer_${userId}` };
      },
    },
  };
}

function makeService(pool, externalWaitPool, adapter, options = {}) {
  return createPersistentCheckoutService({
    pool, externalWaitPool,
    adapter,
    allowedCallbackOrigins: ['https://app.beatgaler.test'],
    providerCallTimeoutMs: options.providerCallTimeoutMs || 500,
    ...(options.providerReadTimeoutMs ? { providerReadTimeoutMs: options.providerReadTimeoutMs } : {}),
  });
}

const callbacks = Object.freeze({
  successUrl: 'https://app.beatgaler.test/billing/success',
  returnUrl: 'https://app.beatgaler.test/settings/billing',
});

// E5 §8: el checkout admite al actor; cada usuario de prueba tiene una sesión viva con este hash derivado.
const sessionHashOf = userId => require('node:crypto').createHash('sha256').update(`session:${userId}`).digest('hex');
const actorOf = userId => ({ userId, sessionHash: sessionHashOf(userId) });

function checkoutInput(userId, requestId, offerId = 'paid_entry_monthly_v1') {
  return {
    actor: actorOf(userId),
    request: { requestId, offerId },
    ...callbacks,
  };
}

async function expectCode(promise, code) {
  await assert.rejects(promise, error => {
    assert.equal(error instanceof PersistentCheckoutError, true);
    assert.equal(error.code, code);
    return true;
  });
}

test('persistent checkout is cross-process idempotent and fail-closed in PostgreSQL', { skip: !ADMIN_URL }, async t => {
  const suffix = `${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  const dbName = `beatgaler_checkout_v1_${suffix}`.replace(/[^a-zA-Z0-9_]/g, '_');
  const admin = new Client({ connectionString: ADMIN_URL });
  let pool = null;
  let externalWaitPool = null;

  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${quoteIdentifier(dbName)}`);
    const connectionString = databaseUrl(ADMIN_URL, dbName);
    pool = new Pool({ connectionString, max: 8 });
    externalWaitPool = new Pool({ connectionString, max: 3 });
    await applyMigrations(pool, listMigrations());

    let userCounter = 0;
    async function newUser(prefix) {
      userCounter += 1;
      const id = `${prefix}_${userCounter}`;
      await pool.query('INSERT INTO users(id,email) VALUES ($1,$2)', [id, `${id}@example.invalid`]);
      await pool.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at)
        VALUES ($1, $2, now(), now() + interval '1 hour')`, [sessionHashOf(id), id]);
      return id;
    }

    await t.test('double-click with the same requestId creates one provider checkout', async () => {
      const userId = await newUser('double_click');
      const h = adapterHarness({ createDelayMs: 40 });
      const service = makeService(pool, externalWaitPool, h.adapter);
      const input = checkoutInput(userId, 'request_same_001');

      const [a, b] = await Promise.all([
        service.createSession(input),
        service.createSession(input),
      ]);

      assert.equal(h.calls.length, 1);
      assert.equal(a.checkoutId, b.checkoutId);
      assert.equal(a.url, b.url);
      assert.deepEqual(new Set([a.recovered, b.recovered]), new Set([false, true]));

      const rows = await pool.query(
        'SELECT state,provider_checkout_id,checkout_url FROM billing_checkout_requests WHERE user_id=$1',
        [userId],
      );
      assert.equal(rows.rowCount, 1);
      assert.equal(rows.rows[0].state, 'OPEN');
      assert.equal(rows.rows[0].provider_checkout_id, a.checkoutId);
    });

    await t.test('inside the discount window a beta tester (now or once) is charged the beta price; nobody else, and never outside it', async () => {
      const tester = await newUser('beta_tester');
      const former = await newUser('beta_former');
      const other = await newUser('beta_other');
      const owner = await newUser('beta_owner');
      const { code } = await createBetaLink(pool, owner);
      assert.equal((await redeemBetaLink(pool, tester, code)).result, 'ok');
      // A place that was revoked still earns the discount: the account was a beta tester.
      await pool.query(`INSERT INTO entitlements(id,user_id,plan_id,source,source_key,starts_at,expires_at)
        VALUES($1,$2,'paid_entry','beta_tester','beta',now() - interval '90 days',now() - interval '1 day')`, [`beta_${former}`, former]);
      const h = adapterHarness();
      // Both yearly offers have a beta price (4900 → 2516, 9900 → 4316); the monthly ones have none.
      const normal = { paid_entry_monthly_v1: 699, highest_paid_monthly_v1: 1199, paid_entry_annual_v1: 4900, highest_paid_annual_v1: 9900 };
      const beta = { paid_entry_annual_v1: { amountMinor: 2516, listMinor: 8388 }, highest_paid_annual_v1: { amountMinor: 4316, listMinor: 14388 } };
      h.adapter.getCheckoutOffer = offerId => Object.freeze({ id: offerId, planId: offerId.startsWith('highest') ? 'highest_paid' : 'paid_entry', amountMinor: normal[offerId], priceFromProvider: offerId.includes('annual') });
      h.adapter.betaPrice = offerId => beta[offerId] || null;
      const at = iso => createPersistentCheckoutService({ pool, externalWaitPool, adapter: h.adapter, allowedCallbackOrigins: ['https://app.beatgaler.test'], providerCallTimeoutMs: 500, now: () => new Date(iso) });
      const open = at('2027-04-02T12:00:00Z');
      const seen = (userId, requestId, amountMinor, offerId = 'paid_entry_annual_v1') => { const input = checkoutInput(userId, requestId, offerId); return { ...input, request: { ...input.request, amountMinor } }; };

      await open.createSession(seen(tester, 'request_beta_001', 2516));
      await open.createSession(seen(former, 'request_beta_002', 4316, 'highest_paid_annual_v1'));
      // Anyone else who sends the beta price is refused before Polar; at the normal price they buy as always.
      await expectCode(open.createSession(seen(other, 'request_beta_003', 2516)), 'BILLING_OFFER_PRICE_CHANGED');
      await open.createSession(seen(other, 'request_beta_004', 4900));
      assert.deepEqual(h.calls.map(call => [call.userId, call.betaTester]), [[tester, true], [former, true], [other, false]]);
      // A beta tester whose page still shows the normal price is not charged 4900 behind a 2516 payment page: the page reloads its prices.
      const second = await newUser('beta_second');
      await pool.query(`INSERT INTO entitlements(id,user_id,plan_id,source,source_key,starts_at,expires_at)
        VALUES($1,$2,'paid_entry','beta_tester','beta',now() - interval '90 days',now() + interval '1 day')`, [`beta_${second}`, second]);
      await expectCode(open.createSession(seen(second, 'request_beta_005', 4900)), 'BILLING_OFFER_PRICE_CHANGED');
      // By the month a beta tester pays the normal price.
      await open.createSession(seen(second, 'request_beta_006', 699, 'paid_entry_monthly_v1'));
      assert.equal(h.calls.at(-1).betaTester, false);

      // Outside the window (the day before, the day after) a beta tester pays the normal price, whatever Polar still allows.
      for (const [index, day] of ['2027-03-31T23:59:59Z', '2027-04-15T00:00:00Z'].entries()) {
        const late = await newUser(`beta_late_${index}`);
        await pool.query(`INSERT INTO entitlements(id,user_id,plan_id,source,source_key,starts_at,expires_at)
          VALUES($1,$2,'paid_entry','beta_tester','beta',now() - interval '90 days',now() - interval '1 day')`, [`beta_${late}`, late]);
        await expectCode(at(day).createSession(seen(late, `request_beta_1${index}0`, 2516)), 'BILLING_OFFER_PRICE_CHANGED');
        await at(day).createSession(seen(late, `request_beta_1${index}1`, 4900));
        assert.equal(h.calls.at(-1).betaTester, false);
      }
    });

    await t.test('Free can open Highest Paid without acquiring Paid access', async () => {
      const userId = await newUser('highest');
      const access = createAccessRuntime({ pool });
      const before = await access.resolveUserPlan({ id: userId });
      const h = adapterHarness();
      const result = await makeService(pool, externalWaitPool, h.adapter).createSession(
        checkoutInput(userId, 'request_highest_001', 'highest_paid_monthly_v1'),
      );
      const after = await access.resolveUserPlan({ id: userId });
      assert.equal(before.effective_plan_id, 'free');
      assert.equal(after.effective_plan_id, 'free');
      assert.equal(result.state, 'OPEN');
      assert.equal(result.entitlementGranted, false);
      assert.equal(h.calls[0].offerId, 'highest_paid_monthly_v1');
      const subscriptions = await pool.query('SELECT count(*)::int AS n FROM billing_subscription_state WHERE user_id=$1', [userId]);
      const grants = await pool.query('SELECT count(*)::int AS n FROM entitlements WHERE user_id=$1', [userId]);
      assert.equal(subscriptions.rows[0].n, 0);
      assert.equal(grants.rows[0].n, 0);
    });

    await t.test('HTTP route uses authenticated identity, rejects client authority, and scopes reads', async () => {
      const userA = await newUser('route_a');
      const userB = await newUser('route_b');
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      const handlers = createCheckoutHandlers({
        getUser: req => req.authUser || null,
        getActor: req => (req.authUser ? actorOf(req.authUser.id) : null),
        currentCheckout: () => ({ service, callbackUrls: callbacks }),
      });
      async function invoke(handler, req) {
        const res = {
          statusCode: 200,
          status(code) { this.statusCode = code; return this; },
          json(body) { this.body = body; return this; },
        };
        await handler(req, res);
        return res;
      }
      const body = { offerId: 'paid_entry_monthly_v1', requestId: 'request_route_001' };
      const created = await invoke(handlers.create, { authUser: { id: userA, email: `${userA}@example.invalid` }, body });
      assert.equal(created.statusCode, 200);
      assert.equal(created.body.checkout.state, 'OPEN');
      assert.equal(h.calls.length, 1);
      assert.equal(h.calls[0].userId, userA);
      assert.deepEqual([h.calls[0].successUrl, h.calls[0].returnUrl], [callbacks.successUrl, callbacks.returnUrl]);
      const retried = await invoke(handlers.create, { authUser: { id: userA }, body });
      assert.equal(retried.body.checkout.checkoutId, created.body.checkout.checkoutId);
      assert.equal(retried.body.checkout.recovered, true);
      assert.equal(h.calls.length, 1);
      const otherPlan = await invoke(handlers.create, { authUser: { id: userA },
        body: { offerId: 'highest_paid_monthly_v1', requestId: 'request_route_002' } });
      assert.equal(otherPlan.statusCode, 200);
      assert.equal(otherPlan.body.checkout.offerId, 'highest_paid_monthly_v1');
      h.polar.status = 'confirmed';
      const paying = await invoke(handlers.create, { authUser: { id: userA }, body: { ...body, requestId: 'request_route_003' } });
      assert.deepEqual([paying.statusCode, paying.body.code], [409, 'BILLING_CHECKOUT_PAYMENT_PROCESSING']);
      assert.doesNotMatch(JSON.stringify(paying.body), /polar\.test/);
      for (const extra of [{ userId: userB }, { productId: 'fake' }, { priceId: 'fake' },
        { amount: 1 }, { currency: 'EUR' }, { successUrl: 'https://attacker.example/' }]) {
        const rejected = await invoke(handlers.create, { authUser: { id: userA }, body: { ...body, ...extra } });
        assert.equal(rejected.statusCode, 400);
      }
      const otherRead = await invoke(handlers.get, { authUser: { id: userB }, params: { requestId: body.requestId } });
      assert.equal(otherRead.statusCode, 404);
      const ownRead = await invoke(handlers.get, { authUser: { id: userA }, params: { requestId: body.requestId } });
      assert.equal(ownRead.body.checkout.checkoutId, created.body.checkout.checkoutId);
      const unauthenticated = await invoke(handlers.create, { body });
      assert.equal(unauthenticated.statusCode, 401);
    });

    await t.test('two tabs with different requestIds leave one unresolved checkout: the same plan shares it, another plan replaces it', async () => {
      const userId = await newUser('two_tabs');
      const h = adapterHarness({ createDelayMs: 40 });
      const service = makeService(pool, externalWaitPool, h.adapter);

      const first = service.createSession(checkoutInput(userId, 'request_tab_001'));
      await delay(5);
      const same = service.createSession(checkoutInput(userId, 'request_tab_002'));
      const other = service.createSession(checkoutInput(userId, 'request_tab_003', 'highest_paid_monthly_v1'));

      const [a, b, c] = await Promise.all([first, same, other]);
      assert.equal(b.checkoutId, a.checkoutId);
      assert.notEqual(c.checkoutId, a.checkoutId);
      assert.deepEqual([a.recovered, b.recovered, c.recovered], [false, true, false]);
      assert.equal(h.calls.length, 2);
      const rows = await pool.query('SELECT offer_id,state FROM billing_checkout_requests WHERE user_id=$1 ORDER BY state', [userId]);
      assert.deepEqual(rows.rows, [
        { offer_id: 'paid_entry_monthly_v1', state: 'EXPIRED' }, { offer_id: 'highest_paid_monthly_v1', state: 'OPEN' },
      ]);
    });

    const statesOf = async userId => (await pool.query(
      'SELECT request_id,state,last_error_code FROM billing_checkout_requests WHERE user_id=$1 ORDER BY created_at,request_id', [userId])).rows;
    const subscribe = (client, userId) => client.query(`
      INSERT INTO billing_subscription_state(
        user_id,provider,provider_environment,provider_subscription_id,offer_id,
        plan_id,status,current_period_start,current_period_end,paid_through
      ) VALUES ($1,'polar','sandbox',$2,'paid_entry_monthly_v1','paid_entry','active',now(),now()+interval '30 days',now()+interval '30 days')
    `, [userId, `polar_sub_${userId}`]);

    for (const status of ['expired', 'failed']) {
      await t.test(`an abandoned checkout that Polar reports ${status} is closed and another plan can be bought`, async () => {
        const userId = await newUser(`abandoned_${status}`);
        const h = adapterHarness();
        const service = makeService(pool, externalWaitPool, h.adapter);
        const old = await service.createSession(checkoutInput(userId, 'request_old_001'));

        h.polar.status = status;
        const bought = await service.createSession(checkoutInput(userId, 'request_new_001', 'highest_paid_monthly_v1'));
        assert.deepEqual(h.polar.reads, [old.checkoutId]);
        assert.equal(bought.state, 'OPEN');
        assert.equal(bought.recovered, false);
        assert.equal(h.calls.length, 2);
        assert.deepEqual(await statesOf(userId), [
          { request_id: 'request_old_001', state: 'EXPIRED', last_error_code: `POLAR_CHECKOUT_${status.toUpperCase()}` },
          { request_id: 'request_new_001', state: 'OPEN', last_error_code: null },
        ]);
      });
    }

    await t.test('repeating the request of an expired checkout never returns its dead link: it says so, and a new request opens one', async () => {
      const userId = await newUser('stale_link');
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      const input = checkoutInput(userId, 'request_stale_001');
      await service.createSession(input);

      h.polar.status = 'expired';
      await expectCode(service.createSession(input), 'BILLING_CHECKOUT_EXPIRED');
      await expectCode(service.createSession(input), 'BILLING_CHECKOUT_EXPIRED');
      assert.equal(h.calls.length, 1);
      assert.equal((await service.createSession(checkoutInput(userId, 'request_stale_002'))).recovered, false);
      assert.equal(h.calls.length, 2);
    });

    await t.test('choosing another plan, or another price, with a checkout open gives the new one at once; going back works too', async () => {
      const userId = await newUser('other_plan');
      const h = adapterHarness();
      let entryPrice = 699;
      const base = h.adapter.getCheckoutOffer;
      h.adapter.getCheckoutOffer = id => ({ ...base(id), amountMinor: id.startsWith('highest') ? 1199 : entryPrice });
      const service = makeService(pool, externalWaitPool, h.adapter);
      const buy = (requestId, offerId, amountMinor) => {
        const input = checkoutInput(userId, requestId, offerId);
        return service.createSession({ ...input, request: { ...input.request, amountMinor } });
      };
      const entry = await buy('request_plan_001', 'paid_entry_monthly_v1', 699);
      const highest = await buy('request_plan_002', 'highest_paid_monthly_v1', 1199);
      assert.equal(highest.recovered, false);
      assert.notEqual(highest.url, entry.url);
      // The Web remembers the first request of each plan: a replaced one says it is closed and a new one is made.
      await expectCode(buy('request_plan_001', 'paid_entry_monthly_v1', 699), 'BILLING_CHECKOUT_EXPIRED');
      await buy('request_plan_003', 'paid_entry_monthly_v1', 699);
      entryPrice = 799;
      const repriced = await buy('request_plan_004', 'paid_entry_monthly_v1', 799);
      assert.equal(repriced.recovered, false);
      assert.equal(h.calls.length, 4);
      const replaced = { state: 'EXPIRED', last_error_code: 'BILLING_CHECKOUT_REPLACED' };
      assert.deepEqual(await statesOf(userId), [
        { request_id: 'request_plan_001', ...replaced }, { request_id: 'request_plan_002', ...replaced },
        { request_id: 'request_plan_003', ...replaced }, { request_id: 'request_plan_004', state: 'OPEN', last_error_code: null },
      ]);
    });

    await t.test('two clicks at once on another plan with a checkout open create one', async () => {
      const userId = await newUser('two_clicks_open');
      const h = adapterHarness({ createDelayMs: 20 });
      const service = makeService(pool, externalWaitPool, h.adapter);
      await service.createSession(checkoutInput(userId, 'request_open_001'));
      const [a, b] = await Promise.all(['request_open_002', 'request_open_002'].map(requestId =>
        service.createSession(checkoutInput(userId, requestId, 'highest_paid_monthly_v1'))));
      assert.equal(a.url, b.url);
      assert.equal(h.calls.length, 2);
    });

    for (const status of ['confirmed', 'succeeded']) {
      await t.test(`a checkout that Polar reports ${status} never lets another one be created`, async () => {
        const userId = await newUser(`paying_${status}`);
        const h = adapterHarness();
        const service = makeService(pool, externalWaitPool, h.adapter);
        const input = checkoutInput(userId, 'request_paid_001');
        await service.createSession(input);
        h.polar.status = status;
        await expectCode(service.createSession(input), 'BILLING_CHECKOUT_PAYMENT_PROCESSING');
        await expectCode(service.createSession(checkoutInput(userId, 'request_paid_002')), 'BILLING_CHECKOUT_PAYMENT_PROCESSING');
        await expectCode(service.createSession(checkoutInput(userId, 'request_paid_003', 'highest_paid_monthly_v1')),
          'BILLING_CHECKOUT_PAYMENT_PROCESSING');
        assert.equal(h.calls.length, 1);
        // The row stays unresolved: the webhook and the reconciliation still complete it.
        assert.deepEqual((await statesOf(userId)).map(row => row.state), ['OPEN']);
      });
    }

    await t.test('while Polar does not answer, or answers something unknown, nothing is created and a retry works', async () => {
      const userId = await newUser('polar_down');
      const h = adapterHarness();
      // Asking about the old checkout has its own, shorter limit than creating one.
      const service = makeService(pool, externalWaitPool, h.adapter, { providerCallTimeoutMs: 60_000, providerReadTimeoutMs: 40 });
      await service.createSession(checkoutInput(userId, 'request_down_001'));
      const next = checkoutInput(userId, 'request_down_002', 'highest_paid_monthly_v1');
      for (const answer of [() => { throw new Error('polar down'); }, () => new Promise(() => {}), 'something_new', undefined]) {
        h.polar.status = answer;
        await expectCode(service.createSession(next), 'BILLING_CHECKOUT_UNVERIFIED');
      }
      assert.equal(h.calls.length, 1);
      assert.deepEqual((await statesOf(userId)).map(row => row.state), ['OPEN']);
      h.polar.status = 'expired';
      assert.equal((await service.createSession(next)).state, 'OPEN');
      assert.equal(h.calls.length, 2);
    });

    await t.test('two clicks at once on another plan after an expired checkout create one', async () => {
      const userId = await newUser('two_clicks');
      const h = adapterHarness({ createDelayMs: 20 });
      const service = makeService(pool, externalWaitPool, h.adapter);
      const old = await service.createSession(checkoutInput(userId, 'request_clicks_001'));
      h.polar.status = id => (id === old.checkoutId ? 'expired' : 'open');
      const results = await Promise.all(['request_clicks_002', 'request_clicks_002', 'request_clicks_003'].map(requestId =>
        service.createSession(checkoutInput(userId, requestId, 'highest_paid_monthly_v1'))));
      assert.equal(h.calls.length, 2);
      assert.equal(new Set(results.map(result => result.url)).size, 1);
      assert.deepEqual((await statesOf(userId)).map(row => row.state).sort(), ['EXPIRED', 'OPEN']);
    });

    await t.test('a payment applied while another plan is being requested leaves one subscription and no second checkout', async () => {
      const other = 'highest_paid_monthly_v1';
      // The webhook applies the payment (request completed and subscription added in one transaction), like billing-lifecycle.
      const applyPayment = async userId => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query("UPDATE billing_checkout_requests SET state='COMPLETED', completed_at=now() WHERE user_id=$1", [userId]);
          await subscribe(client, userId);
          await client.query('COMMIT');
        } finally { client.release(); }
      };
      // It lands while Polar is being asked, whatever Polar answers.
      for (const answer of ['succeeded', 'expired', 'open']) {
        const userId = await newUser(`race_${answer}`);
        const h = adapterHarness();
        const service = makeService(pool, externalWaitPool, h.adapter);
        await service.createSession(checkoutInput(userId, 'request_race_001'));
        h.polar.status = async () => { await applyPayment(userId); return answer; };
        await expectCode(service.createSession(checkoutInput(userId, 'request_race_002', other)), 'BILLING_CHECKOUT_PAYMENT_PROCESSING');
        await expectCode(service.createSession(checkoutInput(userId, 'request_race_002', other)), 'BILLING_CHECKOUT_SUBSCRIBER_PORTAL_REQUIRED');
        assert.equal(h.calls.length, 1);
        assert.deepEqual((await statesOf(userId)).map(row => row.state), ['COMPLETED']);
      }
      // It lands between the two reads of the request: no unresolved row is left, but the subscription is seen.
      const userId = await newUser('race_reads');
      const h = adapterHarness();
      await makeService(pool, externalWaitPool, h.adapter).createSession(checkoutInput(userId, 'request_race_003'));
      let applied = false;
      const interleaved = { connect: async () => {
        const client = await externalWaitPool.connect();
        return { query: async (sql, values) => {
          if (!applied && /FROM billing_(checkout_requests|subscription_state)/.test(sql)) {
            const result = await client.query(sql, values);
            applied = true;
            await applyPayment(userId);
            return result;
          }
          return client.query(sql, values);
        }, release: error => client.release(error), on: (...args) => client.on(...args), off: (...args) => client.off(...args),
        removeListener: (...args) => client.removeListener(...args) };
      } };
      await expectCode(makeService(pool, interleaved, h.adapter).createSession(checkoutInput(userId, 'request_race_004', other)),
        'BILLING_CHECKOUT_SUBSCRIBER_PORTAL_REQUIRED');
      assert.equal(applied, true);
      assert.equal(h.calls.length, 1);
    });

    await t.test('identical retry returns the durable OPEN result without a provider retry', async () => {
      const userId = await newUser('retry');
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      const input = checkoutInput(userId, 'request_retry_001');

      const first = await service.createSession(input);
      const second = await service.createSession(input);

      assert.equal(h.calls.length, 1);
      assert.equal(second.recovered, true);
      assert.equal(second.checkoutId, first.checkoutId);
      assert.equal(second.url, first.url);
      assert.equal(second.entitlementGranted, false);
    });

    await t.test('same requestId with altered offer is rejected', async () => {
      const userId = await newUser('altered');
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);

      await service.createSession(checkoutInput(userId, 'request_altered_001'));
      await expectCode(
        service.createSession(checkoutInput(userId, 'request_altered_001', 'highest_paid_monthly_v1')),
        'BILLING_CHECKOUT_REQUEST_CONFLICT',
      );
      assert.equal(h.calls.length, 1);
    });

    await t.test('timeout after provider call begins becomes AMBIGUOUS and blocks a second checkout', async () => {
      const userId = await newUser('timeout');
      const h = adapterHarness({ createDelayMs: 80 });
      const service = makeService(pool, externalWaitPool, h.adapter, { providerCallTimeoutMs: 10 });

      await expectCode(
        service.createSession(checkoutInput(userId, 'request_timeout_001')),
        'BILLING_CHECKOUT_AMBIGUOUS',
      );

      const row = await pool.query(
        'SELECT state,last_error_code FROM billing_checkout_requests WHERE user_id=$1 AND request_id=$2',
        [userId, 'request_timeout_001'],
      );
      assert.equal(row.rows[0].state, 'AMBIGUOUS');
      assert.equal(row.rows[0].last_error_code, 'BILLING_CHECKOUT_PROVIDER_TIMEOUT');

      await expectCode(
        service.createSession(checkoutInput(userId, 'request_timeout_002')),
        'BILLING_CHECKOUT_AMBIGUOUS',
      );
      assert.equal(h.calls.length, 1);
      await delay(90);

      // Nobody received that link. While Polar could still hold it open nothing else is created; once expired, buying works again.
      const age = hours => pool.query(`UPDATE billing_checkout_requests SET created_at=now() - make_interval(hours => $2)
        WHERE user_id=$1 AND request_id='request_timeout_001'`, [userId, hours]);
      await age(24);
      await expectCode(service.createSession(checkoutInput(userId, 'request_timeout_002')), 'BILLING_CHECKOUT_AMBIGUOUS');
      await age(26);
      const retry = await makeService(pool, externalWaitPool, adapterHarness().adapter).createSession(checkoutInput(userId, 'request_timeout_002'));
      assert.equal(retry.state, 'OPEN');
    });

    await t.test('definitive pre-create provider failure becomes FAILED, not AMBIGUOUS', async () => {
      const userId = await newUser('precreate_failure');
      const error = new Error('product lookup unavailable');
      error.code = 'POLAR_SANDBOX_PRODUCT_GET_FAILED';
      const h = adapterHarness({ createError: error });
      const service = makeService(pool, externalWaitPool, h.adapter);

      await expectCode(
        service.createSession(checkoutInput(userId, 'request_precreate_001')),
        'BILLING_CHECKOUT_PROVIDER_REJECTED',
      );

      const row = await pool.query(
        'SELECT state,last_error_code FROM billing_checkout_requests WHERE user_id=$1 AND request_id=$2',
        [userId, 'request_precreate_001'],
      );
      assert.deepEqual(row.rows[0], {
        state: 'FAILED',
        last_error_code: 'POLAR_SANDBOX_PRODUCT_GET_FAILED',
      });
      const retryHarness = adapterHarness();
      const retry = await makeService(pool, externalWaitPool, retryHarness.adapter).createSession(
        checkoutInput(userId, 'request_precreate_002'),
      );
      assert.equal(retry.state, 'OPEN');
      assert.equal(retryHarness.calls.length, 1);
    });

    // Polar's own answers, as the pinned SDK and the adapter give them.
    const sdk = require('@polar-sh/sdk');
    const { errors } = require(POLAR_SDK_ENTRY);
    const adapterError = cause => new PolarSandboxAdapterError('Polar sandbox request failed.', 'POLAR_SANDBOX_CHECKOUT_CREATE_FAILED', cause);
    const validation = field => new errors.HTTPValidationError(422, { detail: [{ loc: ['body', field], msg: 'invalid', type: 'value_error' }] });

    await t.test('a refusal from Polar creates nothing and blocks nobody; an outage stays AMBIGUOUS', async () => {
      const userId = await newUser('refused');
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      for (const [index, [cause, code]] of [
        [new sdk.PolarRateLimitError(429, 30), 'BILLING_CHECKOUT_RATE_LIMITED'],
        [validation('customer_email'), 'BILLING_CHECKOUT_EMAIL_REJECTED'],
        [validation('success_url'), 'BILLING_CHECKOUT_PROVIDER_REJECTED'],
        [new sdk.PolarClientError(403, 'Forbidden'), 'BILLING_CHECKOUT_PROVIDER_REJECTED'],
      ].entries()) {
        h.polar.createError = adapterError(cause);
        const error = await service.createSession(checkoutInput(userId, `request_refused_${index}`)).catch(caught => caught);
        assert.deepEqual([error.code, error.details.state], [code, 'FAILED']);
      }
      h.polar.createError = null;
      assert.equal((await service.createSession(checkoutInput(userId, 'request_refused_ok'))).state, 'OPEN');

      for (const cause of [new sdk.PolarServerError(503, 'down'), new sdk.PolarNetworkError('reset')]) {
        const other = await newUser('outage');
        const down = adapterHarness({ createError: adapterError(cause) });
        await expectCode(makeService(pool, externalWaitPool, down.adapter).createSession(checkoutInput(other, 'request_outage_001')),
          'BILLING_CHECKOUT_AMBIGUOUS');
      }
    });

    await t.test('a refusal while changing plan leaves the checkout that was open as it was', async () => {
      const userId = await newUser('refused_change');
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      const input = checkoutInput(userId, 'request_keep_001');
      const open = await service.createSession(input);
      h.polar.createError = adapterError(new sdk.PolarRateLimitError(429));
      await expectCode(service.createSession(checkoutInput(userId, 'request_keep_002', 'highest_paid_monthly_v1')), 'BILLING_CHECKOUT_RATE_LIMITED');
      assert.equal((await service.createSession(input)).url, open.url);
      h.polar.createError = null;
      assert.equal((await service.createSession(checkoutInput(userId, 'request_keep_003', 'highest_paid_monthly_v1'))).recovered, false);
      assert.deepEqual((await statesOf(userId)).map(row => row.state), ['EXPIRED', 'FAILED', 'OPEN']);
    });

    await t.test('a checkout past its time is not handed out even if Polar still calls it open', async () => {
      const userId = await newUser('past_time');
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      const input = checkoutInput(userId, 'request_past_001');
      await service.createSession(input);
      h.polar.expiresAt = new Date(Date.now() + 60_000).toISOString();
      assert.equal((await service.createSession(input)).recovered, true);
      h.polar.expiresAt = new Date(Date.now() - 1_000).toISOString();
      await expectCode(service.createSession(input), 'BILLING_CHECKOUT_EXPIRED');
      assert.equal((await service.createSession(checkoutInput(userId, 'request_past_002'))).recovered, false);
    });

    await t.test('restart recovers OPEN from PostgreSQL without calling provider again', async () => {
      const userId = await newUser('restart_open');
      const firstHarness = adapterHarness();
      const firstService = makeService(pool, externalWaitPool, firstHarness.adapter);
      const input = checkoutInput(userId, 'request_restart_001');
      const created = await firstService.createSession(input);
      assert.equal(firstHarness.calls.length, 1);

      const secondHarness = adapterHarness();
      const restartedService = makeService(pool, externalWaitPool, secondHarness.adapter);
      const recovered = await restartedService.createSession(input);

      assert.equal(secondHarness.calls.length, 0);
      assert.equal(recovered.recovered, true);
      assert.equal(recovered.checkoutId, created.checkoutId);
    });

    await t.test('restart from CREATING becomes AMBIGUOUS instead of blindly recreating', async () => {
      const userId = await newUser('restart_creating');
      const requestId = 'request_crash_001';
      const hash = checkoutRequestHash({
        offerId: 'paid_entry_monthly_v1',
        ...callbacks,
      });
      await pool.query(`
        INSERT INTO billing_checkout_requests(
          user_id,request_id,offer_id,request_hash_sha256,provider,provider_environment,state
        ) VALUES ($1,$2,'paid_entry_monthly_v1',$3,'polar','sandbox','CREATING')
      `, [userId, requestId, hash]);

      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      await expectCode(
        service.createSession(checkoutInput(userId, requestId)),
        'BILLING_CHECKOUT_AMBIGUOUS',
      );
      assert.equal(h.calls.length, 0);

      const row = await pool.query(
        'SELECT state,last_error_code FROM billing_checkout_requests WHERE user_id=$1 AND request_id=$2',
        [userId, requestId],
      );
      assert.deepEqual(row.rows[0], {
        state: 'AMBIGUOUS',
        last_error_code: 'BILLING_CHECKOUT_RECOVERED_CREATING',
      });
    });

    await t.test('customer row bound to another external identity is rejected before provider call', async () => {
      const userId = await newUser('customer_owner');
      await pool.query(`
        INSERT INTO billing_customers(
          id,user_id,provider,provider_environment,provider_customer_id,external_id
        ) VALUES ($1,$2,'polar','sandbox',$3,$4)
      `, [`row_${userId}`, userId, `polar_customer_${userId}`, 'different_beatgaler_user']);

      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      await expectCode(
        service.createSession(checkoutInput(userId, 'request_owner_001')),
        'BILLING_CHECKOUT_CUSTOMER_OWNERSHIP_MISMATCH',
      );
      assert.equal(h.calls.length, 0);
    });

    await t.test('disabled/unknown offer fails before persistence or provider call', async () => {
      const userId = await newUser('offer');
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);

      await expectCode(
        service.createSession(checkoutInput(userId, 'request_offer_001', 'paid_entry_annual_v1')),
        'BILLING_OFFER_DISABLED',
      );
      assert.equal(h.calls.length, 0);

      const count = await pool.query(
        'SELECT count(*)::int AS count FROM billing_checkout_requests WHERE user_id=$1',
        [userId],
      );
      assert.equal(count.rows[0].count, 0);
    });

    await t.test('existing live subscriber must use portal instead of another subscription checkout', async () => {
      const userId = await newUser('subscriber');
      await pool.query(`
        INSERT INTO billing_subscription_state(
          user_id,provider,provider_environment,provider_subscription_id,offer_id,
          plan_id,status,current_period_start,current_period_end,paid_through
        ) VALUES (
          $1,'polar','sandbox',$2,'paid_entry_monthly_v1',
          'paid_entry','active',now(),now()+interval '30 days',now()+interval '30 days'
        )
      `, [userId, `polar_sub_${userId}`]);

      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      await expectCode(
        service.createSession(checkoutInput(userId, 'request_subscriber_001', 'highest_paid_monthly_v1')),
        'BILLING_CHECKOUT_SUBSCRIBER_PORTAL_REQUIRED',
      );
      assert.equal(h.calls.length, 0);
    });

    await t.test('a subscriber cannot reopen an earlier OPEN checkout after activation', async () => {
      const userId = await newUser('activated');
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      const input = checkoutInput(userId, 'request_activated_001');
      await service.createSession(input);
      await pool.query(`
        INSERT INTO billing_subscription_state(
          user_id,provider,provider_environment,provider_subscription_id,offer_id,
          plan_id,status,current_period_start,current_period_end,paid_through
        ) VALUES (
          $1,'polar','sandbox',$2,'paid_entry_monthly_v1',
          'paid_entry','active',now(),now()+interval '30 days',now()+interval '30 days'
        )
      `, [userId, `polar_sub_${userId}`]);
      await expectCode(service.createSession(input), 'BILLING_CHECKOUT_SUBSCRIBER_PORTAL_REQUIRED');
      await expectCode(service.getRequest({ userId, requestId: input.request.requestId }), 'BILLING_CHECKOUT_SUBSCRIBER_PORTAL_REQUIRED');
      assert.equal(h.calls.length, 1);
    });

    await t.test('callback origin is allowlisted server-side', async () => {
      const userId = await newUser('origin');
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      const input = checkoutInput(userId, 'request_origin_001');
      input.successUrl = 'https://attacker.example/success';

      await expectCode(
        service.createSession(input),
        'BILLING_CHECKOUT_CALLBACK_NOT_ALLOWED',
      );
      assert.equal(h.calls.length, 0);
    });
  } finally {
    try {
      await Promise.all([pool?.end(), externalWaitPool?.end()]);
      // A completed pool must release this isolated database without killing
      // backends; a leaked connection should fail the test visibly.
      await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(dbName)}`);
    } finally {
      await admin.end().catch(() => {});
    }
  }
});
