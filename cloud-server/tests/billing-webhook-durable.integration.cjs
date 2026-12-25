'use strict';

const crypto = require('crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const { Client, Pool } = require('pg');
const express = require('express');
const { webhooks } = require('@polar-sh/sdk/2026-04');
const { createAccessRuntime } = require('../access-runtime');
const { createGuardContext, mountAccountRouteGuards, ROUTE_GUARD_TABLE } = require('../account-route-guards');
const { createSessionSecurityRuntime } = require('../session-security');
const { createPolarWebhookRoute, installPolarWebhookRoute } = require('../billing-webhook-route');
const webhookRuntime = require('../billing-webhook-runtime');
const { applyMigrations, listMigrations } = require('../postgres-migrations');
const {
  DurableWebhookError,
  DurableWebhookSignatureError,
  DurableWebhookIdentityError,
  DurableWebhookBindingError,
} = require('../billing-webhook-event');
const { createDurableWebhookInbox } = require('../billing-webhook-durable');

const ADMIN_URL = process.env.BILLING_WEBHOOK_TEST_ADMIN_URL || '';

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function databaseUrl(adminUrl, databaseName) {
  const url = new URL(adminUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

function rawEvent({
  type = 'subscription.active',
  timestamp = '2026-09-11T22:30:00.000Z',
  data = {},
} = {}) {
  return Buffer.from(JSON.stringify({
    type,
    timestamp,
    data: {
      id: 'polar_sub_default',
      customer_id: 'polar_customer_default',
      status: 'active',
      ...data,
    },
  }));
}

function webhookHeaders(eventId, overrides = {}) {
  return {
    'webhook-id': eventId,
    'webhook-timestamp': '1789165800',
    'webhook-signature': 'v1,fixture-signature',
    ...overrides,
  };
}

function adapterHarness(environment = 'sandbox') {
  let verifyCalls = 0;
  return {
    get verifyCalls() { return verifyCalls; },
    adapter: {
      provider: 'polar',
      environment,
      async verifyWebhook({ rawBody, headers }) {
        verifyCalls += 1;
        assert.equal(Buffer.isBuffer(rawBody), true);
        const normalized = Object.fromEntries(
          Object.entries(headers || {}).map(([key, value]) => [String(key).toLowerCase(), String(value)]),
        );
        if (normalized['webhook-signature'] !== 'v1,fixture-signature') {
          const error = new Error('fixture signature rejected');
          error.code = 'POLAR_SANDBOX_WEBHOOK_INVALID';
          throw error;
        }
        return JSON.parse(rawBody.toString('utf8'));
      },
    },
  };
}

function makeService(pool, externalWaitPool, adapter, options = {}) {
  return createDurableWebhookInbox({
    pool, externalWaitPool,
    adapter,
    leaseMs: options.leaseMs || 2_000,
    lockTimeoutMs: options.lockTimeoutMs || 200,
    retryBaseMs: options.retryBaseMs || 10,
    retryMaxMs: options.retryMaxMs || 10,
    maxAttempts: options.maxAttempts || 4,
  });
}

async function expectCode(promise, ErrorClass, code) {
  await assert.rejects(promise, error => {
    assert.equal(error instanceof ErrorClass, true);
    assert.equal(error.code, code);
    return true;
  });
}

function mountSessionAndPolar(app, currentInbox, ctx) {
  const sessionsAtRawParser = [];
  mountAccountRouteGuards(app, ROUTE_GUARD_TABLE, ctx);
  const security = createSessionSecurityRuntime({ sessions: {
    resolve() { assert.fail('Polar must not consult the session authority'); },
  } });
  app.use(security.requestMiddleware);
  installPolarWebhookRoute(app, {
    raw(options) {
      const parse = express.raw(options);
      return (req, res, next) => {
        sessionsAtRawParser.push(req.beatgalerSessionSecurity);
        return parse(req, res, next);
      };
    },
  }, { currentInbox });
  return sessionsAtRawParser;
}

test('Polar reaches the raw parser after the session exemption', async () => {
  const ctx = createGuardContext();
  const app = express();
  const inbox = { async receive() { return { state: 'RECEIVED' }; } };
  const sessionsAtRawParser = mountSessionAndPolar(app, () => inbox, ctx);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/webhooks/polar`, {
      method: 'POST', headers: { authorization: 'Bearer forged' }, body: '{}',
    });
    assert.deepEqual(sessionsAtRawParser, [null], 'session must run and exempt Polar before raw parsing');
    assert.equal(response.status, 202);
    assert.equal((await response.json()).state, 'RECEIVED');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('Billing V1 webhook inbox persists first, deduplicates, retries and recovers leases in PostgreSQL', { skip: !ADMIN_URL }, async t => {
  const suffix = `${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  const dbName = `beatgaler_webhook_v1_${suffix}`.replace(/[^a-zA-Z0-9_]/g, '_');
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

    await pool.query(`
      INSERT INTO users(id,email) VALUES
        ('webhook_user_1','webhook1@example.invalid'),
        ('webhook_user_2','webhook2@example.invalid')
    `);
    await pool.query(`
      INSERT INTO billing_customers(
        id,user_id,provider,provider_environment,provider_customer_id,external_id
      ) VALUES
        ('webhook_customer_row_1','webhook_user_1','polar','sandbox','polar_customer_1','webhook_user_1'),
        ('webhook_customer_row_2','webhook_user_2','polar','sandbox','polar_customer_2','webhook_user_2')
    `);

    async function resetInbox() {
      await pool.query('TRUNCATE billing_webhook_events');
    }

    await t.test('HTTP ingress preserves signed bytes, commits before ACK, and leaves Access Free', async () => {
      await resetInbox();
      const key = Buffer.from('beatgaler-step9-fixture-signing-key');
      const secret = `whsec_${key.toString('base64')}`;
      const adapter = {
        provider: 'polar', environment: 'sandbox',
        verifyWebhook: ({ rawBody, headers }) => webhooks.validateEvent(new Uint8Array(rawBody), headers, secret),
      };
      assert.equal(webhookRuntime.configure({ pool, externalWaitPool, adapter, env: { POLAR_SANDBOX_WEBHOOK_SECRET: secret } }).ready, true);
      // Exercise the same exemption even when the session middleware runs before raw parsing.
      const ctx = createGuardContext();
      const app = express();
      const sessionsAtRawParser = mountSessionAndPolar(app, webhookRuntime.current, ctx);
      app.use(express.json({ limit: '256kb' }));
      app.post('/ordinary-json', (req, res) => res.json(req.body));
      const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      });
      const url = `http://127.0.0.1:${server.address().port}`;
      const access = createAccessRuntime({ pool });
      function signed(raw, eventId) {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = crypto.createHmac('sha256', key)
          .update(`${eventId}.${timestamp}.${raw.toString('utf8')}`).digest('base64');
        return {
          'content-type': 'application/json',
          'webhook-id': eventId,
          'webhook-timestamp': timestamp,
          'webhook-signature': `v1,${signature}`,
        };
      }
      async function deliver(raw, headers) {
        const response = await fetch(`${url}/webhooks/polar`, { method: 'POST', headers, body: raw });
        return { status: response.status, body: await response.json() };
      }
      const raw = Buffer.from(' { "type" : "subscription.active", "timestamp" : "2026-10-09T12:00:00.000Z", "data" : { "id" : "polar_sub_http_1", "customer_id" : "polar_customer_1", "status" : "active" } } ');
      const headers = signed(raw, 'msg_step9_http_1');
      try {
        const before = await access.resolveUserPlan({ id: 'webhook_user_1' });
        const first = await deliver(raw, { ...headers, authorization: 'Bearer forged', cookie: '__Host-beatgaler_session=forged' });
        assert.deepEqual(sessionsAtRawParser, [null], 'session must run and exempt Polar before raw parsing');
        assert.equal(first.status, 202);
        assert.equal(first.body.state, 'RECEIVED');
        assert.equal(first.body.duplicate, false);
        const row = (await pool.query("SELECT state,raw_body_sha256,attempt_count,provider_customer_id FROM billing_webhook_events WHERE event_id='msg_step9_http_1'")).rows[0];
        assert.equal(row.state, 'RECEIVED');
        assert.equal(row.raw_body_sha256, crypto.createHash('sha256').update(raw).digest('hex'));
        assert.equal(row.attempt_count, 0);
        assert.equal(row.provider_customer_id, 'polar_customer_1');
        const after = await access.resolveUserPlan({ id: 'webhook_user_1' });
        assert.equal(before.effective_plan_id, 'free');
        assert.equal(after.effective_plan_id, 'free');
        const retry = await deliver(raw, headers);
        assert.equal(retry.status, 202);
        assert.equal(retry.body.duplicate, true);
        const concurrentRaw = Buffer.from(raw.toString('utf8').replace('polar_sub_http_1', 'polar_sub_http_parallel'));
        const concurrentHeaders = signed(concurrentRaw, 'msg_step9_parallel');
        const parallel = await Promise.all([
          deliver(concurrentRaw, concurrentHeaders), deliver(concurrentRaw, concurrentHeaders),
        ]);
        assert.deepEqual(parallel.map(item => item.status), [202, 202]);
        assert.deepEqual(parallel.map(item => item.body.duplicate).sort(), [false, true]);
        const altered = Buffer.from(raw.toString('utf8').replace('"active"', '"canceled"'));
        assert.equal((await deliver(altered, headers)).status, 403);
        const collision = await deliver(altered, signed(altered, 'msg_step9_http_1'));
        assert.equal(collision.status, 409);
        assert.equal(collision.body.code, 'WEBHOOK_IDENTITY_COLLISION');
        assert.equal((await deliver(raw, { 'content-type': 'application/json' })).status, 403);
        assert.equal((await deliver(raw, {
          'content-type': 'application/json', authorization: 'Bearer forged',
          cookie: '__Host-beatgaler_session=forged',
        })).status, 403);
        assert.equal((await deliver(Buffer.alloc(256 * 1024 + 1, 32), headers)).status, 413);
        const compressed = await deliver(raw, { ...headers, 'content-encoding': 'gzip' });
        assert.equal(compressed.status, 400);
        const secondTenantRaw = Buffer.from(raw.toString('utf8')
          .replace('polar_sub_http_1', 'polar_sub_http_2')
          .replace('polar_customer_1', 'polar_customer_2'));
        assert.equal((await deliver(secondTenantRaw, signed(secondTenantRaw, 'msg_step9_tenant_2'))).status, 202);
        const tenants = await pool.query(`
          SELECT event_id,provider_customer_id,resolved_user_id,state
          FROM billing_webhook_events
          WHERE event_id IN ('msg_step9_http_1','msg_step9_tenant_2')
          ORDER BY event_id
        `);
        assert.deepEqual(tenants.rows.map(row => [row.provider_customer_id, row.resolved_user_id, row.state]), [
          ['polar_customer_1', null, 'RECEIVED'], ['polar_customer_2', null, 'RECEIVED'],
        ]);
        assert.equal((await access.resolveUserPlan({ id: 'webhook_user_2' })).effective_plan_id, 'free');
        const ordinary = await fetch(`${url}/ordinary-json`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"ok":true}',
        });
        assert.deepEqual(await ordinary.json(), { ok: true });
        assert.equal((await pool.query("SELECT count(*)::int AS n FROM billing_webhook_events WHERE event_id='msg_step9_http_1'")).rows[0].n, 1);
        assert.equal((await pool.query("SELECT count(*)::int AS n FROM billing_webhook_events WHERE event_id='msg_step9_parallel'")).rows[0].n, 1);
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    });

    await t.test('failure before commit rolls back; lost ACK and restart deduplicate committed event', async () => {
      await resetInbox();
      const h = adapterHarness();
      const raw = rawEvent({ data: { id: 'polar_sub_restart', customer_id: 'polar_customer_2' } });
      const input = { rawBody: raw, headers: webhookHeaders('msg_step9_restart') };
      let failCommit = true;
      const failingPool = {
        query: (...args) => pool.query(...args),
        async connect() {
          const client = await pool.connect();
          return {
            query(sql, params) {
              if (sql === 'COMMIT' && failCommit) {
                failCommit = false;
                throw new Error('simulated connection failure before commit');
              }
              return client.query(sql, params);
            },
            release() { client.release(); },
          };
        },
      };
      const handler = createPolarWebhookRoute({ currentInbox: () => makeService(failingPool, failingPool, h.adapter) });
      const response = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      };
      await handler({ body: raw, headers: input.headers }, response);
      assert.equal(response.statusCode, 503);
      assert.equal(response.body.code, 'WEBHOOK_INBOX_PERSIST_FAILED');
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM billing_webhook_events WHERE event_id='msg_step9_restart'")).rows[0].n, 0);
      const first = await makeService(pool, externalWaitPool, h.adapter).receive(input);
      assert.equal(first.duplicate, false);
      // Simulate process loss after COMMIT, before the HTTP response reaches Polar.
      const restarted = makeService(pool, externalWaitPool, adapterHarness().adapter);
      const repeated = await restarted.receive(input);
      assert.equal(repeated.duplicate, true);
      assert.equal((await restarted.getEvent('msg_step9_restart')).state, 'RECEIVED');
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM billing_webhook_events WHERE event_id='msg_step9_restart'")).rows[0].n, 1);
    });

    await t.test('invalid signature fails before durable persistence', async () => {
      await resetInbox();
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      await expectCode(
        service.receive({
          rawBody: rawEvent({ data: { id: 'polar_sub_sig' } }),
          headers: webhookHeaders('msg_signature_bad', { 'webhook-signature': 'v1,bad' }),
        }),
        DurableWebhookSignatureError,
        'WEBHOOK_INVALID_SIGNATURE',
      );
      const count = await pool.query('SELECT count(*)::int AS count FROM billing_webhook_events');
      assert.equal(count.rows[0].count, 0);
    });

    await t.test('valid raw body is committed as RECEIVED before receive returns', async () => {
      await resetInbox();
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      const raw = Buffer.from('{"type":"subscription.active","timestamp":"2026-09-11T22:30:00.000Z","data":{"id":"polar_sub_receive","customer_id":"polar_customer_1","status":"active","secret":"must-not-persist","card_number":"4242424242424242"}}');
      const result = await service.receive({ rawBody: raw, headers: webhookHeaders('msg_receive_1') });

      assert.deepEqual(result, {
        accepted: true,
        persisted: true,
        duplicate: false,
        eventId: 'msg_receive_1',
        state: 'RECEIVED',
        entitlementGranted: false,
      });

      const row = (await pool.query(`
        SELECT provider,provider_environment,state,raw_body_sha256,validated_payload,
               resolved_user_id,received_at,processing_lease_owner
        FROM billing_webhook_events
        WHERE provider='polar' AND provider_environment='sandbox' AND event_id='msg_receive_1'
      `)).rows[0];
      assert.equal(row.provider, 'polar');
      assert.equal(row.provider_environment, 'sandbox');
      assert.equal(row.state, 'RECEIVED');
      assert.equal(row.raw_body_sha256, crypto.createHash('sha256').update(raw).digest('hex'));
      assert.equal(row.resolved_user_id, null);
      assert.equal(row.processing_lease_owner, null);
      assert.ok(row.received_at);
      const payloadText = JSON.stringify(row.validated_payload);
      assert.equal(payloadText.includes('must-not-persist'), false);
      assert.equal(payloadText.includes('4242424242424242'), false);
      assert.equal(row.validated_payload.data.id, 'polar_sub_receive');
    });

    await t.test('same webhook-id and exact verified bytes deduplicate without resetting state', async () => {
      await resetInbox();
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      const raw = rawEvent({ data: { id: 'polar_sub_duplicate', customer_id: 'polar_customer_1' } });
      const input = { rawBody: raw, headers: webhookHeaders('msg_duplicate_1') };
      const first = await service.receive(input);
      const second = await service.receive(input);
      assert.equal(first.duplicate, false);
      assert.equal(second.duplicate, true);
      assert.equal(second.state, 'RECEIVED');
      const count = await pool.query(`
        SELECT count(*)::int AS count FROM billing_webhook_events
        WHERE provider='polar' AND provider_environment='sandbox' AND event_id='msg_duplicate_1'
      `);
      assert.equal(count.rows[0].count, 1);
    });

    await t.test('same provider delivery ID is isolated between sandbox and production', async () => {
      await resetInbox();
      const sandbox = makeService(pool, externalWaitPool, adapterHarness('sandbox').adapter);
      const production = makeService(pool, externalWaitPool, adapterHarness('production').adapter);
      const raw = rawEvent({ data: { id: 'polar_sub_cross_env', customer_id: 'polar_customer_1' } });
      const input = { rawBody: raw, headers: webhookHeaders('msg_cross_env_1') };

      assert.equal((await sandbox.receive(input)).duplicate, false);
      assert.equal((await production.receive(input)).duplicate, false);

      const rows = await pool.query(`
        SELECT provider_environment,state
        FROM billing_webhook_events
        WHERE provider='polar' AND event_id='msg_cross_env_1'
        ORDER BY provider_environment
      `);
      assert.deepEqual(rows.rows, [
        { provider_environment: 'production', state: 'RECEIVED' },
        { provider_environment: 'sandbox', state: 'RECEIVED' },
      ]);
      assert.equal((await sandbox.getEvent('msg_cross_env_1')).environment, 'sandbox');
      assert.equal((await production.getEvent('msg_cross_env_1')).environment, 'production');
    });

    await t.test('reused webhook-id with altered signed content is an identity collision within one environment', async () => {
      await resetInbox();
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      await service.receive({
        rawBody: rawEvent({ data: { id: 'polar_sub_collision', customer_id: 'polar_customer_1', status: 'active' } }),
        headers: webhookHeaders('msg_collision_1'),
      });
      await expectCode(
        service.receive({
          rawBody: rawEvent({ data: { id: 'polar_sub_collision', customer_id: 'polar_customer_1', status: 'canceled' } }),
          headers: webhookHeaders('msg_collision_1'),
        }),
        DurableWebhookIdentityError,
        'WEBHOOK_IDENTITY_COLLISION',
      );
      const row = (await pool.query(`
        SELECT state,validated_payload FROM billing_webhook_events
        WHERE provider='polar' AND provider_environment='sandbox' AND event_id='msg_collision_1'
      `)).rows[0];
      assert.equal(row.state, 'RECEIVED');
      assert.equal(row.validated_payload.data.status, 'active');
    });

    await t.test('missing Standard Webhooks identity never reaches the inbox', async () => {
      await resetInbox();
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      await expectCode(
        service.receive({
          rawBody: rawEvent({ data: { id: 'polar_sub_no_id' } }),
          headers: {
            'webhook-timestamp': '1789165800',
            'webhook-signature': 'v1,fixture-signature',
          },
        }),
        DurableWebhookError,
        'WEBHOOK_INVALID_EVENT',
      );
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM billing_webhook_events')).rows[0].count, 0);
    });

    await t.test('unsupported verified event is persisted first and then becomes IGNORED', async () => {
      await resetInbox();
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      await service.receive({
        rawBody: rawEvent({ type: 'benefit.created', data: { id: 'polar_benefit_1', customer_id: 'polar_customer_1' } }),
        headers: webhookHeaders('msg_unsupported_1'),
      });
      const processed = await service.processNext({ workerId: 'worker-ignore', handlers: {} });
      assert.equal(processed.eventId, 'msg_unsupported_1');
      assert.equal(processed.state, 'IGNORED');
      assert.equal(processed.lastErrorCode, 'WEBHOOK_EVENT_UNSUPPORTED');
      assert.ok(processed.processedAt);
    });

    await t.test('processing resolves only trusted bindings and commits handler mutation with PROCESSED', async () => {
      await resetInbox();
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      await service.receive({
        rawBody: rawEvent({ data: { id: 'polar_sub_bound', customer_id: 'polar_customer_1' } }),
        headers: webhookHeaders('msg_bound_1'),
      });

      const processed = await service.processNext({
        workerId: 'worker-bound',
        handlers: {
          'subscription.active': async (client, context) => {
            assert.equal(context.resolvedUserId, 'webhook_user_1');
            await client.query(`
              INSERT INTO audit_events(id,actor_user_id,event_type,subject_type,subject_id,details)
              VALUES ('audit_webhook_bound','webhook_user_1','billing_webhook_test','subscription',$1,'{}'::jsonb)
            `, [context.event.subjectId]);
          },
        },
      });

      assert.equal(processed.state, 'PROCESSED');
      assert.equal(processed.resolvedUserId, 'webhook_user_1');
      assert.equal((await pool.query("SELECT count(*)::int AS count FROM audit_events WHERE id='audit_webhook_bound'")).rows[0].count, 1);
    });

    await t.test('prepare runs before SQL apply transaction and retry succeeds without raw error persistence', async () => {
      await resetInbox();
      await pool.query("DELETE FROM audit_events WHERE id='audit_webhook_retry'");
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter, { retryBaseMs: 5, retryMaxMs: 5 });
      await service.receive({
        rawBody: rawEvent({ data: { id: 'polar_sub_retry', customer_id: 'polar_customer_1' } }),
        headers: webhookHeaders('msg_retry_1'),
      });

      let prepares = 0;
      const handler = {
        async prepare(context) {
          prepares += 1;
          assert.equal(context.resolvedUserId, 'webhook_user_1');
          if (prepares === 1) {
            const error = new Error('SECRET_PROVIDER_RESPONSE_should_never_be_persisted');
            error.code = 'TEMP_PROVIDER_UNAVAILABLE';
            throw error;
          }
          return { providerState: 'active' };
        },
        async apply(client, context, prepared) {
          assert.equal(prepared.providerState, 'active');
          await client.query(`
            INSERT INTO audit_events(id,actor_user_id,event_type,subject_type,subject_id,details)
            VALUES ('audit_webhook_retry',$1,'billing_webhook_retry','subscription',$2,'{}'::jsonb)
          `, [context.resolvedUserId, context.event.subjectId]);
        },
      };

      await assert.rejects(
        service.processNext({ workerId: 'worker-retry-a', handlers: { 'subscription.active': handler } }),
        error => error.code === 'TEMP_PROVIDER_UNAVAILABLE',
      );
      const failed = await service.getEvent('msg_retry_1');
      assert.equal(failed.state, 'FAILED');
      assert.equal(failed.lastErrorCode, 'TEMP_PROVIDER_UNAVAILABLE');
      const persistedError = (await pool.query(`
        SELECT last_error_redacted FROM billing_webhook_events
        WHERE provider='polar' AND provider_environment='sandbox' AND event_id='msg_retry_1'
      `)).rows[0].last_error_redacted;
      assert.equal(persistedError.includes('SECRET_PROVIDER_RESPONSE'), false);

      await pool.query(`
        UPDATE billing_webhook_events SET next_attempt_at=now()-interval '1 second'
        WHERE provider='polar' AND provider_environment='sandbox' AND event_id='msg_retry_1'
      `);
      const retried = await service.processNext({ workerId: 'worker-retry-b', handlers: { 'subscription.active': handler } });
      assert.equal(retried.state, 'PROCESSED');
      assert.equal(retried.attemptCount, 2);
      assert.equal(prepares, 2);
      assert.equal((await pool.query("SELECT count(*)::int AS count FROM audit_events WHERE id='audit_webhook_retry'")).rows[0].count, 1);
    });

    await t.test('PROCESSING lease survives process loss and can be reclaimed only after expiry', async () => {
      await resetInbox();
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter, { leaseMs: 60_000 });
      await service.receive({
        rawBody: rawEvent({ data: { id: 'polar_sub_crash', customer_id: 'polar_customer_1' } }),
        headers: webhookHeaders('msg_crash_1'),
      });

      const first = await service.claimNext('worker-crashed');
      assert.equal(first.state, 'PROCESSING');
      assert.equal(first.attemptCount, 1);
      assert.equal(first.leaseOwner, 'worker-crashed');
      assert.equal(await service.claimNext('worker-too-early'), null);

      await pool.query(`
        UPDATE billing_webhook_events SET processing_lease_until=now()-interval '1 second'
        WHERE provider='polar' AND provider_environment='sandbox' AND event_id='msg_crash_1'
      `);
      const recovered = await service.claimNext('worker-after-restart');
      assert.equal(recovered.eventId, 'msg_crash_1');
      assert.equal(recovered.state, 'PROCESSING');
      assert.equal(recovered.attemptCount, 2);
      assert.equal(recovered.leaseOwner, 'worker-after-restart');
    });

    await t.test('new receipts do not wait for an unrelated in-flight processing lease', async () => {
      await resetInbox();
      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter, { leaseMs: 60_000 });
      await service.receive({
        rawBody: rawEvent({ data: { id: 'polar_sub_inflight', customer_id: 'polar_customer_1' } }),
        headers: webhookHeaders('msg_inflight_1'),
      });
      await service.claimNext('worker-inflight');

      const second = await service.receive({
        rawBody: rawEvent({ data: { id: 'polar_sub_second', customer_id: 'polar_customer_1' } }),
        headers: webhookHeaders('msg_inflight_2'),
      });
      assert.equal(second.state, 'RECEIVED');
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM billing_webhook_events')).rows[0].count, 2);
    });

    await t.test('contradictory trusted customer/subscription bindings fail closed and remain retryable', async () => {
      await resetInbox();
      await pool.query(`
        INSERT INTO billing_subscription_state(
          user_id,provider,provider_environment,provider_subscription_id,offer_id,
          plan_id,status,current_period_start,current_period_end,paid_through
        ) VALUES (
          'webhook_user_2','polar','sandbox','polar_sub_conflict','paid_entry_monthly_v1',
          'paid_entry','active',now(),now()+interval '30 days',now()+interval '30 days'
        )
        ON CONFLICT(user_id) DO UPDATE SET
          provider='polar', provider_environment='sandbox', provider_subscription_id='polar_sub_conflict',
          offer_id='paid_entry_monthly_v1', plan_id='paid_entry', status='active',
          current_period_start=now(), current_period_end=now()+interval '30 days', paid_through=now()+interval '30 days'
      `);

      const h = adapterHarness();
      const service = makeService(pool, externalWaitPool, h.adapter);
      await service.receive({
        rawBody: rawEvent({ data: { id: 'polar_sub_conflict', customer_id: 'polar_customer_1' } }),
        headers: webhookHeaders('msg_binding_conflict_1'),
      });

      await expectCode(
        service.processNext({
          workerId: 'worker-conflict',
          handlers: { 'subscription.active': async () => assert.fail('handler must not run') },
        }),
        DurableWebhookBindingError,
        'WEBHOOK_BINDING_CONFLICT',
      );
      const row = await service.getEvent('msg_binding_conflict_1');
      assert.equal(row.state, 'FAILED');
      assert.equal(row.lastErrorCode, 'WEBHOOK_BINDING_CONFLICT');
      assert.ok(row.nextAttemptAt);
    });
  } finally {
    try {
      await Promise.all([pool?.end(), externalWaitPool?.end()]);
      await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(dbName)}`);
    } finally {
      await admin.end().catch(() => {});
    }
  }
});
