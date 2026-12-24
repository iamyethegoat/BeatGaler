'use strict';
// Un Whop de mentira a nivel HTTP (un `fetch`) para el cliente real de store/whop.js. Responde como respondió el entorno de prueba real el
// 24-dic-2026: una subcuenta nace sin impuesto y con casi todo en null, el pago trae los importes como texto y el dinero recién cobrado aún
// no se puede devolver (400 not_enough_balance).
const crypto = require('crypto');

const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
const fail = (status, type, message = type) => reply(status, { error: { type, message } });
const money = (minor, currency = 'usd') => ({ currency, amount: (minor / 100).toFixed(2), decimals: 2, display_decimals: 2 });
const VAT = { DE: 19, ES: 21, FR: 20, HU: 27, GB: 20 };

// → { fetch, accounts, products, variants, payments (Map id → …), calls, on (se espera antes de contestar cada llamada; lo que devuelva es la respuesta), verify(cuenta), pay(sesión, opciones) → pago }
// opciones de pay: { country, card, currency, subtotal, tax, status }. fake.taxCategory: la que Whop deja puesta aunque se pida otra.
function createWhopFake() {
  let n = 0;
  const id = (prefix) => `${prefix}_${++n}${crypto.randomBytes(5).toString('hex')}`;
  const [accounts, products, variants, pages, payments] = [new Map(), new Map(), new Map(), new Map(), new Map()];
  const calls = [];
  const fake = { accounts, products, variants, pages, payments, calls, taxCategory: null, balance: true, failNext: null, on: null };

  fake.fetch = async (url, init = {}) => {
    const { host, pathname, searchParams } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : {};
    const route = `${init.method} ${pathname.replace('/api/v1', '')}`;
    calls.push({ host, route, headers: init.headers, body });
    if (init.headers.authorization !== 'Bearer whop_lab_0123456789abcdef') return fail(401, 'unauthorized');
    if (fake.failNext && route.startsWith(fake.failNext)) { fake.failNext = null; return fail(500, 'internal_server_error', 'private detail bo@buyer.invalid'); }
    const instead = await fake.on?.(route, searchParams);
    if (instead) return instead;
    const [, , kind, target, action] = route.split(/[ /]/);

    if (route === 'POST /accounts') {
      const again = [...accounts.values()].find((a) => a.external_id === body.external_id);
      if (again) return again.email === body.email ? reply(201, { id: again.id }) : fail(409, 'conflict');
      const a = { id: id('biz'), email: body.email, external_id: body.external_id, title: body.title, country: body.country, status: 'active', negative_balance_liability: body.negative_balance_liability ?? null,
        capabilities: { accept_card_payments: 'active' }, verification: { individual: null, business: null }, tax: { remitted_by: 'none', price_behavior: null }, tax_remitted_by: null, tax_type: null };
      accounts.set(a.id, a);
      return reply(201, { ...a, status: null, capabilities: null, required_actions: null });
    }
    if (kind === 'accounts') {
      const a = accounts.get(target);
      if (!a) return fail(404, 'not_found');
      if (init.method === 'PATCH') a.tax = { remitted_by: body.tax_remitted_by, price_behavior: body.tax_type };
      return reply(200, a);
    }
    if (route === 'POST /account_links') {
      if (!accounts.has(body.account_id) || !/^https:/.test(body.return_url)) return fail(400, 'bad_request');
      return reply(200, { url: `https://whop.test/${body.use_case}/${body.account_id}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (route === 'POST /products') {
      const p = { id: id('prod'), account: { id: body.account_id }, title: body.title, description: body.description, visibility: body.visibility, tax_category: fake.taxCategory ?? body.tax_category };
      products.set(p.id, p);
      return reply(200, p);
    }
    if (kind === 'products') {
      if (!products.has(target)) return fail(404, 'not_found');
      if (init.method !== 'DELETE') return reply(200, products.get(target));
      if ([...payments.values()].some((p) => p.product_id === target)) return fail(400, 'bad_request', 'products with memberships cannot be deleted');
      products.delete(target);
      return reply(200, { id: target, deleted: true });
    }
    if (route === 'POST /variants') {
      if (!products.has(body.product_id)) return fail(400, 'bad_request');
      const v = { ...body, id: id('plan'), account: { id: body.account_id }, product: { id: body.product_id } };
      variants.set(v.id, v);
      return reply(200, { ...v, purchase_url: `https://sandbox.whop.test/checkout/${v.id}` });
    }
    if (kind === 'variants') {
      if (!variants.has(target)) return fail(404, 'not_found');
      if (init.method === 'DELETE') { variants.delete(target); return reply(200, { id: target, deleted: true }); }
      return reply(200, variants.get(target));
    }
    if (route === 'POST /checkout_configurations') {
      if (!variants.has(body.variant_id)) return fail(400, 'bad_request');
      const c = { id: id('ch'), ...body };
      pages.set(body.variant_id, c);
      return reply(200, { ...c, purchase_url: `https://sandbox.whop.test/checkout/${c.id}` });
    }
    if (route === 'GET /payments') return reply(200, { data: [...payments.values()].filter((p) => p.account_id === searchParams.get('account_id') && p.variant_id === searchParams.get('variant_id')), page_info: {} });
    if (kind === 'payments') {
      const p = payments.get(target);
      if (!p) return fail(404, 'not_found');
      if (action === 'refund') {
        if (p.substatus === 'refunded') return fail(400, 'bad_request', 'already refunded');
        if (!fake.balance) return fail(400, 'not_enough_balance');
        fake.refund(p);
      }
      return reply(200, p);
    }
    return fail(404, 'not_found', route);
  };

  // El productor se verificó en la página de Whop.
  fake.verify = (account, status = 'approved') => { accounts.get(account).verification.individual = { status }; };
  // El comprador paga en la página de ese pedido. Sin nada raro: el precio de la variante más el impuesto de su país, con tarjeta de allí.
  fake.pay = (session, { country = 'DE', card = country, currency = 'usd', subtotal, discount = 0, tax, status = 'paid' } = {}) => {
    const v = variants.get(session);
    const price = subtotal ?? Math.round(v.initial_price * 100);
    const net = price - discount;
    const vat = tax ?? Math.round(net * (VAT[country] ?? 0) / 100);
    const p = {
      id: id('pay'), status, substatus: status === 'paid' ? 'succeeded' : status, account_id: v.account.id, variant_id: v.id, product_id: v.product.id, checkout_configuration_id: null, currency,
      total: money(net + vat, currency), subtotal: money(price, currency), amount_charged: money(net + vat, currency), refunded_amount: money(0, currency), auto_refunded: false,
      tax: { amount: money(vat, currency), charged_amount: money(vat, currency), refunded_amount: money(0, currency), behavior: 'exclusive' },
      payment_method_type: 'card', payment_instrument: { payment_method_type: 'card', card: { brand: 'visa', last4: '4242', issuing_country: card }, crypto: null }, customer_email: 'bo@buyer.invalid',
      billing_address: { name: 'Test Bu', line1: 'Invalidenstrasse 1', line2: null, city: 'Berlin', state: null, postal_code: '10115', country }, metadata: { ...pages.get(session)?.metadata },
    };
    payments.set(p.id, p);
    v.stock = 0;
    return p;
  };
  fake.refund = (p, minor = null) => {
    const total = Math.round(Number(p.total.amount) * 100);
    p.refunded_amount = money(minor ?? total, p.currency);
    p.substatus = (minor ?? total) < total ? 'partially_refunded' : 'refunded';
  };
  return fake;
}

module.exports = { createWhopFake };
