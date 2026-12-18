'use strict';

const assert = require('node:assert/strict');

Object.assign(process.env, {
  BEATGALER_PENDING_SIGNUP_ENABLED: '1',
  BEATGALER_SIGNUP_PEPPER: 'identity-golden-fixture-pepper-32-bytes',
  BEATGALER_PUBLIC_REGISTRATION: '1',
  GOOGLE_CLIENT_ID: 'fixture-google-client',
  GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
  X_CLIENT_ID: 'fixture-x-client',
});

const xProfiles = {
  first: { id: 'golden-x-first', username: 'goldenhandle', name: 'X First' },
  second: { id: 'golden-x-second', username: 'goldenhandle', name: 'X Second' },
};
let xMeCalls = 0;
const guardedFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  const endpoint = url.origin + url.pathname;
  if (endpoint === 'https://api.x.com/2/oauth2/token' || endpoint === 'https://oauth2.googleapis.com/token') {
    const code = new URLSearchParams(init.body).get('code');
    assert.ok(Object.hasOwn(xProfiles, code) || code === 'google');
    return Response.json({ access_token: `fake-access-${code}`, refresh_token: `fake-refresh-${code}`, expires_in: 7200 });
  }
  if (endpoint === 'https://api.x.com/2/users/me') {
    xMeCalls += 1;
    const code = String(init.headers.Authorization).replace('Bearer fake-access-', '');
    assert.ok(Object.hasOwn(xProfiles, code));
    return Response.json({ data: xProfiles[code] });
  }
  if (endpoint === 'https://openidconnect.googleapis.com/v1/userinfo') {
    assert.equal(init.headers.Authorization, 'Bearer fake-access-google');
    return Response.json({ sub: 'golden-google', email: 'google-golden@example.test', email_verified: true, name: 'Google Golden' });
  }
  return guardedFetch(input, init);
};

// Dobles controlados por IPC: reloj del proceso y perfil X que devuelve el
// proveedor falso. Permiten alcanzar syncXIdentity (>5 min) y la expiración.
let clockOffset = 0;
const realNow = Date.now;
Date.now = () => realNow() + clockOffset;
process.on('message', message => {
  if (Number.isFinite(message?.advanceMs)) clockOffset += message.advanceMs;
  if (message?.xProfile) xProfiles[message.xProfile.code] = message.xProfile.profile;
  process.send({ ack: true, clockOffset, xMeCalls });
});

require('./accounts-postgres.worker.cjs');
