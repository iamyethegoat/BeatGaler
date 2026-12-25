'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createResendEmailNotifier, DEFAULT_FROM } = require('../account-email-resend');
const { mailProviderName, createAccountEmailNotifier } = require('../account-email-provider');
const { createMailSender } = require('../account-mail-worker');

const KEY = 're_test_SECRET_KEY_value';

// Fake de https.request: registra la petición y responde con el estado indicado.
function fakeHttps(statuses) {
  const calls = [];
  const queue = [...statuses];
  const requestImpl = (options, onResponse) => {
    const req = new EventEmitter();
    const chunks = [];
    req.write = chunk => chunks.push(chunk);
    req.destroy = error => req.emit('error', error);
    req.end = () => {
      calls.push({ options, body: JSON.parse(chunks.join('')) });
      const res = new EventEmitter();
      res.statusCode = queue.length ? queue.shift() : 200;
      onResponse(res);
      res.emit('data', Buffer.from('{"message":"echo to-secret 123456"}'));
      res.emit('end');
    };
    return req;
  };
  return { calls, requestImpl };
}

(async () => {
  // Los cuatro flujos de cuenta salen por Resend con el remitente y las plantillas existentes.
  {
    const { calls, requestImpl } = fakeHttps([]);
    const notify = createResendEmailNotifier({ env: { RESEND_API_KEY: KEY }, requestImpl });
    const cases = [
      ['email_verification', '123-456', 'VERIFY_EMAIL', /verification code/i],       // registro
      ['password_reset', '654321', 'RESET_PASSWORD', /Reset your/i],                  // recuperación
      ['email_change_confirmation', '111222', 'CONFIRM_EMAIL_CHANGE', /Confirm/i],    // cambio de correo
      ['email_changed_notice', undefined, 'EMAIL_CHANGED_NOTICE', /changed/i],        // notificación de seguridad
    ];
    for (const [kind, token, template, subject] of cases) {
      const result = await notify({ kind, to: 'user@example.test', token, expires_at: '2026-12-05T10:00:00.000Z' });
      assert.deepEqual(result, { delivered: true, provider: 'resend', template });
      const sent = calls.at(-1);
      assert.equal(sent.options.hostname, 'api.resend.com');
      assert.equal(sent.options.path, '/emails');
      assert.equal(sent.options.method, 'POST');
      assert.equal(sent.options.headers.Authorization, `Bearer ${KEY}`);
      assert.equal(sent.body.from, 'BeatGaler <no-reply@beatgaler.com>');
      assert.deepEqual(sent.body.to, ['user@example.test']);
      assert.match(sent.body.subject, subject);
      assert.deepEqual(sent.body.tags, [{ name: 'beatgaler_template', value: template }]);
      if (token) { assert.match(sent.body.text, new RegExp(token)); assert.match(sent.body.html, new RegExp(token)); }
      else assert.doesNotMatch(sent.body.text + sent.body.html, /undefined|null/);
      assert.ok(!JSON.stringify(sent.body).includes(KEY), 'la API Key no viaja en el cuerpo');
    }
    assert.equal(DEFAULT_FROM, 'BeatGaler <no-reply@beatgaler.com>');
  }

  // Un error del proveedor no filtra ni la clave ni el código ni el destinatario.
  {
    const { requestImpl } = fakeHttps([422]);
    const notify = createResendEmailNotifier({ env: { RESEND_API_KEY: KEY }, requestImpl });
    await assert.rejects(notify({ kind: 'password_reset', to: 'user@example.test', token: '654321', expires_at: 'x' }), error => {
      assert.equal(error.code, 'RESEND_SEND_FAILED');
      assert.equal(error.statusCode, 422);
      const shown = `${error.message}${error.stack}${JSON.stringify(error)}`;
      for (const secret of [KEY, '654321', 'user@example.test']) assert.ok(!shown.includes(secret), `leak: ${secret}`);
      return true;
    });
  }

  // Sin duplicados: la clave de idempotencia es estable por fila de la bandeja y distinta entre filas.
  {
    const { calls, requestImpl } = fakeHttps([]);
    const send = createMailSender(createResendEmailNotifier({ env: { RESEND_API_KEY: KEY }, requestImpl }));
    const signal = new AbortController().signal;
    const message = { id: 'row-1', kind: 'password_reset', secret: { email: 'a@example.test', token: '123456' } };
    await send(message, { signal });
    await send(message, { signal }); // reintento de la misma fila
    await send({ ...message, id: 'row-2' }, { signal });
    const keys = calls.map(call => call.options.headers['Idempotency-Key']);
    assert.equal(keys[0], 'beatgaler-mail-row-1');
    assert.equal(keys[0], keys[1]);
    assert.notEqual(keys[0], keys[2]);
    // Registro: el código manual viaja como NNN-NNN.
    await send({ id: 'row-3', kind: 'signup_verification', secret: { email: 'n@example.test', manual_code: '244478' } }, { signal });
    assert.match(calls.at(-1).body.text, /244-478/);
    assert.match(calls.at(-1).body.subject, /verification code/i);
  }

  // Tiempo de espera: error de clase propia, sin datos.
  {
    const requestImpl = () => {
      const req = new EventEmitter();
      req.write = () => {};
      req.destroy = error => req.emit('error', error);
      req.end = () => req.emit('timeout');
      return req;
    };
    const notify = createResendEmailNotifier({ env: { RESEND_API_KEY: KEY }, requestImpl });
    await assert.rejects(notify({ kind: 'email_changed_notice', to: 'u@example.test' }), { code: 'RESEND_TIMEOUT' });
  }

  // Configuración: producción exige la clave; sin clave fuera de producción no hay notificador.
  assert.throws(() => createResendEmailNotifier({ env: { NODE_ENV: 'production' } }), { code: 'RESEND_CONFIG_REQUIRED' });
  assert.equal(createResendEmailNotifier({ env: {} }), null);

  // Selección de proveedor: explícita, Resend por defecto con clave, SES alternativo, sin conmutación automática.
  assert.equal(mailProviderName({ RESEND_API_KEY: KEY }), 'resend');
  assert.equal(mailProviderName({}), 'ses');
  assert.equal(mailProviderName({ BEATGALER_MAIL_PROVIDER: 'SES', RESEND_API_KEY: KEY }), 'ses');
  assert.equal(mailProviderName({ BEATGALER_MAIL_PROVIDER: 'resend' }), 'resend');
  assert.throws(() => mailProviderName({ BEATGALER_MAIL_PROVIDER: 'otro' }));
  assert.throws(() => createAccountEmailNotifier({ env: { NODE_ENV: 'production', BEATGALER_MAIL_PROVIDER: 'resend' } }), { code: 'RESEND_CONFIG_REQUIRED' });
  assert.throws(() => createAccountEmailNotifier({ env: { NODE_ENV: 'production', BEATGALER_MAIL_PROVIDER: 'ses' } }), { code: 'SES_CONFIG_REQUIRED' });
  assert.equal(typeof createAccountEmailNotifier({ env: { BEATGALER_MAIL_PROVIDER: 'ses', BEATGALER_SES_REGION: 'us-east-2', BEATGALER_SES_FROM_EMAIL: 'a@b.test' } }), 'function');

  console.log('account-email-resend tests: PASS');
})().catch(error => { console.error(error); process.exit(1); });
