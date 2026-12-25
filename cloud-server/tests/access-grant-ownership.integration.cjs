'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { password } = require('./helpers/accounts-postgres.cjs');
const { seedAccount } = require('./helpers/identity-postgres.cjs');
const { json, signIn, startOAuth, startSignup, withClouds } = require('./helpers/identity-clouds.cjs');

function totp(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map(char => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  return String((digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

test('La autoridad de cuentas conserva los derechos comerciales durante mutaciones y reinicio', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, cloud }) => {
    const account = await seedAccount(pool, 'grant-owner', 71);
    const userRows = async id => (await pool.query('SELECT * FROM entitlements WHERE user_id=$1 ORDER BY id', [id])).rows;
    await pool.query(`INSERT INTO entitlements(id,user_id,plan_id,source,source_key,starts_at,expires_at,issued_by_actor)
      VALUES('base_u4b',$1,'free','base_plan',NULL,now()-interval '1 day',NULL,NULL),
        ('support_u4b',$1,'highest_paid','support','ticket-u4b',now()-interval '1 day',now()+interval '1 day','support-agent'),
        ('welcome_u4b',$1,'paid_entry','welcome','welcome:v1',now()-interval '1 day',now()+interval '7 days','access:welcome')`, [account.id]);
    const original = await userRows(account.id);
    assert.equal(original.length, 3);

    const first = await cloud('grants');
    const changedPassword = 'new-grant-fixture-password';
    const token = await signIn(first, account, account.installation);
    const request = async (route, body, auth = token, status = 200) =>
      json(await first.call('POST', '/auth/' + route, { body, token: auth }), status);
    const permit = (auth, secret) => request('reauth', { password: secret }, auth);
    // Cambiar la clave exige correo verificado: se verifica por la vía real (petición con sesión → correo → confirmación).
    await first.call('POST', '/auth/email/verification/request', { body: { email: account.email }, token });
    await first.settledDeliveries();
    const verification = first.allMail().find(mail => mail.kind === 'email_verification' && mail.to === account.email);
    assert.ok(verification, 'correo de verificación de la cuenta sembrada');
    assert.equal(json(await first.call('POST', '/auth/email/verification/confirm', { body: { token: verification.token } })).verified, true);
    const firstPlan = json(await first.call('GET', '/plans/me', { token })).plan;
    assert.equal(firstPlan.effective_plan_id, 'highest_paid');

    const updated = await request('password/change', { currentPassword: password, newPassword: changedPassword });
    assert.ok(updated.token);
    assert.deepEqual(await userRows(account.id), original);

    const newEmail = 'updated-grant-owner@example.test';
    const emailPermit = await permit(updated.token, changedPassword);
    await request('email/change/start', { email: newEmail, reauthToken: emailPermit.reauth_token }, updated.token, 202);
    await first.settledDeliveries();
    const confirmation = first.allMail().find(mail => mail.kind === 'email_change_confirmation' && mail.to === newEmail);
    assert.ok(confirmation);
    assert.equal((await request('email/change/confirm', { token: confirmation.token }, updated.token)).email, newEmail);
    assert.deepEqual(await userRows(account.id), original);

    const renewed = json(await first.call('POST', '/auth/login', {
      body: { email: newEmail, password: changedPassword, beatgalerUserId: account.installation },
    })).token;
    const linkPermit = await permit(renewed, changedPassword);
    const oauth = await startOAuth(first, 'grant-link', account.installation,
      { token: renewed, reauthToken: linkPermit.reauth_token });
    assert.equal((await oauth.callback()).status, 200);
    assert.equal(json(await oauth.poll()).linked, true);
    assert.deepEqual(await userRows(account.id), original);

    const setup = await request('mfa/setup', {}, renewed);
    assert.ok((await request('mfa/enable', { code: totp(setup.secret) }, renewed)).recovery_codes.length);
    assert.deepEqual(await userRows(account.id), original);

    const signup = await startSignup(first, 'no-welcome-u4b', 'grant-new-installation');
    const activated = json(await signup.verify());
    assert.equal(activated.status, 'ACTIVE');
    assert.deepEqual((await userRows(signup.userId)).filter(row => row.source === 'welcome'), []);
    assert.deepEqual(await userRows(account.id), original);

    await first.stop();
    const restarted = await cloud('grants-restarted');
    const plan = json(await restarted.call('GET', '/plans/me', { token: renewed })).plan;
    assert.equal(plan.effective_plan_id, 'highest_paid');
    assert.deepEqual(await userRows(account.id), original);

    // The revocation is stamped by the PostgreSQL clock and judged by the Cloud's (billing-access-resolver: revoked once
    // revokedAt <= now). The lab PostgreSQL runs in another VM whose clock may lead this one: wait until the Cloud's clock
    // has reached the stamp (bounded) instead of asserting before the revocation exists for it.
    const { rows: [stamp] } = await pool.query(`UPDATE entitlements SET revoked_at=now(), revocation_reason='manual_revocation'
      WHERE id='support_u4b' RETURNING (extract(epoch FROM revoked_at) * 1000)::float8 AS revoked_ms`);
    const lead = stamp.revoked_ms - Date.now();
    console.log(`[grant-ownership] PostgreSQL clock lead over the Cloud: ${Math.round(lead)} ms`);
    assert.ok(lead < 5000, `PostgreSQL clock leads the Cloud by ${Math.round(lead)} ms`);
    if (lead >= 0) await new Promise(resolve => setTimeout(resolve, lead + 1));
    const afterRevocation = json(await restarted.call('GET', '/plans/me', { token: renewed })).plan;
    assert.equal(afterRevocation.effective_plan_id, 'paid_entry', `revoked grant still applied (PostgreSQL lead ${Math.round(lead)} ms)`);
  });
});
