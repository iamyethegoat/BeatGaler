// Ola 7 · la página de pago con IVA en local, con el formulario y los cobros REALES de Stripe en modo de prueba. La tienda es la de verdad sobre un
// PostgreSQL desechable; el almacenamiento y PayPal son dobles (los archivos comprados se ven, pero no se descargan). No hace falta recibir avisos
// de Stripe: los dos cobros se leen de Stripe.
//
// Uso (Git Bash, en un checkout sin credenciales):
//   STRIPE_SECRET_KEY=sk_test_… STRIPE_PUBLISHABLE_KEY=pk_test_… node scripts/prueba-manual/pago-iva-real.mjs --cuenta acct_… [--pais DE] [--puerto 4396]
//   --cuenta: la cuenta conectada de prueba que hace de productor, ya habilitada para cobrar con tarjeta.
// Solo acepta claves de prueba y nunca las imprime. Usa el laboratorio de WSL de prueba-manual (127.0.0.1:54329), u otro con
// BEATGALER_CLOUD_TEST_ADMIN_URL y BEATGALER_CLOUD_TEST_INSTANCE_ID; crea su propia base y la borra al salir.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cloud = createRequire(path.join(ROOT, 'cloud-server', 'package.json'));
const lab = createRequire(import.meta.url)('../cloud-test-pg.cjs');
const { findLocalSecretFiles } = cloud('./tests/helpers/local-secret-files.cjs');
const refuse = (why) => { console.error(`NEGADO: ${why}`); process.exit(2); };

const { values } = parseArgs({ options: { cuenta: { type: 'string' }, pais: { type: 'string', default: 'DE' }, puerto: { type: 'string', default: '4396' } } });
const secretKey = process.env.STRIPE_SECRET_KEY || '', publishableKey = process.env.STRIPE_PUBLISHABLE_KEY || '';
if (!/^(sk|rk)_test_[A-Za-z0-9]{8,}$/.test(secretKey)) refuse('STRIPE_SECRET_KEY tiene que ser una clave de prueba (sk_test_…).');
if (!/^pk_test_[A-Za-z0-9]{8,}$/.test(publishableKey)) refuse('STRIPE_PUBLISHABLE_KEY tiene que ser una clave de prueba (pk_test_…).');
if (!/^acct_[A-Za-z0-9]{8,}$/.test(values.cuenta || '')) refuse('falta --cuenta acct_… (la cuenta conectada de prueba del productor).');
const country = values.pais.toUpperCase(), port = Number(values.puerto), web = `http://127.0.0.1:${port}`;
if (!Object.hasOwn(cloud('./store/vat').RATES, country)) refuse(`${country} no es un país con IVA de la tienda.`);
if (findLocalSecretFiles(ROOT).length) refuse('este checkout tiene credenciales locales: usa un worktree limpio.');

// ---------- la base ----------
const WSL_LAB = { BEATGALER_CLOUD_TEST_ADMIN_URL: 'postgres://bg_lab_admin@127.0.0.1:54329/postgres', BEATGALER_CLOUD_TEST_INSTANCE_ID: 'bgct-m71ef-local-0123456789' };
const wslLab = (action) => {
  const script = path.join(ROOT, 'scripts', 'prueba-manual', 'pg-lab.sh').replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/mnt/${d.toLowerCase()}`);
  const r = spawnSync('wsl', ['-u', 'postgres', '--', 'bash', script, action], { encoding: 'utf8', timeout: 120_000, windowsHide: true });
  if (r.status !== 0) throw new Error(`el laboratorio de WSL no respondió a «${action}»`);
  return r.stdout.trim();
};
const own = !process.env.BEATGALER_CLOUD_TEST_ADMIN_URL;
const undo = []; // al salir, del último al primero
let leaving = null;
const leave = (code) => (leaving ||= (async () => {
  for (const step of undo.reverse()) await Promise.resolve().then(step).catch((error) => console.error(`al cerrar: ${error.message}`));
  process.exit(code);
})());
process.once('SIGINT', () => leave(0)); process.once('SIGTERM', () => leave(0));

async function main() {
  const target = lab.adminTarget(own ? WSL_LAB : process.env, { local: true });
  if (own) { const was = wslLab('start'); if (was !== 'ALREADY') undo.push(() => wslLab(was === 'CREATED' ? 'purge' : 'stop')); }
  const admin = (fn) => lab.withAdmin(ROOT, { connectionString: target.url.toString() }, fn);
  await admin((client) => lab.verifySentinel(client, target));
  const db = `bgct_pago_${randomBytes(6).toString('hex')}`;
  await admin((client) => client.query(`CREATE DATABASE "${db}" TEMPLATE template0`));
  undo.push(() => admin((client) => client.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`)));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-pago-iva-'));
  undo.push(() => fs.rmSync(state, { recursive: true, force: true }));
  process.env.DIRECT_DIAGNOSTICS_DIR = state;

  // ---------- la tienda ----------
  const { Pool } = cloud('pg');
  const url = new URL(target.url); url.pathname = `/${db}`;
  const pool = new Pool({ connectionString: url.toString(), max: 8 });
  undo.push(() => pool.end());
  await cloud('./postgres-migrations').applyMigrations(pool);
  await cloud('./tests/helpers/catalog-copies-lab.cjs').prepareLab(pool);
  const { shop, stop } = cloud('./tests/helpers/store-lab.cjs').storeLab(pool);
  undo.push(stop);
  const s = shop({ buyers: `US,${country}`, taxes: country, publishableKey, stripe: cloud('./store/stripe').createStripeClient({ secretKey }) });
  // El productor entra ya conectado: el alta alojada de Stripe no es lo que se prueba aquí.
  const { SELLER_TERMS } = cloud('./store/licenses');
  const seller = await s.producer();
  await pool.query(`INSERT INTO store_sellers(user_id, provider_account_id, country, legal_name, charges_enabled, payouts_enabled, details_submitted, terms_version, terms_sha256, signed_at)
    VALUES ($1, $2, 'MX', 'Test Producer', true, true, true, $3, $4, now())`, [seller.userId, values.cuenta, SELLER_TERMS.version, SELLER_TERMS.sha256]);
  const beatId = await s.forSale(seller, 'Night Drive', { PREMIUM: 4900 });

  // ---------- el Cloud y la Web ----------
  const app = cloud('express')();
  app.use(cloud('./store/routes').createStorePublicRouter({ services: s, isAllowedOrigin: (origin) => origin === web, log: console.log }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((ok, no) => { server.once('listening', ok); server.once('error', no); });
  undo.push(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  process.env.STAGE1_CLOUD_URL = `http://127.0.0.1:${server.address().port}`;
  const { createServer } = await import('vite');
  const vite = await createServer({ root: ROOT, mode: 'web', envDir: state, clearScreen: false, logLevel: 'warn', server: { host: '127.0.0.1', port, strictPort: true, open: false } });
  undo.push(() => vite.close());
  await vite.listen();

  const another = async () => {
    const order = await s.buy(seller, beatId, 'PREMIUM', 4900, { country: country.toLowerCase(), deliverNow: true });
    console.log(`\nPedido ${order.orderId.slice(0, 8)}, por pagar (30 min): ${web}${order.orderPath}`);
  };
  console.log(`Tarjetas de prueba (cualquier fecha futura y CVC):
  4242 4242 4242 4242  se paga        4000 0027 6000 3184  el banco pide confirmar los dos cobros
  4000 0000 0000 0002  rechazada      4000 0025 0000 0003  de Francia: se pide otra si el país es otro con IVA
Intro: otro pedido. «q» e Intro, o Ctrl+C: cerrar y borrar la base.`);
  await another();
  process.stdin.on('data', (line) => { if (/^q/i.test(line)) return void leave(0); another().catch((error) => console.error(`no se pudo crear otro pedido (${error.code || error.message})`)); });

  // Lo que va pasando con los cobros.
  const said = new Map();
  const watch = setInterval(async () => {
    const { rows } = await pool.query('SELECT o.order_id::text AS id, o.status, o.delivered_at IS NOT NULL AS delivered, t.state, t.problem, t.last_error_code AS error FROM store_order_taxes t JOIN store_orders o USING (order_id)').catch(() => ({ rows: [] }));
    for (const r of rows) {
      const now = `${r.id.slice(0, 8)}: cobros ${r.state} · pedido ${r.status}${r.delivered ? ' y entregado' : ''}${r.problem ? ` · ${r.problem}` : ''}${r.error ? ` · ${r.error}` : ''}`;
      if (said.get(r.id) !== now) { said.set(r.id, now); console.log(now); }
    }
  }, 1_000);
  undo.push(() => clearInterval(watch));
}
main().catch((error) => { console.error(`no arrancó: ${error.message}`); return leave(1); });
