'use strict';
// Un Stripe de mentira a nivel HTTP (un `fetch`) para el cliente real de store/stripe.js. Responde como respondió el entorno de prueba
// real el 24-dic-2026 (versión 2026-12-16.endive): rechaza POST /v1/accounts, crea cuentas por /v2/core/accounts, no abre cuentas en
// ciertos países, no acepta campos desconocidos en el enlace de alta y no abre una página de pago en una cuenta sin nombre.
const crypto = require('crypto');

const VERSION = '2026-12-16.endive';
const UNAVAILABLE = new Set(['KP', 'CU', 'RU', 'VE', 'ZA']);
// Aquí la cuenta se crea y hasta da enlace de alta, pero su capacidad de cobro nace «unsupported» y no cambia.
const NEVER_CHARGES = new Set(['AR']);
const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
const fail = (status, error) => reply(status, { error });
const capability = (status) => ({ status, status_details: status === 'restricted' ? [{ code: 'requirements_past_due', resolution: 'provide_info' }]
  : status === 'pending' ? [{ code: 'requirements_pending_verification', resolution: 'no_resolution' }]
    : status === 'unsupported' ? [{ code: 'unsupported_country', resolution: 'no_resolution' }] : [] });

// → { fetch, accounts (Map id → cuenta), cards (Map pago → país de la tarjeta; si falta, US), calls, set(id, 'active' | 'restricted' | 'pending') }
// Una cuenta nace «restricted» (faltan los datos del productor) y pasa a «active» cuando se abre su enlace de alta: aquí, al crearlo.
function createStripeFake() {
  let n = 0;
  const accounts = new Map();
  const cards = new Map();
  const calls = [];
  const id = (prefix) => `${prefix}${++n}${crypto.randomBytes(5).toString('hex')}`;
  async function fetch(url, init = {}) {
    const { pathname, searchParams } = new URL(url);
    const headers = init.headers || {};
    const isJson = headers['content-type'] === 'application/json';
    const body = !init.body ? {} : isJson ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(init.body));
    const route = `${init.method} ${pathname}`;
    calls.push({ route, headers, body, query: Object.fromEntries(searchParams) });
    if (!/^Bearer sk_test_/.test(headers.authorization || '')) return fail(401, { type: 'invalid_request_error', message: 'Invalid API Key provided' });

    // El productor desconectó la plataforma: Stripe ya no deja tocar esa cuenta.
    const target = accounts.get(body.account || headers['stripe-account'] || (/acct_[A-Za-z0-9]+/.exec(pathname) || [])[0]);
    if (target && target.revoked) return fail(403, { code: 'account_invalid', type: 'invalid_request_error', message: 'The provided key does not have access to that account, or it does not exist. Application access may have been revoked.' });

    if (route === 'POST /v1/accounts') {
      return fail(400, { type: 'invalid_request_error', message: 'Stripe no longer recommends Accounts v1 for new Connect integrations. Create connected accounts with POST /v2/core/accounts instead.' });
    }
    if (pathname.startsWith('/v2/')) {
      if (headers['stripe-version'] !== VERSION) return fail(400, { code: 'invalid_request', message: 'Stripe-Version header is required for v2 APIs' });
      if (init.body && !isJson) return fail(400, { code: 'invalid_request', message: 'v2 APIs take a JSON body' });
    }
    if (route === 'POST /v2/core/accounts') {
      const country = String(body.identity?.country || '').toUpperCase();
      if (!/^[A-Z]{2}$/.test(country) || country === 'ZZ') return fail(400, { code: 'invalid_fields', message: `Some fields in the request were invalid: 'identity.country: Unrecognized enum value '${body.identity?.country}', valid values are: AD, AE'` });
      if (UNAVAILABLE.has(country)) return fail(400, { message: `Error: v2 Account creation with configuration.merchant is currently unavailable in ${country} for your platform.` });
      const again = [...accounts.values()].find((a) => a.idempotencyKey && a.idempotencyKey === headers['idempotency-key']);
      if (again) return reply(200, { id: again.id, object: 'v2.core.account', applied_configurations: ['merchant'], configuration: null, identity: null });
      const account = { id: id('acct_1T'), country, displayName: body.display_name ?? null, dashboard: body.dashboard, responsibilities: body.defaults?.responsibilities,
        metadata: body.metadata || {}, status: NEVER_CHARGES.has(country) ? 'unsupported' : 'restricted', idempotencyKey: headers['idempotency-key'] || null };
      accounts.set(account.id, account);
      // Como el real: lo que no se pide con `include` sale null.
      return reply(200, { id: account.id, object: 'v2.core.account', applied_configurations: ['merchant'], configuration: null, identity: null, dashboard: account.dashboard, display_name: account.displayName });
    }
    if (route === 'POST /v2/core/account_links') {
      const account = accounts.get(body.account);
      if (!account) return fail(404, { code: 'not_found', message: 'The resource was not found.' });
      const flow = body.use_case?.account_onboarding || {};
      const unknown = Object.keys(flow).find((k) => !['refresh_url', 'return_url', 'collection_options'].includes(k));
      if (body.use_case?.type !== 'account_onboarding' || unknown || !flow.refresh_url) {
        return fail(400, { code: 'invalid_fields', message: `Some fields in the request were invalid: 'use_case.account_onboarding.${unknown || 'refresh_url'}: ${unknown ? 'Unknown field.' : 'Required.'}'` });
      }
      if (account.status !== 'unsupported') account.status = 'active';
      return reply(200, { object: 'v2.core.account_link', account: account.id, url: `https://connect.stripe.test/setup/s/${account.id}/${id('l')}`, use_case: body.use_case });
    }
    const read = /^GET \/v2\/core\/accounts\/(acct_[A-Za-z0-9]+)$/.exec(route);
    if (read) {
      const account = accounts.get(read[1]);
      if (!account) return fail(404, { code: 'not_found', message: 'The resource was not found.' });
      const include = [...searchParams].filter(([k]) => /^include\[\d+\]$/.test(k)).map(([, v]) => v);
      return reply(200, { id: account.id, object: 'v2.core.account', applied_configurations: ['merchant'], closed: false, dashboard: account.dashboard, display_name: account.displayName,
        configuration: include.includes('configuration.merchant') ? { merchant: { applied: true, capabilities: { card_payments: capability(account.status), stripe_balance: { payouts: capability(account.status) } } } } : null,
        identity: include.includes('identity') ? { country: account.country, entity_type: null } : null, requirements: null });
    }
    // Lo que sigue en /v1, sobre la cuenta del productor (cargo directo).
    const account = accounts.get(headers['stripe-account']);
    if (route === 'POST /v1/checkout/sessions') {
      if (!account) return fail(403, { code: 'account_invalid', type: 'invalid_request_error', message: 'The provided key does not have access to that account.' });
      if (!account.displayName) return fail(400, { type: 'invalid_request_error', message: 'In order to use Checkout, you must set an account or business name at https://dashboard.stripe.com/account.' });
      if (Object.keys(body).some((k) => k.startsWith('payment_method_types'))) return fail(400, { type: 'invalid_request_error', param: 'payment_method_types', message: 'The `payment_method_types` parameter is no longer supported when creating a Checkout Session.' });
      const session = id('cs_test_a');
      return reply(200, { id: session, object: 'checkout.session', url: `https://checkout.stripe.test/c/pay/${session}`, status: 'open', payment_status: 'unpaid', amount_total: Number(body['line_items[0][price_data][unit_amount]']) });
    }
    const intent = /^GET \/v1\/payment_intents\/(.+)$/.exec(route);
    if (intent) {
      if (!account) return fail(403, { code: 'account_invalid', type: 'invalid_request_error', message: 'The provided key does not have access to that account.' });
      return reply(200, { id: intent[1], object: 'payment_intent', latest_charge: searchParams.get('expand[0]') === 'latest_charge' ? { object: 'charge', payment_method_details: { card: { country: cards.get(intent[1]) ?? 'US' } } } : 'ch_1' });
    }
    if (route === 'POST /v1/refunds') {
      if (!account) return fail(403, { code: 'account_invalid', type: 'invalid_request_error', message: 'The provided key does not have access to that account.' });
      return reply(200, { id: id('re_'), object: 'refund', payment_intent: body.payment_intent, status: 'succeeded' });
    }
    return fail(404, { type: 'invalid_request_error', message: `Unrecognized request URL (${route}).` });
  }
  const set = (accountId, status) => { accounts.get(accountId).status = status; };
  return { fetch, accounts, cards, calls, set, revoke: (accountId) => { accounts.get(accountId).revoked = true; } };
}

module.exports = { createStripeFake, VERSION };
