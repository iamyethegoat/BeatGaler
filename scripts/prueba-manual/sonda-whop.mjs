// Ola 7 · la vía de Europa contra el SANDBOX real de Whop, con el mismo cliente que usa el servidor (cloud-server/store/whop.js).
// Nunca toca la API real: se niega a llamar a otro servidor que sandbox-api.whop.com. La clave se lee de WHOP_API_KEY y no se imprime.
//  - Sin opciones: crea una subcuenta de prueba, activa el impuesto, pide el enlace de alta, abre la página de pago de un pedido inventado,
//    comprueba el impuesto de DE, ES, FR y GB, y borra la página.
//  - `--dejar-abierta`: no la borra y enseña su enlace, para pagarla a mano con una tarjeta de prueba.
//  - `--cuenta biz_…`: usa esa subcuenta en vez de crear otra (por ejemplo, una ya verificada).
//  - `--sesion plan_…` con `--cuenta`: qué pagos tiene esa página. `--pago pay_…`: cómo lo lee la tienda; con `--devolver`, lo devuelve entero.
//
// Uso: WHOP_API_KEY=… node scripts/prueba-manual/sonda-whop.mjs [opciones]
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { createWhopClient, API_BASE, API_VERSION } = createRequire(import.meta.url)('../../cloud-server/store/whop.js');
const HOST = 'sandbox-api.whop.com';
const RATES = { DE: ['10115', 19], ES: ['28001', 21], FR: ['75001', 20], GB: ['SW1A 1AA', 20] };
const PRICE_MINOR = 2900;

const { values } = parseArgs({ options: { cuenta: { type: 'string' }, sesion: { type: 'string' }, pago: { type: 'string' }, devolver: { type: 'boolean' }, 'dejar-abierta': { type: 'boolean' } } });
const apiKey = (process.env.WHOP_API_KEY || '').trim();
if (!apiKey) { console.error('Falta WHOP_API_KEY (la clave del sandbox) en el entorno.'); process.exit(2); }

async function sandboxOnly(url, init) {
  const { protocol, host } = new URL(url);
  if (protocol !== 'https:' || host !== HOST) throw new Error('NEGADO: solo se llama al sandbox.');
  return fetch(url, { ...init, redirect: 'error' });
}
const whop = createWhopClient({ apiKey, mode: 'sandbox', fetchImpl: sandboxOnly });

let failed = 0;
const check = (ok, text) => { if (!ok) failed++; console.log(`${ok ? 'OK   ' : 'FALLO'} ${text}`); };

// Lo que la tienda no pide nunca y aquí hace falta ver.
async function raw(method, path, body) {
  const res = await sandboxOnly(`${API_BASE.sandbox}${path}`, { method, signal: AbortSignal.timeout(15_000), body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${apiKey}`, 'api-version-date': API_VERSION, ...(body ? { 'content-type': 'application/json' } : {}) } });
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  return res.json();
}

async function readPayment() {
  if (values.devolver) {
    try { await whop.refundPayment({ payment: values.pago }); console.log('Devuelto entero.'); } catch (error) { check(false, `devolución: ${error.code} (la tienda lo repetiría cada hora)`); }
  }
  console.log(await whop.retrievePayment(values.pago));
}

async function probe() {
  const orderId = randomUUID();
  let account = values.cuenta;
  if (!account) {
    ({ id: account } = await whop.createAccount({ userId: `sonda-${orderId}`, email: `sonda-${orderId.slice(0, 8)}@example.com`, displayName: 'Sandbox Producer', country: 'MX' }));
    console.log(`Subcuenta nueva: ${account}`);
  }
  await whop.enableTax(account);
  const facts = await whop.retrieveAccount(account);
  check(facts.taxed, 'Whop se encarga del impuesto y lo suma al precio');
  console.log(`      Estado para la tienda: ${facts.state} (una cuenta sin verificar debe decir ACTION)`);
  const a = await raw('GET', `/accounts/${account}`);
  console.log(`      status=${a.status} tarjeta=${a.capabilities?.accept_card_payments} persona=${a.verification?.individual?.status ?? null} empresa=${a.verification?.business?.status ?? null}`);
  check(a.negative_balance_liability === 'whop', `saldo negativo a cargo de Whop (${a.negative_balance_liability})`);
  if (!values.cuenta) check(facts.state === 'ACTION', 'sin identidad verificada no se vende');
  const web = 'https://example.com';
  const link = await whop.createAccountLink({ account, useCase: 'account_onboarding', refreshUrl: `${web}/?store=onboarding-refresh`, returnUrl: `${web}/?store=onboarding-return` });
  check(/^https:\/\//.test(link.url), 'enlace de alta');
  console.log(`      ${link.url}`);

  const page = await whop.createCheckoutSession({ account, orderId, amountMinor: PRICE_MINOR, currency: 'usd', productName: 'Sandbox Beat', description: 'Basic license · MP3', successUrl: `${web}/o/sandbox` });
  check(/^https:\/\//.test(page.url), `página de pago ${page.id}`);
  try {
    for (const [country, [postal, rate]] of Object.entries(RATES)) {
      try {
        const tax = await raw('POST', `/variants/${page.id}/calculate_tax`, { address: { country, postal_code: postal } });
        check(tax.status === 'calculated' && tax.subtotal === PRICE_MINOR && tax.tax_amount === Math.round(PRICE_MINOR * rate / 100), `${country}: ${rate} % esperado → ${tax.tax_amount} centavos sobre ${tax.subtotal} (${tax.status})`);
      } catch (error) { check(false, `${country}: ${error.message}`); }
    }
    check((await whop.sessionPayments({ account, session: page.id })).length === 0, 'la página aún no tiene pagos');
  } finally {
    if (values['dejar-abierta']) console.log(`Para pagarla a mano: ${page.url}\nDespués: --cuenta ${account} --sesion ${page.id}`);
    else {
      await whop.closeCheckoutSession(page.id);
      await whop.closeCheckoutSession(page.id); // repetible
      check(true, 'página cerrada y borrada, dos veces sin error');
    }
  }
}

try {
  if (values.pago) await readPayment();
  else if (values.sesion) console.log(await whop.sessionPayments({ account: values.cuenta, session: values.sesion }));
  else await probe();
} catch (error) { check(false, error.code || error.message); }
process.exit(failed ? 1 : 0);
