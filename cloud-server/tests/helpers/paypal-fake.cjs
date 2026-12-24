'use strict';
// Un PayPal de mentira a nivel HTTP (un `fetch`) para el cliente real de store/paypal.js, con las formas de su documentación (Orders v2,
// Payments v2, avisos, «Log in with PayPal»). Aprobar una orden no la cobra; cobrar dos veces con la misma clave devuelve lo mismo.
// NO prueba nada de PayPal: lo que falta por ver en el sandbox está en store/paypal.js.
const crypto = require('crypto');

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const pick = (n) => [...crypto.randomBytes(n)].map((b) => ALPHABET[b % ALPHABET.length]).join('');
const payerId = () => pick(13);
const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
const issue = (status, name, code) => reply(status, { name, message: 'The buyer jo@buyer.invalid could not …', details: [{ issue: code, description: 'secret text' }], debug_id: 'd1' });
const API = 'https://api-m.sandbox.paypal.com';

// → { fetch, calls, orders, approve(id), … }: ver el objeto del final.
function createPaypalFake() {
  const orders = new Map(); // id → la orden tal como la devuelve PayPal
  const calls = [];
  const answered = new Map(); // PayPal-Request-Id → la respuesta que ya dio
  const logins = new Map(); // code → payer_id
  const script = []; // lo que harán los próximos cobros: 'PENDING' | 'DECLINED' | {status, code} | 'CUT_BEFORE' | 'CUT_AFTER' | {license, tax}: cada parte
  const state = { tokens: 0, down: false, gate: null };

  async function fetch(url, init = {}) {
    const { origin, pathname } = new URL(url);
    const headers = init.headers || {};
    const isJson = headers['content-type'] === 'application/json';
    const body = !init.body ? {} : isJson ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(init.body));
    const route = `${init.method} ${pathname}`;
    calls.push({ origin, route, headers, body, raw: init.body });
    if (state.down) throw new Error('ECONNRESET');
    if (route === 'POST /v1/oauth2/token') {
      if (!/^Basic /.test(headers.authorization || '')) return reply(401, { error: 'invalid_client', error_description: 'Client Authentication failed' });
      if (body.grant_type === 'authorization_code') {
        if (!logins.has(body.code)) return reply(400, { error: 'invalid_grant', error_description: 'Invalid code' });
        const code = body.code; const who = logins.get(code); logins.delete(code);
        return reply(200, { access_token: `user-${who}`, token_type: 'Bearer', expires_in: 28800 });
      }
      state.tokens++;
      return reply(200, { access_token: `app-${state.tokens}`, token_type: 'Bearer', expires_in: 32400 });
    }
    if (route === 'GET /v1/identity/oauth2/userinfo') return reply(200, { user_id: 'https://www.paypal.com/webapps/auth/identity/user/x', payer_id: (headers.authorization || '').replace('Bearer user-', ''), verified_account: 'true' });
    if (headers.authorization !== `Bearer app-${state.tokens}`) return reply(401, { name: 'AUTHENTICATION_FAILURE', message: 'Authentication failed due to invalid authentication credentials' });
    if (route === 'POST /v1/notifications/verify-webhook-signature') {
      return reply(200, { verification_status: body.webhook_id === 'WH0TEST1234567890' && body.transmission_sig === `sig-${body.transmission_id}` ? 'SUCCESS' : 'FAILURE' });
    }
    if (route === 'POST /v2/checkout/orders') {
      const id = pick(17);
      const units = body.purchase_units.map((u) => ({ ...u, payee: { ...u.payee, email_address: 'shop@seller.invalid' } }));
      orders.set(id, { id, intent: body.intent, status: 'PAYER_ACTION_REQUIRED', purchase_units: units, payment_source: { paypal: {} } });
      return reply(200, { id, status: 'PAYER_ACTION_REQUIRED', links: [{ href: `${API}/v2/checkout/orders/${id}`, rel: 'self', method: 'GET' }, { href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}`, rel: 'payer-action', method: 'GET' }] });
    }
    const [, refunding] = /^POST \/v2\/payments\/captures\/([A-Z0-9]+)\/refund$/.exec(route) || [];
    if (refunding) {
      const unit = [...orders.values()].flatMap((o) => o.purchase_units).find((u) => u.payments?.captures.some((c) => c.id === refunding));
      const done = unit?.payments.captures.find((c) => c.id === refunding);
      if (!done) return issue(404, 'RESOURCE_NOT_FOUND', 'INVALID_RESOURCE_ID');
      if (unit.payee.merchant_id) return issue(403, 'NOT_AUTHORIZED', 'PERMISSION_DENIED'); // la del productor, como en el sandbox
      if (done.status === 'REFUNDED') return issue(422, 'UNPROCESSABLE_ENTITY', 'CAPTURE_FULLY_REFUNDED');
      if (done.status !== 'COMPLETED') return issue(422, 'UNPROCESSABLE_ENTITY', 'REFUND_NOT_ALLOWED');
      done.status = 'REFUNDED';
      return reply(201, { id: pick(17), status: 'COMPLETED' });
    }
    const [, id, action] = /^\/v2\/checkout\/orders\/([A-Z0-9]+)(\/capture)?$/.exec(pathname) || [];
    const order = orders.get(id);
    if (!order) return issue(404, 'RESOURCE_NOT_FOUND', 'INVALID_RESOURCE_ID');
    if (init.method === 'GET' && !action) return reply(200, structuredClone(order));
    if (init.method === 'POST' && action) {
      const key = headers['paypal-request-id'];
      if (state.gate) await state.gate;
      if (answered.has(key)) return answered.get(key);
      const next = script.shift() || 'COMPLETED';
      if (next === 'CUT_BEFORE') throw new Error('ECONNRESET');
      if (next.code) return issue(next.status, 'UNPROCESSABLE_ENTITY', next.code);
      if (order.status !== 'APPROVED') return issue(422, 'UNPROCESSABLE_ENTITY', order.status === 'COMPLETED' ? 'ORDER_ALREADY_CAPTURED' : 'ORDER_NOT_APPROVED');
      order.status = 'COMPLETED';
      for (const u of order.purchase_units) u.payments = { captures: [capture(u, next === 'CUT_AFTER' ? 'COMPLETED' : next[u.reference_id] || next)] };
      const done = reply(201, structuredClone(order));
      answered.set(key, done);
      if (next === 'CUT_AFTER') throw new Error('ECONNRESET');
      return done;
    }
    return reply(404, { name: 'NOT_FOUND' });
  }
  const capture = (u, status, over = {}) => ({ id: pick(17), status, amount: { ...u.amount }, final_capture: true, custom_id: u.custom_id, invoice_id: u.invoice_id, ...over });
  const unitOf = (id, name = 'license') => orders.get(id).purchase_units.find((u) => u.reference_id === name);

  // ---------- avisos: el cuerpo y las cabeceras que mandaría PayPal ----------
  function notice(event_type, resource, { id = `WH-${pick(17)}-${pick(17)}`, sig } = {}) {
    const transmission = crypto.randomUUID();
    return { id, rawBody: Buffer.from(JSON.stringify({ id, event_version: '1.0', create_time: new Date().toISOString(), resource_type: 'x', event_type, summary: 'jo@buyer.invalid paid', resource }, null, 1)),
      headers: { 'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1', 'paypal-transmission-id': transmission,
        'paypal-transmission-sig': sig ?? `sig-${transmission}`, 'paypal-transmission-time': new Date().toISOString() } };
  }
  const captureResource = (id, name) => { const c = unitOf(id, name).payments.captures[0]; return { ...c, supplementary_data: { related_ids: { order_id: id } }, links: [{ href: `${API}/v2/payments/captures/${c.id}`, rel: 'self' }, { href: `${API}/v2/checkout/orders/${id}`, rel: 'up' }] }; };

  return {
    fetch, calls, orders, state, script, notice, captureResource, unitOf, capture,
    countOf: (part) => calls.filter((c) => c.route.includes(part)).length,
    // El comprador aprueba en la página de PayPal.
    approve(id, country = 'US') { Object.assign(orders.get(id), { status: 'APPROVED', payer: { payer_id: payerId(), email_address: 'jo@buyer.invalid', address: { country_code: country } } }); },
    settleCapture(id, status, name) { unitOf(id, name).payments.captures[0].status = status; },
    // Una devolución enlaza su captura (rel «up»), no trae el pedido.
    refundResource: (id, name) => ({ id: pick(17), status: 'COMPLETED', amount: { ...unitOf(id, name).amount }, links: [{ href: `${API}/v2/payments/captures/${unitOf(id, name).payments.captures[0].id}`, rel: 'up' }] }),
    disputeResource: (id, over = {}) => ({ dispute_id: `PP-D-${pick(5)}`, status: 'OPEN', reason: 'UNAUTHORISED', update_time: new Date().toISOString(), disputed_transactions: [{ seller_transaction_id: unitOf(id).payments.captures[0].id }], ...over }),
    login(account = payerId()) { const code = `C21AAF${pick(20)}`; logins.set(code, account); return { code, account }; },
  };
}

module.exports = { createPaypalFake, payerId };
