'use strict';

const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { hashPassword, PASSWORD_HASH_ALGORITHM } = require('../password-kdf');
const { markVerifiedEmail } = require('../email-verification-authority');
const { decryptSecretFromStorage } = require('../secret-envelope');
const { password, seedAccount, sessionHashes, sha256, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');
const { webAnswer } = require('./helpers/web-client.cjs');

const worker = 'identity-golden.worker.cjs';
const browser = { 'x-beatgaler-client': 'web' };
const sessionName = '__Host-beatgaler_session';
const csrfName = '__Host-beatgaler_csrf';
const signupName = '__Host-beatgaler_signup';
const oauthPrefix = '__Host-beatgaler_oauth_';
const publicLogin = new Set(['/auth/login', '/auth/register', '/auth/signup/verify', '/auth/signup/resend', '/auth/signup/status']);
const clearCookies = [
  sessionName + '=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict',
  csrfName + '=; Path=/; Max-Age=0; Secure; SameSite=Strict',
];
const bearer = token => ({ authorization: 'Bearer ' + token });
const loginBody = account => ({ email: account.email, password, beatgalerUserId: account.installation });

function keys(value, expected) {
  assert.deepEqual(Object.keys(value).sort(), expected.split(' ').sort());
}

function json(response, status, cookies = []) {
  assert.equal(response.status, status, response.text);
  assert.match(response.type, /^application\/json\b/);
  if (cookies) assert.deepEqual(response.cookies, cookies);
  return JSON.parse(response.text);
}

function cookieSession(response, body, rotated = false) {
  const [sessionCookie, csrfCookie] = response.cookies;
  assert.equal(response.cookies.length, 2);
  // P9-B: la rotación emite otro token opaco (sin el prefijo sessr_ de main); `rotated` queda como documentación.
  void rotated;
  const match = sessionCookie.match(new RegExp('^' + sessionName + '=([A-Za-z0-9_-]{43})' +
    '; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Strict$'));
  assert.ok(match, sessionCookie);
  assert.match(body.csrf_token, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(body.session_transport, 'cookie');
  assert.equal(csrfCookie, csrfName + '=' + body.csrf_token + '; Path=/; Max-Age=2592000; Secure; SameSite=Strict');
  return { token: match[1], headers: { ...browser, cookie: [sessionCookie, csrfCookie].map(cookie => cookie.split(';')[0]).join('; '),
    'x-beatgaler-csrf': body.csrf_token } };
}

const cookieName = line => {
  const name = line.split('=', 1)[0];
  return name.startsWith(oauthPrefix) ? oauthPrefix : name;
};

// Solo la Web abre sesiones y flujos OAuth (X125 y X133, decisiones del propietario 1-12 y 2-12): el arnés pide login,
// session, password/change, register, signup/* y oauth/start|poll con la cabecera de la Web, y lo que antes iba en el
// cuerpo llega en cookies. Exige exactamente las cookies que tocan a esa respuesta y devuelve el cuerpo con lo que la Web
// guarda en ellas (`token`, `continuation_secret`).
function web(response, status) {
  const body = json(response, status, null);
  if (status === 401 && !publicLogin.has(response.path)) {
    assert.deepEqual(response.cookies, clearCookies, response.path);
    return body;
  }
  const expected = [];
  if (body.session_transport === 'cookie') {
    expected.push(sessionName, csrfName);
    cookieSession({ cookies: response.cookies.filter(line => [sessionName, csrfName].includes(cookieName(line))) }, body);
  }
  if (response.path === '/auth/register' && status === 202) expected.push(signupName);
  // El alta activada borra su cookie; el flujo OAuth recibe la suya al empezar y la pierde al entregar su resultado.
  if (/^\/auth\/signup\/(verify|status)$/.test(response.path) && body.status === 'ACTIVE') expected.push(signupName);
  if (response.path === '/auth/oauth/start' && status === 200) expected.push(oauthPrefix);
  if (response.path === '/auth/oauth/poll' && status === 200 && !body.pending) expected.push(oauthPrefix);
  assert.deepEqual(response.cookies.map(cookieName).sort(), expected.sort(), response.path);
  return webAnswer(response.path, response.cookies, body);
}

const withFlow = (flow, headers = {}) => ({ ...headers, cookie: flow.cookie });

const coreUserKeys = 'id username username_source official_username email storage_ready has_password mfa_enabled plan providers';
// login/session/account pasan por el enriquecimiento de ciclo de vida; oauth/poll y signup/verify no (hecho actual).
const lifecycleUserKeys = coreUserKeys + ' email_verified email_verified_at email_delivery_configured mfa_recovery_remaining retention_policy_configured';

function accountPayload(body, account, extra = '', userKeys = lifecycleUserKeys) {
  keys(body, ('ok user ' + extra).trim());
  assert.equal(body.ok, true);
  keys(body.user, userKeys);
  assert.equal(body.user.id, account.id);
  assert.equal(body.user.email, account.email);
  assert.equal(body.user.storage_ready, true);
  assert.deepEqual(Object.keys(body.user.providers).sort(), ['google', 'x']);
}

async function installationOwner(pool, installationId) {
  const { rows } = await pool.query('SELECT user_id FROM account_installations WHERE installation_id=$1', [installationId]);
  return rows[0]?.user_id ?? null;
}

async function userRow(pool, id) {
  return (await pool.query('SELECT id,username,username_source,email,password_hash,password_salt,password_hash_algorithm FROM users WHERE id=$1', [id])).rows[0];
}

function decrypt(row, aad) {
  return decryptSecretFromStorage(row, { aad, resolveKey: version => {
    assert.equal(version, 1);
    return Buffer.alloc(32, 7);
  } });
}

function totp(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map(char => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hash = createHmac('sha1', key).update(counter).digest();
  return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function startOAuth(cloud, provider, installationId, auth = {}, reauthToken) {
  const response = await cloud.request('oauth/start', {
    body: { provider, beatgalerUserId: installationId, reauthToken }, headers: auth,
  });
  const started = web(response, 200);
  keys(started, 'ok flow_id authorization_url');
  assert.equal(started.ok, true);
  assert.match(started.flow_id, /^[A-Za-z0-9_-]{43}$/); // 32 bytes base64url (A, sustituye a los 24 de main): identificador opaco
  // X133: el navegador que empezó el flujo lo termina y recoge con su cookie.
  const cookie = response.cookies.find(line => line.startsWith(oauthPrefix)).split(';')[0];
  return { flowId: started.flow_id, state: new URL(started.authorization_url).searchParams.get('state'), cookie };
}

async function callback(cloud, provider, flow, code) {
  const response = await cloud.request('oauth/' + provider + '/callback?' + new URLSearchParams({ state: flow.state, code }),
    { method: 'GET', headers: withFlow(flow) });
  assert.equal(response.status, 200, response.text + (response.status === 200 ? '' : cloud.output()));
  assert.match(response.type, /^text\/html\b/);
  assert.match(response.text, /<h2>Connected to BeatGaler<\/h2>/);
  assert.deepEqual(response.cookies, []);
}

async function reauth(cloud, headers, secret = password) {
  const result = json(await cloud.request('reauth', { headers, body: { password: secret } }), 200);
  assert.match(result.reauth_token, /^reauth_/);
  return result.reauth_token;
}

test('M7.5n-n0 · login, restauración, contraseña, MFA, correo heredado y logout', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'golden-credentials', 51);
    await markVerifiedEmail(pool, account.id, account.email);
    const cloud = await start('credentials', { worker });
    const login = await cloud.request('login', { body: loginBody(account), headers: browser });
    const loginJson = json(login, 200, null);
    accountPayload(loginJson, account, 'csrf_token session_transport');
    assert.equal(loginJson.user.username, 'goldencredentials#0001');
    assert.equal(loginJson.user.has_password, true);
    assert.equal(loginJson.user.mfa_enabled, false);
    const session = cookieSession(login, loginJson);
    assert.deepEqual(await sessionHashes(pool, account), [sha256(session.token)]);
    const { rows: [span] } = await pool.query('SELECT extract(epoch FROM expires_at - created_at)::int AS seconds FROM auth_sessions WHERE session_key_hash=$1', [sha256(session.token)]);
    assert.equal(span.seconds, 2592000);
    assert.equal(await installationOwner(pool, account.installation), account.id);

    const rejectUsername = await cloud.request('login', { body: { ...loginBody(account), email: undefined, identifier: loginJson.user.username }, headers: browser });
    assert.deepEqual(json(rejectUsername, 401), { error: 'Invalid email or password.', code: 'EMAIL_LOGIN_REQUIRED' });
    assert.deepEqual(await sessionHashes(pool, account), [sha256(session.token)]);

    const resumed = await cloud.request('session', { body: { beatgalerUserId: account.installation }, headers: session.headers });
    const resumedJson = json(resumed, 200, null);
    accountPayload(resumedJson, account, 'csrf_token session_transport installation_id');
    assert.equal(resumedJson.installation_id, account.installation);
    const restored = cookieSession(resumed, resumedJson);
    assert.equal(restored.token, session.token);
    assert.deepEqual(await sessionHashes(pool, account), [sha256(session.token)]);

    const post = (route, body = {}, headers = restored.headers) => cloud.request(route, { body, headers });
    const before = await userRow(pool, account.id);
    const rejectedEmail = await post('email/change', { email: 'legacy-golden@example.test', confirmEmail: 'legacy-golden@example.test' });
    assert.deepEqual(json(rejectedEmail, 409), {
      error: 'Email changes require confirmation of the new address. Use the staged email-change flow.',
      code: 'EMAIL_CHANGE_STAGED_REQUIRED',
    });
    assert.deepEqual(await userRow(pool, account.id), before);

    const setup = json(await post('mfa/setup'), 200);
    keys(setup, 'ok secret otpauth_url');
    assert.equal(setup.ok, true);
    assert.match(setup.secret, /^[A-Z2-7]{32}$/);
    assert.equal(setup.otpauth_url, 'otpauth://totp/BeatGaler%3Agoldencredentials%230001?secret=' + setup.secret + '&issuer=BeatGaler&digits=6&period=30');
    const factors = async () => (await pool.query('SELECT factor_type,enabled,secret_ciphertext AS ciphertext,secret_nonce AS nonce,secret_key_version AS "keyVersion" FROM mfa_factors WHERE user_id=$1', [account.id])).rows;
    assert.deepEqual(await factors(), []);
    const enabled = json(await post('mfa/enable', { code: totp(setup.secret) }), 200);
    keys(enabled, 'ok recovery_codes');
    assert.equal(enabled.ok, true);
    assert.equal(enabled.recovery_codes.length, 8);
    assert.ok(enabled.recovery_codes.every(code => /^rcv_[a-f0-9]{20}$/.test(code)));
    const [factor] = await factors();
    assert.equal((await factors()).length, 1);
    assert.equal(factor.factor_type, 'totp');
    assert.equal(factor.enabled, true);
    assert.equal(decrypt(factor, 'mfa:' + account.id + ':totp'), setup.secret);
    assert.deepEqual(json(await post('mfa/disable', { code: totp(setup.secret) }), 200), { ok: true });
    assert.deepEqual(await factors(), []);

    const newPassword = 'golden-changed-password';
    const changed = await post('password/change', { currentPassword: password, newPassword });
    const changedJson = json(changed, 200, null);
    keys(changedJson, 'ok session_rotated csrf_token session_transport');
    assert.equal(changedJson.ok, true);
    assert.equal(changedJson.session_rotated, true);
    const rotated = cookieSession(changed, changedJson, true);
    const after = await userRow(pool, account.id);
    assert.notEqual(after.password_salt, before.password_salt);
    assert.equal(after.password_hash_algorithm, PASSWORD_HASH_ALGORITHM);
    assert.equal(after.password_hash, await hashPassword(newPassword, after.password_salt));
    // P9-B rota la fila: queda solo el hash del token nuevo y el anterior deja de servir.
    assert.deepEqual(await sessionHashes(pool, account), [sha256(rotated.token)]);
    assert.equal(json(await post('account', {}, session.headers), 401, null).code, 'SESSION_INVALID');

    // Restaurar la sesión conserva la credencial rotada: la cookie devuelta sigue sirviendo.
    const afterRotation = await post('session', { beatgalerUserId: account.installation }, rotated.headers);
    const resumedSession = cookieSession(afterRotation, json(afterRotation, 200, null), true);
    assert.equal(resumedSession.token, rotated.token);
    // P9-B: leer la cuenta no reemite cookies (la Web solo usa `user`); la sesión rotada sigue siendo la del navegador.
    const accountResponse = await post('account', {}, resumedSession.headers);
    accountPayload(json(accountResponse, 200, []), account);
    const accountSession = resumedSession;

    const logout = await post('logout', { beatgalerUserId: account.installation }, accountSession.headers);
    assert.deepEqual(json(logout, 200, clearCookies), { ok: true });
    assert.deepEqual(await sessionHashes(pool, account), []);
    assert.equal(await installationOwner(pool, account.installation), null);
  });
});

test('M7.5n-n0 · alta pendiente con el puente, MASTER y correo dobles', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const cloud = await start('signup', { worker, args: ['--chat-base=1000000120'] });
    const email = 'golden-signup@example.test';
    const installationId = 'install_golden_signup';
    const registered = web(await cloud.request('register', {
      body: { email, username_base: 'goldensignup', password, beatgalerUserId: installationId },
    }), 202);
    keys(registered, 'ok signup_pending signup_id continuation_secret status expires_at challenge_expires_at');
    assert.equal(registered.ok, true);
    assert.equal(registered.signup_pending, true);
    const pending = () => pool.query('SELECT status,activated_user_id,password_hash,password_salt FROM pending_signups WHERE id=$1', [registered.signup_id])
      .then(result => result.rows[0]);
    assert.equal((await pending()).status, 'DELIVERY_PENDING');
    assert.deepEqual((await pool.query('SELECT id FROM users WHERE email=$1', [email])).rows, []);
    const deadline = Date.now() + 10_000;
    let message;
    while (!(message = cloud.mail().find(mail => mail.to === email)) && Date.now() < deadline) await delay(50);
    assert.match(message?.token, /^\d{3}-\d{3}$/);
    const activated = web(await cloud.request('signup/verify', { body: {
      signup_id: registered.signup_id, continuation_secret: registered.continuation_secret, code: message.token,
    } }), 200);
    assert.equal(activated.status, 'ACTIVE');
    assert.equal(activated.signup_pending, false);
    assert.equal(activated.ok, true);
    assert.equal(activated.verified, true);
    assert.equal(activated.user_id, activated.user.id);
    // X125: la sesión solo viaja en la cookie (`web` la devuelve como `token`); la cuenta no la repite.
    assert.equal(activated.account.token, undefined);
    const id = activated.user.id;
    assert.match(activated.token, /^[A-Za-z0-9_-]{43}$/);
    const record = await pending();
    assert.equal(record.status, 'ACTIVE');
    assert.equal(record.activated_user_id, id);
    const durable = await userRow(pool, id);
    assert.equal(durable.email, email);
    assert.match(durable.username, /^goldensignup#\d{4}$/);
    // Contrato E5 (0047): al activarse, el alta limpia sus secretos; la clave vive solo en users.
    assert.equal(record.password_hash, null);
    assert.equal(record.password_salt, null);
    assert.equal(durable.password_hash, await hashPassword(password, durable.password_salt));
    assert.deepEqual((await pool.query('SELECT telegram_chat_id,title FROM vaults WHERE user_id=$1', [id])).rows,
      [{ telegram_chat_id: '-10011000000121', title: 'Vault [BG:' + id + ']' }]);
    assert.equal(await installationOwner(pool, installationId), id);
    assert.deepEqual(await sessionHashes(pool, { id }), [sha256(activated.token)]);
    assert.equal(activated.user.storage_ready, true);
    // A/P6: `username` y `storage_ready` ya no se repiten en la raíz; viajan en `user` (lo único que lee la Web).
    keys(activated, 'ok signup_pending signup_id status expires_at challenge_expires_at resend_count verified active user_id ' +
      'account user token csrf_token session_transport');
    assert.equal(activated.active, false);
    assert.equal(activated.user.username, durable.username);
    keys(activated.user, lifecycleUserKeys); // U3a: la activación también lleva la proyección P6 completa
    assert.deepEqual(activated.account.user, activated.user);
    assert.equal((await cloud.post('session', { beatgalerUserId: installationId }, activated.token)).user.id, id);
  });
});

test('E2/X125 · el alta Web entrega la sesión solo en la cookie, y esa sesión ya está en PostgreSQL', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const cloud = await start('signup-web', { worker, args: ['--chat-base=1000000520'] });
    const email = 'golden-signup-web@example.test';
    const registered = await cloud.request('register', { headers: browser, body: {
      email, username_base: 'goldenweb', password, beatgalerUserId: 'install_golden_signup_web',
    } });
    const registeredJson = json(registered, 202, null);
    assert.equal(registeredJson.continuation_secret, undefined);
    const cookie = registered.cookies.map(value => value.split(';')[0]).join('; ');
    const deadline = Date.now() + 10_000;
    let message;
    while (!(message = cloud.mail().find(mail => mail.to === email)) && Date.now() < deadline) await delay(50);
    const response = await cloud.request('signup/verify', { headers: { ...browser, cookie },
      body: { signup_id: registeredJson.signup_id, code: message.token } });
    const activated = json(response, 200, null);
    assert.equal(activated.status, 'ACTIVE');
    const sessionCookie = response.cookies.find(value => value.startsWith(sessionName + '='));
    const token = sessionCookie.slice(sessionName.length + 1).split(';')[0];
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    const hasToken = value => Boolean(value && typeof value === 'object')
      && Object.entries(value).some(([key, entry]) => key === 'token' || hasToken(entry));
    assert.equal(hasToken(activated), false);
    assert.equal(response.text.includes(token), false);
    assert.deepEqual(await sessionHashes(pool, { id: activated.user_id }), [sha256(token)]);
  });
});

test('E2/X126 · una sesión revocada no vincula Google ni X; solo la sesión iniciadora recibe el resultado del vínculo', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'golden-link', 60);
    await markVerifiedEmail(pool, account.id, account.email);
    const cloud = await start('oauth-link', { worker, args: ['--chat-base=1000000620'] });
    await cloud.send({ xProfile: { code: 'link', profile: { id: 'golden-x-link', username: 'goldenlink', name: 'X Link' } } });
    const before = await userRow(pool, account.id);
    const linked = async () => (await pool.query('SELECT provider,provider_subject FROM provider_identities WHERE user_id=$1', [account.id])).rows;
    const signInToken = async () => web(await cloud.request('login', { body: loginBody(account) }), 200).token;

    // Primer caso del archivo que usa Google: si se vinculara, el siguiente fallaría por tener ya dueño.
    for (const [provider, code] of [['google', 'google'], ['x', 'link']]) {
      const auth = bearer(await signInToken());
      const flow = await startOAuth(cloud, provider, account.installation, auth, await reauth(cloud, auth));
      json(await cloud.request('sessions/revoke-all', { headers: auth }), 200);
      // Desde el navegador del flujo (X133), para que lo rechace la sesión revocada y no la falta de su cookie.
      const refused = await cloud.request('oauth/' + provider + '/callback?' + new URLSearchParams({ state: flow.state, code }),
        { method: 'GET', headers: withFlow(flow) });
      assert.equal(refused.status, 400, refused.text);
      assert.deepEqual(await linked(), [], provider);
      assert.deepEqual(await userRow(pool, account.id), before, provider);
      // El fallo tampoco se entrega a otra petición; la sesión iniciadora ya no vale.
      assert.deepEqual(web(await cloud.request('oauth/poll', { body: { flowId: flow.flowId }, headers: withFlow(flow) }), 200), { ok: true, pending: true });
      assert.equal(web(await cloud.request('oauth/poll', { body: { flowId: flow.flowId }, headers: withFlow(flow, auth) }), 401).code, 'SESSION_INVALID');
    }

    // Control: con la sesión viva se vincula, y solo esa sesión recibe el resultado, con su propia credencial.
    const token = await signInToken();
    const flow = await startOAuth(cloud, 'x', account.installation, bearer(token), await reauth(cloud, bearer(token)));
    await callback(cloud, 'x', flow, 'link');
    assert.deepEqual(await linked(), [{ provider: 'x', provider_subject: 'golden-x-link' }]);
    const other = await signInToken();
    // Desde el mismo navegador (X133): lo que se mide es la sesión, no la cookie del flujo.
    for (const headers of [{}, bearer(other)]) {
      const denied = await cloud.request('oauth/poll', { body: { flowId: flow.flowId }, headers: withFlow(flow, headers) });
      assert.deepEqual(web(denied, 200), { ok: true, pending: true });
    }
    // Esas peticiones no consumen el resultado ni su guarda: la sesión iniciadora lo recibe una vez.
    const delivered = web(await cloud.request('oauth/poll', { body: { flowId: flow.flowId }, headers: withFlow(flow, bearer(token)) }), 200);
    // X125/P9-B: vincular no emite otra cookie; la sesión iniciadora sigue siendo la del navegador.
    assert.deepEqual([delivered.linked, delivered.token, delivered.user.id], [true, undefined, account.id]);
    assert.equal(json(await cloud.request('account', { headers: bearer(token) }), 200, null).user.id, account.id);
    // B: un flujo ya entregado ya no está disponible: `pending`, sin volver a entregar nada.
    assert.deepEqual(web(await cloud.request('oauth/poll', { body: { flowId: flow.flowId }, headers: withFlow(flow, bearer(token)) }), 200),
      { ok: true, pending: true });

    // Reautenticar con X solo verifica: si X se desconectó mientras tanto, no lo vuelve a vincular ni cambia la cuenta.
    const reauthStart = await cloud.request('oauth/start', { headers: bearer(token),
      body: { provider: 'x', purpose: 'reauth', beatgalerUserId: account.installation } });
    const started = web(reauthStart, 200);
    const reauthFlow = { cookie: reauthStart.cookies.find(line => line.startsWith(oauthPrefix)).split(';')[0] };
    await pool.query("DELETE FROM provider_identities WHERE user_id=$1 AND provider='x'", [account.id]);
    const unlinked = await userRow(pool, account.id);
    await cloud.request('oauth/x/callback?' + new URLSearchParams({
      state: new URL(started.authorization_url).searchParams.get('state'), code: 'link',
    }), { method: 'GET', headers: withFlow(reauthFlow) });
    assert.deepEqual(await linked(), []);
    assert.deepEqual(await userRow(pool, account.id), unlinked);
  });
});

test('M7.5n-n0 · OAuth Google/X, adopción, reconciliación de handle y desconexión', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const second = await seedAccount(pool, 'golden-x-existing', 52);
    await markVerifiedEmail(pool, second.id, second.email);
    let a = await start('oauth-a', { worker, args: ['--chat-base=1000000220'] });

    const providers = async id => (await pool.query('SELECT provider,provider_subject,profile,access_token_ciphertext,access_token_nonce,refresh_token_ciphertext,refresh_token_nonce,secret_key_version FROM provider_identities WHERE user_id=$1 ORDER BY provider', [id])).rows;
    const googleEmail = 'google-golden@example.test';
    const google = await startOAuth(a, 'google', 'install_golden_google');
    await callback(a, 'google', google, 'google');
    const { rows: [googleUser] } = await pool.query('SELECT id,email,username_source FROM users WHERE email=$1', [googleEmail]);
    assert.equal(googleUser.username_source, 'beatgaler');
    const [googleProvider] = await providers(googleUser.id);
    assert.equal(googleProvider.provider_subject, 'golden-google');
    assert.equal(googleProvider.profile.email, googleEmail);
    for (const column of ['access_token_ciphertext', 'access_token_nonce', 'refresh_token_ciphertext',
      'refresh_token_nonce', 'secret_key_version']) {
      assert.equal(googleProvider[column], null, column);
    }
    assert.equal(googleProvider.profile.accessToken, undefined);
    assert.equal(googleProvider.profile.refreshToken, undefined);
    assert.equal((await sessionHashes(pool, googleUser)).length, 1);
    assert.equal(await installationOwner(pool, 'install_golden_google'), googleUser.id);
    // B: el resultado solo se entrega a la instalación fijada al iniciar; otra recibe `pending` y no consume nada.
    const foreign = await a.request('oauth/poll', { body: { flowId: google.flowId, beatgalerUserId: 'install_golden_google_poll' }, headers: withFlow(google, browser) });
    assert.deepEqual(json(foreign, 200, []), { ok: true, pending: true });
    const polled = await a.request('oauth/poll', { body: { flowId: google.flowId, beatgalerUserId: 'install_golden_google' }, headers: withFlow(google, browser) });
    const polledJson = json(polled, 200, null);
    accountPayload(polledJson, googleUser, 'csrf_token session_transport linked', lifecycleUserKeys); // U3a: el poll OAuth entrega la proyección P6 completa
    assert.deepEqual(polledJson.user.providers.google, { connected: true, email: googleEmail, name: 'Google Golden' });
    assert.equal(polledJson.linked, false);
    // X133: entregar el resultado borra la cookie del flujo; las otras dos son la sesión.
    const flowCookies = polled.cookies.filter(line => line.startsWith(oauthPrefix));
    assert.deepEqual(flowCookies, [google.cookie.split('=')[0] + '=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax']);
    const sessionCookies = { cookies: polled.cookies.filter(line => !line.startsWith(oauthPrefix)) };
    assert.deepEqual(await sessionHashes(pool, googleUser), [sha256(cookieSession(sessionCookies, polledJson).token)]);
    // Hecho actual: oauth/poll no vincula la instalación que envía; solo la del inicio del flujo.
    assert.equal(await installationOwner(pool, 'install_golden_google_poll'), null);

    await a.stop();
    const b = await start('oauth-b', { worker, args: ['--chat-base=1000000320'] });
    const returningGoogle = await startOAuth(b, 'google', 'install_golden_google_b');
    await callback(b, 'google', returningGoogle, 'google');
    const returned = web(await b.request('oauth/poll', { body: { flowId: returningGoogle.flowId, beatgalerUserId: 'install_golden_google_b' }, headers: withFlow(returningGoogle) }), 200);
    accountPayload(returned, googleUser, 'csrf_token session_transport token linked', lifecycleUserKeys);
    assert.equal(await installationOwner(pool, 'install_golden_google_b'), googleUser.id);
    assert.equal((await sessionHashes(pool, googleUser)).length, 2);

    await b.stop();
    a = await start('oauth-a-resumed', { worker, args: ['--chat-base=1000000420'] });
    const xFirst = await startOAuth(a, 'x', 'install_golden_x_first');
    await callback(a, 'x', xFirst, 'first');
    const first = (await pool.query("SELECT id, email FROM users WHERE username='goldenhandle'")).rows[0];
    assert.equal(first.email, null);
    const firstSessions = await sessionHashes(pool, first);
    assert.equal(firstSessions.length, 1);
    const secondLogin = web(await a.request('login', { body: loginBody(second) }), 200);
    const secondAuth = bearer(secondLogin.token);
    const proof = await reauth(a, secondAuth);
    const xSecond = await startOAuth(a, 'x', second.installation, secondAuth, proof);
    await callback(a, 'x', xSecond, 'second');
    const oldOwner = await userRow(pool, first.id);
    assert.equal(oldOwner.username_source, 'beatgaler');
    assert.match(oldOwner.username, /^goldenhandle#\d{4}$/);
    assert.equal((await userRow(pool, second.id)).username, 'goldenhandle');
    const firstPoll = web(await a.request('oauth/poll', { body: { flowId: xFirst.flowId, beatgalerUserId: 'install_golden_x_first' }, headers: withFlow(xFirst) }), 200);
    accountPayload(firstPoll, first, 'csrf_token session_transport token linked', lifecycleUserKeys);
    assert.equal(firstPoll.user.username, oldOwner.username);
    assert.deepEqual(await sessionHashes(pool, first), firstSessions);
    assert.deepEqual(await sessionHashes(pool, second), [sha256(secondLogin.token)]);

    for (const [account, subject] of [[first, 'golden-x-first'], [second, 'golden-x-second']]) {
      const [record] = await providers(account.id);
      assert.equal(record.provider, 'x');
      assert.equal(record.provider_subject, subject);
      for (const column of ['access_token_ciphertext', 'access_token_nonce', 'refresh_token_ciphertext', 'refresh_token_nonce', 'secret_key_version']) {
        assert.equal(record[column], null, 'X ' + column);
      }
      assert.equal(record.profile.accessToken, undefined);
      assert.equal(record.profile.refreshToken, undefined);
    }

    // PostgreSQL movió el handle fuera de este proceso. El próximo callback
    // debe reconciliar también al dueño que el proceso aún tiene en memoria.
    await pool.query("UPDATE users SET username='stalehandle' WHERE id=$1", [second.id]);
    const stale = await startOAuth(a, 'x', 'install_golden_x_stale');
    await callback(a, 'x', stale, 'first');
    const next = web(await a.request('oauth/poll', { body: { flowId: stale.flowId, beatgalerUserId: 'install_golden_x_stale' }, headers: withFlow(stale) }), 200);
    assert.equal(next.user.id, first.id);
    assert.equal(next.user.username, 'goldenhandle');
    assert.equal((await userRow(pool, first.id)).username, 'goldenhandle');
    assert.equal((await userRow(pool, second.id)).username, 'stalehandle');

    const disconnect = await a.request('oauth/disconnect', { headers: secondAuth, body: {
      provider: 'x', reauthToken: await reauth(a, secondAuth),
    } });
    assert.deepEqual(json(disconnect, 200), { ok: true });
    assert.deepEqual(await providers(second.id), []);
    const unlinked = await userRow(pool, second.id);
    assert.equal(unlinked.username_source, 'beatgaler');
    // El nombre temporal de PostgreSQL usa la semilla del ID de la cuenta.
    assert.equal(unlinked.username, 'stalehandle#' + String(Number.parseInt(sha256('x-recycle\0' + second.id).slice(0, 8), 16) % 10_000).padStart(4, '0'));
    const local = json(await a.request('account', { headers: secondAuth }), 200);
    assert.deepEqual(local.user.providers.x, { connected: false });
    assert.equal(local.user.username, unlinked.username);
  });
});

test('M7.5n-n0 · confirmación de correo adopta el usuario en el Cloud que responde', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'golden-email', 53);
    const cloud = await start('email', { worker });
    const response = await cloud.request('login', { body: loginBody(account), headers: browser });
    const { headers } = cookieSession(response, json(response, 200, null));
    const email = 'golden-email-updated@example.test';
    const started = json(await cloud.request('email/change/start', { headers, body: {
      email, reauthToken: await reauth(cloud, headers),
    } }), 202);
    assert.equal(started.pending, true);
    assert.match(started.request_id, /^emc_/);
    assert.equal((await userRow(pool, account.id)).email, account.email);
    const delivery = (await cloud.delivered()).find(mail => mail.kind === 'email_change_confirmation');
    assert.equal(delivery.to, email);
    const confirmed = await cloud.request('email/change/confirm', { headers, body: { token: delivery.token } });
    // Contrato E5: el aviso al email antiguo va al outbox (`false` en la respuesta) y sale después por el worker.
    assert.deepEqual(json(confirmed, 200, clearCookies), { ok: true, email, sessions_revoked: true, old_email_notified: false });
    assert.deepEqual((await cloud.delivered()).filter(mail => mail.kind === 'email_changed_notice')
      .map(({ idempotency_key: key, ...rest }) => (assert.ok(key, 'mail carries its outbox id'), rest)),
      [{ kind: 'email_changed_notice', to: account.email }]);
    assert.equal((await userRow(pool, account.id)).email, email);
    assert.deepEqual(await sessionHashes(pool, account), []);
    const old = await cloud.request('login', { body: loginBody(account) });
    assert.deepEqual(json(old, 401), { error: 'Invalid email or password.' });
    const next = web(await cloud.request('login', { body: { ...loginBody(account), email } }), 200);
    accountPayload(next, { ...account, email }, 'csrf_token session_transport token');
    assert.equal(next.user.email_verified, true);
    assert.deepEqual(await sessionHashes(pool, account), [sha256(next.token)]);
  });
});

test('R2: the composed login rejects username credentials', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'golden-r2', 56);
    const cloud = await start('r2', { worker });
    assert.deepEqual(json(await cloud.request('login', {
      body: { identifier: 'goldenr2#0001', password, beatgalerUserId: account.installation }, headers: browser,
    }), 401), { error: 'Invalid email or password.', code: 'EMAIL_LOGIN_REQUIRED' });
    assert.deepEqual(await sessionHashes(pool, account), []);
    const email = web(await cloud.request('login', { body: loginBody(account) }), 200);
    assert.deepEqual(await sessionHashes(pool, account), [sha256(email.token)]);
  });
});

test('a rejected login or MFA commit stays isolated and a committed session survives restart', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'golden-poison', 57);
    const cloud = await start('poison', { worker });
    await pool.query("ALTER TABLE auth_sessions ADD CONSTRAINT golden_auth_session_failure CHECK (user_id <> 'usr_golden-poison') NOT VALID");
    try {
      assert.deepEqual(json(await cloud.request('login', { body: loginBody(account), headers: browser }), 503), {
        error: 'Session validation is temporarily unavailable.', code: 'SESSION_AUTHORITY_UNAVAILABLE',
      });
      assert.deepEqual(await sessionHashes(pool, account), []);
      assert.equal(await installationOwner(pool, account.installation), null, 'el vínculo comparte el COMMIT de la sesión');
    } finally {
      await pool.query('ALTER TABLE auth_sessions DROP CONSTRAINT golden_auth_session_failure');
    }
    // El mismo proceso sigue funcionando: la sesión ya no pasa por la cola heredada.
    const login = await cloud.request('login', { body: loginBody(account), headers: browser });
    const session = cookieSession(login, json(login, 200, null));
    assert.deepEqual(await sessionHashes(pool, account), [sha256(session.token)]);

    // X80 retirado (E6): falla la escritura de MFA. Solo ese comando responde 503; no hay veneno: el proceso sigue vivo,
    // otro login de la misma cuenta confirma y la sesión anterior se conserva (x80-commit-isolation-postgres.integration.cjs).
    await pool.query("ALTER TABLE mfa_factors ADD CONSTRAINT golden_mfa_failure CHECK (user_id <> 'usr_golden-poison') NOT VALID");
    let other;
    try {
      const setup = json(await cloud.request('mfa/setup', { headers: session.headers }), 200);
      const failed = await cloud.request('mfa/enable', { headers: session.headers, body: { code: totp(setup.secret) } });
      assert.equal(failed.status, 503, failed.text);
      assert.deepEqual(failed.cookies, []);
      assert.doesNotMatch(failed.text, /golden_mfa_failure|23514/);
      assert.deepEqual(await sessionHashes(pool, account), [sha256(session.token)]);
      assert.deepEqual((await pool.query('SELECT user_id FROM mfa_factors WHERE user_id=$1', [account.id])).rows, []);
      json(await cloud.request('account', { headers: session.headers }), 200);
      // No poison: the process stays alive, another login of the same account commits and the earlier session is kept.
      const next = await cloud.request('login', { body: loginBody(account), headers: browser });
      other = cookieSession(next, json(next, 200, null));
      assert.equal(await Promise.race([cloud.exited, delay(500).then(() => 'vivo')]), 'vivo');
      assert.deepEqual((await sessionHashes(pool, account)).sort(), [sha256(session.token), sha256(other.token)].sort());
    } finally {
      await pool.query('ALTER TABLE mfa_factors DROP CONSTRAINT golden_mfa_failure');
    }
    // Los dos fallos inyectados son avisos del puerto con su sqlState y su restricción, una vez cada uno; nada más.
    assert.deepEqual(cloud.takeAlerts().map(({ event, sqlState, constraint }) => [event, sqlState, constraint]), [
      ['IDENTITY_PORT_UNEXPECTED', '23514', 'golden_auth_session_failure'],
      ['IDENTITY_PORT_UNEXPECTED', '23514', 'golden_mfa_failure'],
    ]);
    await cloud.stop();
    const restarted = await start('poison', { worker });
    json(await restarted.request('account', { headers: session.headers }), 200, null);
    assert.equal(json(await restarted.request('account', { headers: other.headers }), 200, null).user.id, account.id);
    assert.deepEqual((await sessionHashes(pool, account)).sort(), [sha256(session.token), sha256(other.token)].sort());
  });
});

test('M7.5n-n0 · syncXIdentity no llega a guardar en postgres; PG decide cuándo vence la sesión y conserva su fila', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const cloud = await start('sync', { worker, args: ['--chat-base=1000000720'] });
    await cloud.send({ xProfile: { code: 'sync', profile: { id: 'golden-x-sync', username: 'goldensync', name: 'X Sync' } } });
    const flow = await startOAuth(cloud, 'x', 'install_golden_sync');
    await callback(cloud, 'x', flow, 'sync');
    // B: sin sesión, el poll presenta su instalación (cuerpo o cabecera); sin ella responde `pending`.
    const polled = web(await cloud.request('oauth/poll', { body: { flowId: flow.flowId, beatgalerUserId: 'install_golden_sync' },
      headers: withFlow(flow) }), 200);
    assert.ok(polled.user, JSON.stringify(polled));
    const user = { id: polled.user.id, email: null };
    assert.equal(polled.user.username, 'goldensync');
    const auth = bearer(polled.token);
    const { xMeCalls } = await cloud.send({ xProfile: { code: 'sync', profile: { id: 'golden-x-sync', username: 'syncedhandle', name: 'X Synced' } } });
    assert.equal(xMeCalls, 1);
    await cloud.send({ advanceMs: 6 * 60 * 1000 });
    const later = web(await cloud.request('session', { headers: auth, body: { beatgalerUserId: 'install_golden_sync' } }), 200);
    keys(later, 'ok token user csrf_token session_transport installation_id');
    assert.equal(later.installation_id, 'install_golden_sync');
    // Hecho actual: el puente adopta la identidad X desde PG sin tokens, así que pasados 5 min no hay token
    // ni refresh, syncXIdentity sale antes de llamar a X y no hay saveAuthData.
    assert.equal((await cloud.send({})).xMeCalls, 1);
    assert.equal(later.user.username, 'goldensync');
    const row = await userRow(pool, user.id);
    assert.equal(row.username, 'goldensync');
    assert.equal(row.username_source, 'x');
    const { rows: [provider] } = await pool.query('SELECT profile,access_token_ciphertext,refresh_token_ciphertext FROM provider_identities WHERE user_id=$1', [user.id]);
    assert.equal(provider.profile.username, 'goldensync');
    assert.equal(provider.access_token_ciphertext, null);
    assert.equal(provider.refresh_token_ciphertext, null);
    const sessions = await sessionHashes(pool, user);
    assert.equal(sessions.length, 1);
    // E2: decide el reloj de PG, no el del proceso.
    await cloud.send({ advanceMs: 31 * 24 * 60 * 60 * 1000 });
    web(await cloud.request('session', { headers: auth, body: { beatgalerUserId: 'install_golden_sync' } }), 200);
    await pool.query("UPDATE auth_sessions SET created_at=now()-interval '2 seconds',expires_at=now()-interval '1 second' WHERE user_id=$1", [user.id]);
    const expired = await cloud.request('session', { headers: auth, body: { beatgalerUserId: 'install_golden_sync' } });
    assert.deepEqual(web(expired, 401), { error: 'Session invalid. Sign in again.', code: 'SESSION_INVALID' });
    // La lectura no borra la fila vencida.
    assert.deepEqual(await sessionHashes(pool, user), sessions);
  });
});

test('M7.5n-n0 · borrado de cuenta: lápida durable en PostgreSQL; tras reiniciar la cuenta sigue borrada (X111)', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'golden-tomb', 58);
    const other = await seedAccount(pool, 'golden-tomb-other', 59);
    const cloud = await start('tomb', { worker });
    const response = await cloud.request('login', { body: loginBody(account), headers: browser });
    const { headers } = cookieSession(response, json(response, 200, null));
    const before = await userRow(pool, account.id);
    const deleted = json(await cloud.request('account/delete', { headers, body: { reauthToken: await reauth(cloud, headers) } }), 200, clearCookies);
    keys(deleted, 'ok deleted receipt');
    assert.equal(deleted.deleted, true);
    keys(deleted.receipt, 'id deleted_at purge_at retention_days recoverable_tombstone provider_cleanup');
    // d8-ro-resolutions fuerza retención 0.
    assert.equal(deleted.receipt.retention_days, 0);
    assert.equal(deleted.receipt.recoverable_tombstone, false);
    assert.equal(deleted.receipt.provider_cleanup, 'local_credentials_removed');
    assert.deepEqual(await sessionHashes(pool, account), []);
    // Contrato E5 §2.4: la fila de users y la vault siguen; el borrado quita métodos y pruebas (clave) y los vínculos.
    const credentialsRemoved = { ...before, password_hash: null, password_salt: null, password_hash_algorithm: null };
    assert.deepEqual(await userRow(pool, account.id), credentialsRemoved);
    assert.deepEqual((await pool.query('SELECT id FROM vaults WHERE user_id=$1', [account.id])).rows, [{ id: 'vault_golden-tomb' }]);
    assert.equal(await installationOwner(pool, account.installation), null);
    assert.deepEqual(json(await cloud.request('login', { body: loginBody(account) }), 401), { error: 'Invalid email or password.' });
    // E3: el vínculo de una cuenta borrada no cuenta como dueño.
    web(await cloud.request('login', { body: { ...loginBody(other), beatgalerUserId: account.installation } }), 200);
    assert.equal(await installationOwner(pool, account.installation), other.id);
    assert.deepEqual(json(await cloud.request('login', { body: loginBody(account) }), 401), { error: 'Invalid email or password.' });
    assert.deepEqual(await userRow(pool, account.id), credentialsRemoved);
    await cloud.stop();
    // X111 (decisión del propietario 2026-11-29; aserción invertida a propósito): la lápida vive en PostgreSQL. Tras
    // reiniciar, con el mismo directorio de estado o con uno nuevo, la cuenta responde igual que antes del reinicio.
    assert.deepEqual((await pool.query('SELECT user_id,receipt_id,source FROM account_tombstones WHERE user_id=$1', [account.id])).rows,
      [{ user_id: account.id, receipt_id: deleted.receipt.id, source: 'ACCOUNT_DELETE' }]);
    for (const dir of ['tomb', 'tomb-fresh-host']) {
      const restarted = await start(dir, { worker });
      assert.deepEqual(json(await restarted.request('login', { body: loginBody(account) }), 401), { error: 'Invalid email or password.' });
      assert.deepEqual(await sessionHashes(pool, account), []);
      await restarted.stop();
    }
  });
});

// E6 retiró el estado local de cuentas y su delta: una colisión que solo existía en el índice local ya no hace fallar nada.
test('M7.5n-n0 · R1 tras E6: una colisión local de username (PG la admite) ya no afecta a ninguna escritura', async () => {
  // Va el último: deja en PG dos filas que hacen fallar a cualquier Cloud que arranque después sobre esta base.
  await withAccountsPostgres(async ({ pool, start }) => {
    const first = await seedAccount(pool, 'golden-r1-a', 54);
    const second = await seedAccount(pool, 'golden-r1-b', 55);
    // El índice PG usa lower(); el índice local además quita la @: localmente ambas son 'samegolden'.
    await pool.query("UPDATE users SET username='@samegolden' WHERE id=$1", [first.id]);
    await pool.query("UPDATE users SET username='samegolden' WHERE id=$1", [second.id]);
    // Los casos anteriores dejan cambios de email confirmados, y su worker escribiría cuentas antes que este caso (X121).
    await pool.query('DELETE FROM auth_email_changes');
    const cloud = await start('r1', { worker });
    // Con R1 se guardan ambos usuarios por id; el delta reescribe '@samegolden' -> 'samegolden' y viola el índice.
    // Sin R1 (índice por nombre) el primero no se serializaría y la escritura respondería 200.
    // E2: el login ya no escribe cuentas. La primera escritura heredada es la de MFA.
    const { token } = web(await cloud.request('login', { body: loginBody(first) }), 200);
    json(await cloud.request('mfa/setup', { headers: bearer(token) }), 200);
    assert.equal(await Promise.race([cloud.exited, delay(500).then(() => 'vivo')]), 'vivo');
    await cloud.stop();
    assert.deepEqual(await sessionHashes(pool, first), [sha256(token)]);
    assert.equal((await userRow(pool, first.id)).username, '@samegolden');
    assert.equal((await userRow(pool, second.id)).username, 'samegolden');
  });
});
