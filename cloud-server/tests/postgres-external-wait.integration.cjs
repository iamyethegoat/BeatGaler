'use strict';

const sessionHashOf = userId => require('node:crypto').createHash('sha256').update(`session:${userId}`).digest('hex');

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { Pool } = require('pg');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { applyMigrations } = require('../postgres-migrations');
const { createPostgresPool } = require('../postgres-runtime-config');
const { createPersistentCheckoutService } = require('../billing-checkout-persistent');
const { createBillingReconciliationService } = require('../billing-reconciliation');
const { createDurableWebhookInbox } = require('../billing-webhook-durable');
const { createBillingLifecycle } = require('../billing-lifecycle');
const { createDirectVaultAssignmentStore } = require('../direct-vault-assignment');
const { createCatalogAuthority } = require('../catalog/authority');
const { createNativeTransportProvisioner } = require('../catalog/native-transport-provisioning');

const provider = { provider: 'polar', environment: 'sandbox' };
const eventType = 'subscription.active';
const kinds = ['checkout', 'reconcile', 'webhook', 'direct'];
const waitMax = kinds.length;

function providerGate(expected) {
  const entered = Promise.withResolvers();
  const unblocked = Promise.withResolvers();
  const calls = [];
  return {
    entered: entered.promise, release: unblocked.resolve, calls,
    async pause(key) {
      calls.push(key);
      if (calls.length === expected) entered.resolve();
      await unblocked.promise;
    },
  };
}

async function beforeDeadline(work, message, ms = 2000) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

test('aislamiento y serialización de las esperas externas con PostgreSQL efímero', async t => {
  const { url } = runnerDatabase();
  const env = {
    DATABASE_URL: url, BEATGALER_POSTGRES_ENABLED: 'true', BEATGALER_POSTGRES_SSL_MODE: 'disable',
    BEATGALER_POSTGRES_POOL_MAX: '2', BEATGALER_POSTGRES_EXTERNAL_WAIT_POOL_MAX: String(waitMax),
    BEATGALER_POSTGRES_CONNECT_TIMEOUT_MS: '1000',
  };
  const pool = createPostgresPool(Pool, env);
  const externalWaitPool = createPostgresPool(Pool, env, { externalWait: true });
  // Otro pool y otros servicios equivalen a otro proceso: ahí solo serializa el advisory lock de PostgreSQL.
  const otherProcessWaitPool = createPostgresPool(Pool, env, { externalWait: true });
  t.after(() => Promise.all([pool.end(), externalWaitPool.end(), otherProcessWaitPool.end()]));
  await applyMigrations(pool);
  await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20') ON CONFLICT DO NOTHING");
  await pool.query(
    "INSERT INTO catalog_native_activation(environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory) VALUES ('lab', 'wait-run', '[\"Bot20\"]', 'FRESH_BOTS', $1, '[]')",
    ['a'.repeat(64)],
  );
  await pool.query("INSERT INTO users(id, email) VALUES ('probe_user', 'probe@example.test')");
  await pool.query('CREATE TABLE test_wait_probes (id text PRIMARY KEY)');
  await pool.query('CREATE TABLE test_wait_applied_events (id text PRIMARY KEY)');
  const authority = createCatalogAuthority({ pool, env: { BEATGALER_CATALOG_NATIVE_ENABLED: 'true' }, controlPlaneAuthority: 'postgres' });
  let serial = 0;

  async function seed(kind) {
    const n = ++serial;
    const id = kind + '_' + n;
    const email = id + '@example.test';
    await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [id, email]);
    // E5 §8: el checkout admite al actor; cada usuario sembrado tiene una sesión viva.
    await pool.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at)
      VALUES ($1, $2, now(), now() + interval '1 hour')`, [sessionHashOf(id), id]);
    if (kind === 'direct') {
      await pool.query("INSERT INTO vaults(id, user_id, telegram_chat_id, transport_bot_id, index_bootstrap_pending) VALUES ($1, $2, $3, 'Bot20', true)",
        ['v-' + id, id, '-100' + (10000 + n)]);
      await authority.provisionLibrary({ userId: id });
      // Ola 2: provisionLibrary ya no registra chat. El aprovisionamiento por chat (D13, de S8) aún lo exige: aquí es una
      // biblioteca anterior a la Ola 2, con su chat CURRENT.
      await pool.query("INSERT INTO catalog_library_chats(provider, chat_id, user_id, vault_id, state) VALUES ('telegram', $1, $2, $3, 'CURRENT')",
        ['-100' + (10000 + n), id, 'v-' + id]);
    }
    return { id, email };
  }

  function services(gate, waitPool = externalWaitPool) {
    const adapter = {
      ...provider,
      getCheckoutOffer: id => ({ id }),
      async createCheckout({ userId }) {
        await gate.pause('checkout:' + userId);
        return { id: 'checkout_' + userId, url: 'https://sandbox.polar.test/checkout/' + userId };
      },
      async listSubscriptionsForUser({ userId }) { await gate.pause('reconcile:' + userId); return []; },
      async listOrdersForUser() { return []; },
      async verifyWebhook({ rawBody }) { return JSON.parse(rawBody.toString('utf8')); },
      catalog: { providerEnvironment: provider.environment, offers: {} },
      async getSubscription(subject) { await gate.pause('webhook:' + subject.slice('subscription_'.length)); },
      getOrder() { assert.fail('Este fixture no entrega eventos de orden'); },
    };
    const checkout = createPersistentCheckoutService({ pool, externalWaitPool: waitPool, adapter,
      allowedCallbackOrigins: ['https://app.example.test'] });
    const reconciliation = createBillingReconciliationService({ pool, externalWaitPool: waitPool, adapter, lifecycle: {} });
    const lifecycle = createBillingLifecycle({ adapter });
    const inbox = createDurableWebhookInbox({ pool, externalWaitPool: waitPool, adapter, lockTimeoutMs: 5000, leaseMs: 30000 });
    let workers = 0;
    const assignmentStore = createDirectVaultAssignmentStore(pool, waitPool);
    const provisioner = createNativeTransportProvisioner({ pool, assignmentStore,
      transport: { async ensureCatalogBotMembership({ chatId, botId }) {
        await gate.pause('direct:' + chatId);
        return { ready: true, botId };
      } } });
    return {
      inbox,
      async receive(id, customerId) {
        return inbox.receive({
          rawBody: Buffer.from(JSON.stringify({ type: eventType, timestamp: new Date().toISOString(),
            data: { id: 'subscription_' + id, customer_id: customerId } })),
          headers: { 'webhook-id': id, 'webhook-signature': 'offline-fixture', 'webhook-timestamp': '1' },
        });
      },
      checkout: user => checkout.createSession({ actor: { userId: user.id, sessionHash: sessionHashOf(user.id) }, request: { offerId: 'paid_entry_monthly_v1', requestId: 'request_' + user.id },
        successUrl: 'https://app.example.test/success', returnUrl: 'https://app.example.test/return' }),
      reconcile: user => reconciliation.reconcileUser({ userId: user.id, reconciliationId: 'reconcile_' + user.id }),
      direct: user => provisioner.ensureForUser({ userId: user.id }),
      webhook: () => inbox.processNext({ workerId: 'worker_' + ++workers, handlers: { [eventType]: {
        prepare: lifecycle.handlers[eventType].prepare,
        async apply(client, { event }) { await client.query('INSERT INTO test_wait_applied_events(id) VALUES ($1)', [event.eventId]); },
      } } }),
    };
  }

  async function confirmPrincipalIsFree(prefix) {
    const work = [];
    for (let index = 0; index < 6; index += 1) {
      const id = prefix + '_' + index;
      work.push(pool.query('SELECT id FROM users WHERE id=$1', ['probe_user'])
        .then(result => assert.equal(result.rows[0].id, 'probe_user')));
      work.push((async () => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('INSERT INTO test_wait_probes(id) VALUES ($1)', [id]);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally { client.release(); }
      })());
    }
    await beforeDeadline(Promise.all(work), 'Las operaciones concurrentes del pool principal se quedaron esperando capacidad');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM test_wait_probes WHERE left(id, $1)=$2',
      [prefix.length + 1, prefix + '_'])).rows[0].n, 6);
  }

  for (const scenario of [...kinds, 'mezcla']) {
    await t.test('pool principal disponible con espera saturada por ' + scenario, async () => {
      const gate = providerGate(waitMax);
      const work = services(gate);
      const mix = scenario === 'mezcla' ? kinds : Array(waitMax).fill(scenario);
      const subjects = [];
      for (const kind of mix) {
        const user = await seed(kind);
        if (kind === 'webhook') await work.receive(user.id);
        subjects.push({ kind, user });
      }
      const jobs = subjects.map(({ kind, user }) => work[kind](user));
      const allJobs = Promise.all(jobs);
      try {
        await beforeDeadline(Promise.race([gate.entered, allJobs]), 'Los trabajos no llegaron al proveedor');
        assert.equal(gate.calls.length, waitMax);
        assert.equal(externalWaitPool.idleCount, 0);
        assert.equal(externalWaitPool.totalCount, waitMax);
        await confirmPrincipalIsFree(scenario);

        if (scenario === 'mezcla') {
          const id = 'webhook_after_saturation';
          await work.receive(id);
          const before = await work.inbox.getEvent(id);
          await assert.rejects(work.webhook(), /timeout exceeded when trying to connect/);
          assert.deepEqual(await work.inbox.getEvent(id), before);
          gate.release();
          await allJobs;
          const processed = await work.webhook();
          assert.equal(processed.eventId, id);
          assert.equal(processed.state, 'PROCESSED');
          assert.equal(processed.attemptCount, 1);
          assert.equal(await work.webhook(), null);
          assert.equal(gate.calls.filter(call => call === 'webhook:' + id).length, 1);
          assert.equal((await pool.query('SELECT id FROM test_wait_applied_events WHERE id=$1', [id])).rowCount, 1);
        }
      } finally {
        gate.release();
        await Promise.allSettled(jobs);
      }
      await allJobs;
    });
  }

  async function assertBlockedOnSessionLock() {
    await beforeDeadline((async () => {
      for (let i = 0; i < 75; i += 1) {
        const pending = await pool.query("SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE l.locktype='advisory' AND NOT l.granted AND a.application_name='beatgaler-cloud-external-wait'");
        if (pending.rowCount) return;
        await delay(20);
      }
      assert.fail('No se observó la contención por el mismo advisory lock');
    })(), 'La segunda operación no esperó su advisory lock');
  }

  for (const kind of ['checkout', 'reconcile', 'direct']) {
    await t.test('dos procesos se serializan por la misma clave de ' + kind, async () => {
      const gate = providerGate(1);
      const work = services(gate);
      const otherProcess = services(gate, otherProcessWaitPool);
      const user = await seed(kind);
      const jobs = [];
      try {
        jobs.push(work[kind](user));
        // Observe premature exits too, so a failure cannot mask the gate timeout.
        await beforeDeadline(Promise.race([gate.entered, jobs[0]]), 'No entró el primer trabajo');
        jobs.push(otherProcess[kind](user));
        const pair = Promise.all(jobs);
        await Promise.race([assertBlockedOnSessionLock(), pair]);
        assert.equal(gate.calls.length, 1);
        gate.release();
        const [first, second] = await pair;
        if (kind === 'checkout') {
          assert.equal(first.checkoutId, second.checkoutId);
          assert.equal(second.recovered, true);
        }
        assert.equal(gate.calls.length, kind === 'reconcile' ? 2 : 1);
      } finally {
        gate.release();
        await Promise.allSettled(jobs);
      }
    });
  }

  await t.test('webhook y conciliación comparten la serialización por usuario', async () => {
    const gate = providerGate(1);
    const work = services(gate);
    const user = await seed('reconcile');
    const customerId = 'customer_' + user.id;
    await pool.query("INSERT INTO billing_customers(id, user_id, provider, provider_environment, provider_customer_id, external_id) VALUES ($1,$2,'polar','sandbox',$1,$2)",
      [customerId, user.id]);
    await work.receive('bound_webhook', customerId);
    const webhook = work.webhook();
    let reconciliation;
    try {
      await beforeDeadline(Promise.race([gate.entered, webhook]), 'El webhook no llegó a preparar');
      reconciliation = work.reconcile(user);
      const pair = Promise.all([webhook, reconciliation]);
      await Promise.race([assertBlockedOnSessionLock(), pair]);
      assert.deepEqual(gate.calls, ['webhook:bound_webhook']);
      gate.release();
      const [processed, reconciled] = await pair;
      assert.equal(processed.resolvedUserId, user.id);
      assert.equal(processed.state, 'PROCESSED');
      assert.equal(reconciled.reconciled, true);
    } finally {
      gate.release();
      await Promise.allSettled([webhook, reconciliation]);
    }
  });
});

