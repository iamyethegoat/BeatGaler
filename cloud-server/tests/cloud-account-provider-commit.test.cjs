'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createProviderExchange } = require('../account-oauth-provider');

test('the provider exchange uses PKCE and only returns normalized profile inputs to account commands', async () => {
  const requests = [];
  const exchange = createProviderExchange({
    google: { clientId: 'public-client', clientSecret: 'fixture-secret', tokenUrl: 'https://provider.test/token',
      identityUrl: 'https://provider.test/profile' },
  }, async (url, options) => {
    requests.push({ url, options });
    if (requests.length === 1) return { ok: true, json: async () => ({
      access_token: 'fixture-access-token', refresh_token: 'fixture-refresh-token', expires_in: 300,
    }) };
    return { ok: true, json: async () => ({ sub: 'fixture-subject', email: 'person@example.test' }) };
  });
  const result = await exchange({ provider: 'google', code: 'fixture-code',
    callbackUrl: 'https://app.example.test/auth/oauth/google/callback', pkceVerifier: 'fixture-verifier' });
  assert.equal(new URLSearchParams(String(requests[0].options.body)).get('code_verifier'), 'fixture-verifier');
  assert.equal(requests[1].options.headers.Authorization, 'Bearer fixture-access-token');
  assert.equal(result.raw.sub, 'fixture-subject');
  assert.doesNotMatch(JSON.stringify(result), /fixture-access-token|fixture-refresh-token|fixture-secret/);
});
