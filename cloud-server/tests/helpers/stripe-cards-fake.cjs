'use strict';
// Los pagos con tarjeta de un Stripe de mentira, a nivel HTTP (un `fetch`), para el cliente real de store/stripe.js: clientes, tarjetas, pagos
// (reservar, cobrar, soltar), devoluciones y claves de idempotencia, en la plataforma y en las cuentas de los productores. Las reglas son las de la
// documentación de Stripe (24-dic-2026, versión 2026-12-16.endive); no sustituye a una prueba contra el entorno de pruebas real.
//  - cut: (n, ruta) → 'before' (la petición no llega) | 'after' (llega, pero la respuesta se pierde) | '401' (clave rechazada) | '500' (Stripe falla sin hacer nada y, como el
//    real, repite ese 500 a la misma clave) | null.
//  - shut: el productor desconectó su cuenta: todo lo que se pide en ella da 403.
const KNOWN = { payment: ['amount', 'currency', 'allowed_payment_method_types', 'payment_method', 'customer', 'capture_method', 'description', 'metadata'], confirm: ['use_stripe_sdk'] };
const reply = (status, body) => ({ ok: status < 300, status, json: async () => structuredClone(body) });
const refuse = (status, code, type = 'invalid_request_error') => reply(status, { error: { code, type, message: code } });

function createCardsFake() {
  let n = 0;
  const id = (prefix) => `${prefix}_${String(++n).padStart(6, '0')}`;
  const cards = new Map(); const customers = new Map(); const payments = new Map(); const saved = new Map();
  const fake = { cut: () => null, calls: [], payments };
  const PLATFORM = 'platform';

  // Una tarjeta hecha por el formulario de Stripe. license, tax: qué hace su banco con cada cobro ('ok' | 'declined' | 'confirm').
  fake.card = ({ country = 'DE', billing = null, license = 'ok', tax = 'ok', attach = 'ok', type = 'card' } = {}) => {
    const card = { id: `pm_${id('x').slice(2)}`, account: PLATFORM, customer: null, used: false, type, country, billing, bank: { license, tax }, attach };
    cards.set(card.id, card);
    return card.id;
  };
  const paymentBody = (p) => ({ id: p.id, object: 'payment_intent', status: p.status, amount: p.amount, amount_received: p.received, client_secret: `${p.id}_secret_x`, metadata: p.metadata });
  const pass = (p) => { if (p.hold) p.status = 'requires_capture'; else { p.status = 'succeeded'; p.received = p.amount; } };
  // El comprador responde a su banco.
  fake.bank = (paymentId, approves = true) => { const p = payments.get(paymentId); if (p.status !== 'requires_action') return; if (approves) pass(p); else p.status = 'requires_payment_method'; };
  // El productor, desde su propio panel.
  fake.seller = { capture: (pid) => { const p = payments.get(pid); p.status = 'succeeded'; p.received = p.amount; }, release: (pid) => { payments.get(pid).status = 'canceled'; },
    refund: (pid) => { const p = payments.get(pid); p.refunded = p.received; } };
  // Tarjetas que siguen guardadas en un cliente.
  fake.kept = () => [...cards.values()].filter((c) => c.customer).length;
  // Lo que le falta al comprador en su banco: cobrado menos devuelto, y lo que sigue reservado.
  fake.money = () => {
    const sum = (list, f) => list.reduce((t, p) => t + f(p), 0);
    const of = (test) => [...payments.values()].filter((p) => test(p.account));
    const net = (p) => p.received - p.refunded;
    return { license: sum(of((a) => a !== PLATFORM), net), tax: sum(of((a) => a === PLATFORM), net), held: sum([...payments.values()], (p) => (p.status === 'requires_capture' ? p.amount : 0)) };
  };

  function route(method, pathname, body, account) {
    const known = (allowed) => Object.keys(body).every((k) => allowed.includes(k.split('[')[0]));
    let m;
    if (method === 'POST' && pathname === '/v1/customers') { const c = id('cus'); customers.set(c, true); return reply(200, { id: c }); }
    if ((m = /^\/v1\/customers\/(\w+)$/.exec(pathname)) && method === 'DELETE') {
      if (!customers.delete(m[1])) return refuse(404, 'resource_missing');
      for (const c of cards.values()) if (c.customer === m[1]) { c.customer = null; c.used = true; }
      return reply(200, { id: m[1], deleted: true });
    }
    if (method === 'POST' && pathname === '/v1/payment_methods') {
      const from = cards.get(body.payment_method);
      if (!from || from.customer !== body.customer || !customers.has(body.customer)) return refuse(400, 'resource_missing');
      const copy = { ...from, id: `pm_${id('x').slice(2)}`, account, customer: null, used: false };
      cards.set(copy.id, copy);
      return reply(200, { id: copy.id });
    }
    if ((m = /^\/v1\/payment_methods\/(\w+)(\/attach)?$/.exec(pathname))) {
      const card = cards.get(m[1]);
      if (!card || card.account !== account) return refuse(404, 'resource_missing');
      if (m[2]) {
        if (card.customer || card.used) return refuse(400, 'payment_method_unexpected_state');
        if (card.attach === 'declined') return refuse(402, 'card_declined', 'card_error');
        card.customer = body.customer;
      }
      return reply(200, { id: card.id, type: card.type, customer: card.customer, card: card.type === 'card' ? { country: card.country } : undefined, billing_details: { address: { country: card.billing } } });
    }
    if (method === 'POST' && pathname === '/v1/payment_intents') {
      if (!known(KNOWN.payment)) return refuse(400, 'parameter_unknown');
      if (Number(body.amount) < 55 || body.currency !== 'usd') return refuse(400, 'amount_too_small');
      const card = cards.get(body.payment_method);
      if (!card || card.account !== account || card.used || card.customer !== (body.customer ?? null)) return refuse(400, 'payment_method_invalid');
      const p = { id: id('pi'), account, amount: Number(body.amount), received: 0, refunded: 0, hold: body.capture_method === 'manual', card, status: 'requires_confirmation', metadata: { beatgaler_order_id: body['metadata[beatgaler_order_id]'] } };
      payments.set(p.id, p);
      return reply(200, paymentBody(p));
    }
    if ((m = /^\/v1\/payment_intents\/(\w+)(?:\/(confirm|capture|cancel))?$/.exec(pathname))) {
      const p = payments.get(m[1]);
      if (!p || p.account !== account) return refuse(404, 'resource_missing');
      const wrong = () => refuse(400, 'payment_intent_unexpected_state');
      if (m[2] === 'confirm') {
        if (!known(KNOWN.confirm)) return refuse(400, 'parameter_unknown');
        if (p.status !== 'requires_confirmation') return wrong();
        if (!p.card.customer) p.card.used = true;
        const does = p.account === PLATFORM ? p.card.bank.tax : p.card.bank.license;
        if (does === 'declined') { p.status = 'requires_payment_method'; return refuse(402, 'card_declined', 'card_error'); }
        if (does === 'confirm') p.status = 'requires_action'; else pass(p);
      } else if (m[2] === 'capture') {
        if (p.status !== 'requires_capture') return wrong();
        if (fake.refuseCapture) return refuse(400, 'capture_charge_authorization_expired');
        p.status = 'succeeded'; p.received = p.amount;
      } else if (m[2] === 'cancel') {
        if (p.status === 'succeeded' || p.status === 'canceled') return wrong();
        p.status = 'canceled';
      }
      return reply(200, paymentBody(p));
    }
    if (method === 'POST' && pathname === '/v1/refunds') {
      const p = payments.get(body.payment_intent);
      if (!p || p.account !== account || p.status !== 'succeeded') return refuse(400, 'resource_missing');
      if (p.refunded >= p.received) return refuse(400, 'charge_already_refunded');
      p.refunded = p.received;
      return reply(200, { id: id('re'), status: 'succeeded' });
    }
    return refuse(404, 'url_invalid');
  }

  fake.fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const headers = init.headers || {};
    const account = headers['stripe-account'] || PLATFORM;
    const body = Object.fromEntries(new URLSearchParams(init.body || ''));
    const name = `${init.method} ${pathname.replace(/(cus|pm|pi)_\w+/, ':id')}${account === PLATFORM ? '' : ' @seller'}`;
    const cut = fake.cut(fake.calls.length, name);
    fake.calls.push(name);
    await null;
    if (cut === 'before') throw new TypeError('fetch failed');
    const key = headers['idempotency-key'] && `${account}|${headers['idempotency-key']}`;
    const asked = `${name}|${init.body}`;
    let res;
    if (key && saved.has(key)) res = saved.get(key).asked === asked ? saved.get(key).res : refuse(400, 'idempotency_error', 'idempotency_error');
    else if (fake.shut && account !== PLATFORM) res = refuse(403, 'account_invalid');
    else {
      res = cut === '500' ? refuse(500, 'api_error', 'api_error') : cut === '401' ? refuse(401, 'api_key_expired') : route(init.method, pathname, body, account);
      if (key) saved.set(key, { asked, res });
    }
    if (cut === 'after') throw new TypeError('fetch failed');
    return res;
  };
  return fake;
}

module.exports = { createCardsFake };
