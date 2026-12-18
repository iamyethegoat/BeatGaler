'use strict';
// Ola 3 · S5 — /share/v1 en el Cloud compuesto (server.js → cloud-boot → server-core). Sin PostgreSQL de catálogo: el servicio público es
// un doble que el ensamblado entrega como el real (catalog-assembly.assembleServerCatalog → services.doors.sharePublic).
//  - (3) Montado ANTES del resolutor de sesión: una cookie de sesión caducada no cambia nada (200, sin Set-Cookie; el resolutor respondería
//    401 y borraría las cookies).
//  - trust proxy: con BEATGALER_TRUST_PROXY_HOPS=1 la IP que llega al servicio es la del cliente (X-Forwarded-For de nginx).
//  - CORS: el preflight anuncia X-BeatGaler-Share solo para los orígenes de la Web.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withCloud } = require('./helpers/composition-cloud.cjs');

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';
const VISITOR = 'v'.repeat(43);
const expiredCookie = '__Host-beatgaler_session=expired-session-token; __Host-beatgaler_csrf=expired-csrf';

test('(3) /share/v1 goes before the session resolver: an expired session cookie answers 200 without Set-Cookie; the client IP is the forwarded one', async () => {
  const seen = [];
  const sharePublic = {
    open: async (input) => { seen.push(input); return { page: { kind: 'PACK', title: 'Night', beats: [] }, session: null, prefetch: [] }; },
  };
  const assembly = require('../catalog-assembly');
  const original = assembly.assembleServerCatalog;
  const assembled = [];
  assembly.assembleServerCatalog = async (...args) => {
    assembled.push(args[0]);
    const services = await original(...args);
    return { ...services, doors: { sharePublic } };
  };
  try {
    await withCloud(async (_app, send) => {
      const headers = { 'content-type': 'application/json', 'x-beatgaler-share': '1', origin: 'http://127.0.0.1', cookie: expiredCookie, 'x-forwarded-for': '203.0.113.7' };
      const opened = await send('POST', '/share/v1/open', { rawWeb: true, headers, body: { token: TOKEN, visitor: VISITOR } });
      assert.equal(opened.status, 200, opened.data);
      assert.equal(opened.headers['set-cookie'], undefined, 'no cookie is cleared nor issued');
      assert.equal(opened.headers['cache-control'], 'no-store');
      assert.equal(opened.headers['referrer-policy'], 'no-referrer');
      assert.deepEqual(JSON.parse(opened.data).page.title, 'Night');
      assert.deepEqual(seen, [{ token: TOKEN, visitor: VISITOR, ip: '203.0.113.7' }]);

      // The same cookie on a session route: the resolver refuses it and clears the cookies (what /share/v1 escapes).
      const context = await send('GET', '/catalog/v1/context', { rawWeb: true, headers: { origin: 'http://127.0.0.1', 'x-beatgaler-client': 'web', cookie: expiredCookie } });
      assert.equal(context.status, 401);
      assert.ok(context.headers['set-cookie']?.length, 'the session resolver clears an expired cookie');

      const preflight = await send('OPTIONS', '/share/v1/open', { rawWeb: true, headers: { origin: 'http://127.0.0.1', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-beatgaler-share' } });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers['access-control-allow-origin'], 'http://127.0.0.1');
      assert.match(preflight.headers['access-control-allow-headers'], /(^|, )X-BeatGaler-Share(,|$)/);
      const foreign = await send('OPTIONS', '/share/v1/open', { rawWeb: true, headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
      assert.equal(foreign.headers['access-control-allow-origin'], undefined, 'no CORS answer for another origin');
      const refused = await send('POST', '/share/v1/open', { rawWeb: true, headers: { ...headers, origin: 'https://evil.example' }, body: { token: TOKEN, visitor: VISITOR } });
      assert.deepEqual([refused.status, JSON.parse(refused.data).code], [403, 'ORIGIN_FORBIDDEN']);
      assert.equal(seen.length, 1);
      assert.equal(typeof assembled[0].ownerNameOf, 'function', 'server.js hands the account authority\'s publicName to the catalog');
    }, { warmup: false, prepare: () => { process.env.BEATGALER_TRUST_PROXY_HOPS = '1'; } });
  } finally {
    assembly.assembleServerCatalog = original;
  }
});
