'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const express = require('express');
const { recordError, withErrorContext } = require('../error-log');

const SECRETS = {
  password: 'correct-horse-battery', email: 'someone@example.test', cookie: 'bg_session=Zm9vYmFyZm9vYmFyZm9vYmFy',
  purchase: 'https://beatgaler.example/purchase#q1W2e3R4t5Y6u7I8o9P0a1S2d3F4', bot: '123456789:AAEhBOweik6ad9r_QXMENQjcrGbqCr4K-bc',
  row: 'Key (email)=(someone-else@example.test) already exists.',
};

async function captured(run) {
  const original = console.error;
  const lines = [];
  console.error = (...parts) => lines.push(parts.join(' '));
  try { await run(); } finally { console.error = original; }
  return lines.filter(line => line.startsWith('[error] ')).map(line => JSON.parse(line.slice('[error] '.length)));
}

function appThat(fail) {
  const app = express();
  app.use((req, res, next) => {
    res.setHeader('X-Request-Id', 'req-1');
    withErrorContext({ requestId: 'req-1', req }, next);
  });
  app.use(express.json());
  const router = express.Router();
  router.post('/orders/:token', async (req, res) => {
    try { await fail(req); } catch (error) { recordError('store', error); res.status(500).json({ code: 'FAILED' }); }
  });
  app.use('/store/v1', router);
  app.use((error, _req, res, _next) => { recordError('http', error); res.status(400).end(); });
  return app;
}

async function post(app, path, body) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', body,
      headers: { 'content-type': 'application/json', cookie: SECRETS.cookie, authorization: `Bearer ${SECRETS.bot}` } });
  } finally { server.close(); }
}

test('one line per error: same id as the answer, route pattern, code, message, stack and causes, and nothing private', async () => {
  const app = appThat(async req => {
    assert.equal(req.body.password, SECRETS.password);
    const cause = Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'),
      { code: '23505', detail: SECRETS.row });
    throw Object.assign(new Error(`mail to ${SECRETS.email} with ${SECRETS.purchase} by bot${SECRETS.bot} failed for "${SECRETS.password}"`,
      { cause }), { code: 'MAIL_REJECTED', body: req.body, headers: req.headers });
  });
  let answer;
  const entries = await captured(async () => {
    answer = await post(app, '/store/v1/orders/q1W2e3R4t5Y6u7I8o9P0a1S2d3F4?email=someone@example.test', JSON.stringify(SECRETS));
  });
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.requestId, answer.headers.get('x-request-id'));
  assert.deepEqual([entry.area, entry.method, entry.route, entry.code], ['store', 'POST', '/store/v1/orders/:token', 'MAIL_REJECTED']);
  assert.match(entry.message, /^mail to <email> with <url> by .* failed for <value>$/);
  assert.deepEqual(entry.causes, [{ name: 'Error', code: '23505',
    message: 'duplicate key value violates unique constraint "users_email_key"' }]);
  assert.match(entry.stack[0], /error-log\.test\.cjs:\d+:\d+/);
  const text = JSON.stringify(entry);
  for (const [name, secret] of Object.entries(SECRETS)) assert.equal(text.includes(secret), false, name);
  for (const piece of ['q1W2e3R4', 'AAEhBOweik6', 'someone', 'Zm9vYmFy', 'example.test']) assert.equal(text.includes(piece), false, piece);
});

test('a malformed body and a value PostgreSQL rejected are not quoted; an unmatched path is masked', async () => {
  const malformed = await captured(() => post(appThat(), '/purchase/hunter2/abcDEF', `{"password":"hunter2",`));
  assert.deepEqual([malformed[0].message, malformed[0].route], ['invalid syntax', '/purchase/:x/:x']);
  const rejected = await captured(() => post(appThat(async () => {
    throw Object.assign(new Error('invalid input syntax for type uuid: "hunter2"'), { code: '22P02' });
  }), '/store/v1/orders/x', '{}'));
  assert.equal(rejected[0].message, 'invalid input syntax for type uuid: <value>');
});

test('an error that climbs through the layers is written once; the stack of a repeated failure is not repeated', async () => {
  const root = new Error('connect ECONNREFUSED');
  const entries = await captured(async () => {
    recordError('catalog', root);
    recordError('http', new Error('unavailable', { cause: root }));
    for (let i = 0; i < 2; i += 1) recordError('watch', new Error('the same'));
    recordError('watch', 'only text');
    recordError('watch', undefined);
  });
  assert.deepEqual(entries.map(entry => [entry.area, Boolean(entry.stack?.length)]),
    [['catalog', true], ['watch', true], ['watch', false], ['watch', false], ['watch', false]]);
});

test('an unforeseen error of an account route keeps its neutral answer and leaves the reason in the log', async () => {
  const { addRoute } = require('../account-sensitive-http');
  const { createSessionAuthority } = require('../session-authority');
  const pass = () => (_req, _res, next) => next();
  const router = express.Router();
  const port = { async list() { throw new TypeError('rows.map is not a function'); } };
  const sessions = createSessionAuthority(port, { accounts: {}, installations: {}, vaults: {} });
  addRoute(router, { ipQuota: pass, sessionGuard: pass, csrfGuard: pass, bodyGuards: pass, parseJson: () => express.json(),
    clearSession() {}, credentialFields: () => ({}) }, { path: '/auth/sessions/list' }, () => sessions.list('usr_1'));
  let answer;
  const entries = await captured(async () => { answer = await post(express().use(router), '/auth/sessions/list', '{}'); });
  assert.deepEqual([answer.status, (await answer.json()).code], [503, 'SESSION_AUTHORITY_UNAVAILABLE']);
  assert.deepEqual([entries.length, entries[0].area, entries[0].causes[0].name, entries[0].causes[0].message],
    [1, 'account', 'TypeError', 'rows.map is not a function']);
  assert.match(entries[0].stack[0], /list/);
});

test('a private link without digits or dashes is hidden too; the names of the code stay readable', async () => {
  const links = ['kQzVbNmRtYwPxLsDfGhJcA', 'aBcDeFgHiJkLmNoPqRsTuV', 'QWERTYUIOPASDFGHJKLZXC', 'plokmijnuhbygvtfcrdxes'];
  const names = ['catalog_transfer_operations', 'BILLING_LIFECYCLE_MULTIPLE_SUBSCRIPTIONS', 'createDurableWebhookInbox'];
  const entries = await captured(async () => {
    for (const word of [...links, ...names]) recordError('share', new Error(`boom ${word}`));
  });
  assert.deepEqual(entries.map(entry => entry.message),
    [...links.map(() => 'boom <secret>'), ...names.map(name => `boom ${name}`)]);
});
