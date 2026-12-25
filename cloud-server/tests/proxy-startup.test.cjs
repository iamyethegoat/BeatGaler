'use strict';

// El arranque dice cuántos saltos de proxy se aceptan y, en producción con 0, avisa de que todos comparten los
// límites por IP. El valor por defecto no cambia.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { runtimeConfig, proxyStartupLines } = require('../runtime-operability');

const production = { NODE_ENV: 'production', BEATGALER_DEPLOYMENT_ENV: 'production', BEATGALER_SOURCE_SHA: 'a'.repeat(40) };

test('A1: aviso en producción con 0 saltos, y el valor efectivo siempre', () => {
  assert.equal(typeof proxyStartupLines, 'function', 'el arranque calcula sus líneas sobre el proxy');
  assert.equal(runtimeConfig(production).trustProxy, false, 'el valor por defecto sigue siendo 0');
  assert.deepEqual(proxyStartupLines(runtimeConfig(production)), [
    '[proxy] trust-proxy-hops=0', '[proxy] trust-proxy-hops=0: todos los clientes comparten los límites por IP',
  ]);
  assert.deepEqual(proxyStartupLines(runtimeConfig({ ...production, BEATGALER_TRUST_PROXY_HOPS: '1' })), ['[proxy] trust-proxy-hops=1']);
  assert.deepEqual(proxyStartupLines(runtimeConfig({})), ['[proxy] trust-proxy-hops=0']);
});
