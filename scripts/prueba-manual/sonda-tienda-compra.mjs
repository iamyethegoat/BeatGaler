// Ola 7 · comprar en la tienda, todo local y con dobles: el perfil público de «maya» con precios, la hoja de licencias, una página de pago FALSA y la
// página del pedido. Ningún Cloud, ninguna cuenta, ningún Stripe y ningún proveedor de almacenamiento.
//  - `--camino`: el recorrido entero sobre un solo estado, en teléfono y computadora: conectar → poner en venta → comprar → pedido → Gallery → Sales.
//    Comprueba cada paso y falla si algo no llega al siguiente (la compra con cuenta se simula con la marca que deja en el navegador).
//  - `--ver`: deja la tienda abierta en un puerto para recorrerla a mano (http://127.0.0.1:4395/maya). Ctrl+C la cierra.
//  - `--salida <carpeta fuera del repo>`: capturas a 390, 320 y 1440, en oscuro y claro.
// El nombre legal hace fallar el pago a propósito: «Price», «Terms», «Sold», «Taken», «Closed», «Provider» o «Signed out» (más un apellido).
// Desde España o Reino Unido se suma el IVA y se paga en la página del pedido, con un formulario de tarjeta FALSO (nada va a Stripe); «Declined» como apellido la rechaza.
// La página del pedido usa el cliente real y archivos de ejemplo: la descarga descifrada de verdad no se prueba aquí.
//
// Uso: node scripts/prueba-manual/sonda-tienda-compra.mjs --ver | --salida <carpeta> [--solo <parte del nombre>] [--equipo tel-390-oscuro] [--camino]
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';
import { remote } from 'webdriverio';
import { localChromeOptions, sleep } from '../catalog-lab/browser-common.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { values } = parseArgs({ options: { salida: { type: 'string' }, solo: { type: 'string' }, equipo: { type: 'string' }, ver: { type: 'boolean' }, camino: { type: 'boolean' } } });
if (!values.salida && !values.ver) { console.error('Falta --salida <carpeta> o --ver.'); process.exit(2); }
const OUT = values.salida && path.resolve(values.salida);
if (OUT && OUT.startsWith(ROOT + path.sep)) { console.error('NEGADO: --salida debe quedar fuera del repositorio.'); process.exit(2); }
if (OUT) fs.mkdirSync(OUT, { recursive: true });

// ---------- lo que se vende ----------
const NAMES = ['Night Drive', 'Vanta', 'Kairo', 'Fable', 'Bloom', 'Orbit', 'Haze', 'Pulse', 'Frost', 'Amethyst'];
const TAGS = [['dark', 'trap'], ['melodic'], ['guitar loop', 'rage'], ['ambient'], ['drill', 'uk']];
const BEATS = NAMES.map((name, i) => ({ beatId: `b${i + 1}`, name, bpm: 92 + i * 7, key: ['D minor', 'G minor', 'F# minor', 'A major'][i % 4], tags: TAGS[i % 5], color: null, color2: null,
  artwork: null, publishedOn: '2026-12-01', price: null, owner: { handle: 'maya' } }));
const n = (value) => (value === null ? 'unlimited' : value.toLocaleString('en-US'));
const license = (tier, name, files, priceMinor, audioStreams, sales, musicVideos, videoStreams, radio, term = '10 years') => ({ tier, name, files, priceMinor, suggestedPriceMinor: priceMinor, term, termsVersion: 'v3',
  limits: { audioStreams, sales, musicVideos, videoStreams, radioStations: radio, termYears: 10, exclusive: tier === 'EXCLUSIVE' },
  highlights: tier === 'EXCLUSIVE' ? ['There are no limits of quantity.', `Term: ${term}.`] : [`Audio streams: ${n(audioStreams)}.`, `Paid sales or downloads: ${n(sales)}.`, `Music videos: ${n(musicVideos)}.`,
    `Monetized video streams: ${videoStreams === 0 ? 'none' : n(videoStreams)}.`, `Radio stations: ${n(radio)}.`, 'Paid performances: unlimited.', `Term: ${term}.`] });
const LICENSES = [
  license('BASIC', 'Basic', ['MP3'], 2900, 100_000, 2_000, 1, 0, 1), license('PREMIUM', 'Premium', ['MP3', 'WAV'], 4900, 250_000, 5_000, 1, 100_000, 2),
  license('TRACKOUT', 'Trackout', ['MP3', 'WAV', 'STEMS'], 9900, 500_000, 10_000, 2, 500_000, 3), license('UNLIMITED', 'Unlimited', ['MP3', 'WAV', 'STEMS'], 19900, null, null, null, null, null),
  license('EXCLUSIVE', 'Exclusive', ['MP3', 'WAV', 'STEMS'], 49900, null, null, null, null, null, 'As long as copyright lasts'),
];
/** El proyecto, solo en la exclusiva de b2: el productor lo incluye beat por beat. */
const withProject = LICENSES.map((item) => (item.tier === 'EXCLUSIVE' ? { ...item, files: [...item.files, 'PROJECT'] } : item));
/** Sin stems: Trackout no se vende y las demás no los nombran. */
const noStems = LICENSES.filter((item) => item.tier !== 'TRACKOUT').map((item) => ({ ...item, files: item.files.filter((file) => file !== 'STEMS') }));
/** b1–b2: las cinco; b3 y b5: solo Basic y Premium; b4: exclusiva vendida; b6: sin stems; b7: con samples sin limpiar; el resto no se vende. */
const sold = new Set(['b4']);
const samplesOf = (id) => id === 'b7';
const forSale = (id) => (sold.has(id) ? [] : id === 'b1' || id === 'b7' ? LICENSES : id === 'b6' ? noStems : id === 'b2' ? withProject : id === 'b3' || id === 'b5' ? LICENSES.slice(0, 2) : []);
const CONTRACT = path.join(ROOT, 'cloud-server', 'store', 'license-v3.en.md');
function contract(l, buyer, beat) {
  // El texto de verdad si la rama lo trae; si no, uno corto con la misma forma.
  const source = fs.existsSync(CONTRACT) ? /<!-- INICIO -->\r?\n([\s\S]*?)\r?\n<!-- FIN -->/.exec(fs.readFileSync(CONTRACT, 'utf8'))?.[1] : null;
  return (source ?? `# Beat License Agreement: {{license_name}}\n\nAgreement no. (sample) · Terms v1\n\n| | |\n|---|---|\n| **Licensor** (the producer and seller) | {{seller_name}} (@maya) |\n| **Licensee** (the buyer) | {{buyer_name}} |\n| **Beat** | {{beat_title}} |\n| **Price** | {{price}}, paid once |\n\nThis is a short sample. BeatGaler is not the seller and is not a party.\n\n## 1. What the Licensee may do\n\nThe Licensor grants the Licensee a worldwide license to use the Beat to make one new song, and to release, sell, stream, perform and promote it within the limits in section 2.\n\n## 2. Limits\n\n{{limits}}\n\n## 3. Credit\n\nThe Licensee must credit **"Prod. by @maya"** wherever credits can be shown.`)
    .replaceAll('{{license_name}}', l.name).replaceAll('{{buyer_name}}', buyer).replaceAll('{{seller_name}}', 'Maya Sample').replaceAll('{{seller_handle}}', 'maya').replaceAll('{{beat_title}}', beat)
    .replaceAll('{{price}}', `US$${(l.priceMinor / 100).toFixed(2)}`).replaceAll('{{limits}}', l.highlights.map((line) => `- ${line}`).join('\n')).replace(/\{\{[a-z_]+\}\}/g, '(sample)');
}

// ---------- los pedidos ----------
const orders = new Map(); // token → pedido
const FILE = { MP3: ['MASTER', 'MASTER', 'Night Drive.mp3', 8_400_000], WAV: ['FILES:0', 'WAV', 'Night Drive.wav', 41_200_000], STEMS: ['FILES:1', 'STEMS', 'Night Drive stems.zip', 412_000_000], PROJECT: ['PROJECT', 'PROJECT', 'Night Drive.zip', 96_000_000] };
function makeOrder({ tier = 'PREMIUM', beatId = 'b1', beat = BEATS.find((item) => item.beatId === beatId), l = LICENSES.find((item) => item.tier === tier), handle = 'maya', status = 'PENDING', token = randomBytes(16).toString('base64url'), buyer = 'Sam Sample', ...more } = {}) {
  orders.set(token, { orderId: `order-${orders.size + 1}`, status, delivered: status !== 'PENDING' && status !== 'EXPIRED', available: status === 'PAID', beatId: beat.beatId, beatName: beat.name, bpm: beat.bpm, key: beat.key, tier, licenseName: l.name, amountMinor: l.priceMinor,
    currency: 'usd', seller: { handle, name: 'Maya Sample' }, buyerName: buyer, claimed: false, license: { files: l.files, samples: samplesOf(beat.beatId) }, terms: { version: 'v3', sha256: 'sample', text: contract(l, buyer, beat.name) },
    files: status === 'PAID' ? l.files.map((kind) => ({ slot: FILE[kind][0], role: FILE[kind][1], filename: FILE[kind][2], mime: null, plainSize: FILE[kind][3] })).concat({ slot: 'ARTWORK', role: 'ARTWORK', filename: 'cover.jpg', mime: 'image/jpeg', plainSize: 90_000 }) : [], ...more });
  return token;
}
const T = (name) => `Sonda${name}`.padEnd(22, 'x').slice(0, 22);
makeOrder({ token: T('Ready'), status: 'PAID' });
makeOrder({ token: T('Exclusive'), status: 'PAID', beatId: 'b2', l: withProject[4], tier: 'EXCLUSIVE' });
makeOrder({ token: T('Samples'), status: 'PAID', beatId: 'b7' });
for (const status of ['PENDING', 'DISPUTED', 'REFUNDED', 'EXPIRED']) makeOrder({ token: T(status), status });
orders.get(makeOrder({ token: T('Review'), status: 'PENDING' })).review = true;
/** El IVA de los países que lo llevan aquí. */
const TAXES = [{ country: 'ES', name: 'VAT', rateBps: 2100 }, { country: 'GB', name: 'VAT', rateBps: 2000 }];
const taxOf = (tax, priceMinor) => Math.round((priceMinor * tax.rateBps) / 10_000);
const taxed = (list) => list.map((l) => ({ ...l, taxMinor: Object.fromEntries(TAXES.map((tax) => [tax.country, taxOf(tax, l.priceMinor)])) }));
const withTax = (country, l) => { const tax = TAXES.find((item) => item.country === country); return tax && { tax: { ...tax, taxMinor: taxOf(tax, l.priceMinor) }, pay: { publishableKey: 'pk_test_sonda' } }; };
makeOrder({ token: T('Tax'), ...withTax('ES', LICENSES[1]) });
makeOrder({ token: T('TaxNo'), buyer: 'Sam Declined', ...withTax('ES', LICENSES[1]) });
makeOrder({ token: T('TaxPaid'), status: 'PAID', ...withTax('ES', LICENSES[1]), pay: undefined });
makeOrder({ token: T('Country'), status: 'EXPIRED', countryMismatch: true });
/** Cómo va el pago de un pedido con IVA. `cardId`: acaban de dar una tarjeta. */
function cardPayment(order, cardId) {
  if (order.status === 'PAID') return { status: 'PAID', problem: null, action: null };
  if (cardId && !/declined/i.test(order.buyerName)) { order.paying = true; pay(order); }
  return order.paying ? { status: 'WAITING', problem: null, action: null } : { status: 'CARD', problem: /declined/i.test(order.buyerName) ? 'CARD_DECLINED' : null, action: null };
}
const pay = (order) => setTimeout(() => {
  const token = [...orders].find(([, item]) => item === order)?.[0], tier = order.tier;
  const { files } = orders.get(makeOrder({ status: 'PAID', tier }));
  orders.set(token, { ...order, status: 'PAID', delivered: true, available: true, files });
  shop?.sold.unshift({ orderId: order.orderId, status: 'PAID', beatId: order.beatId, beatName: order.beatName, tier, amountMinor: order.amountMinor, currency: 'usd', buyerName: order.buyerName, paidAt: new Date().toISOString() });
}, 5_000);

class Refused extends Error { constructor(status, code, detail = {}) { super(code); Object.assign(this, { status, code, detail }); } }
const gone = () => new Refused(404, 'NOT_FOUND');
function store(route, body) {
  if (body.handle === SELLER) return sellerStore(route, body);
  const beat = BEATS.find((item) => item.beatId === body.beatId);
  if (route === 'public/prices') return { currency: 'usd', prices: Object.fromEntries(body.beatIds.filter((id) => sold.has(id) || forSale(id).length).map((id) => [id, { fromMinor: forSale(id)[0]?.priceMinor ?? null, soldExclusive: sold.has(id) }])) };
  if (route === 'public/offer') {
    if (!beat || (!sold.has(beat.beatId) && !forSale(beat.beatId).length)) throw gone();
    return { beatId: beat.beatId, name: beat.name, seller: { handle: 'maya', name: 'Maya Sample', country: 'CA' }, currency: 'usd', soldExclusive: sold.has(beat.beatId), samples: samplesOf(beat.beatId), termsVersion: 'v3', priorLicenses: 3,
      buyerCountries: ['US', 'CA', 'MX', 'GB', 'ES'], taxes: TAXES, licenses: taxed(forSale(beat.beatId)) };
  }
  const l = LICENSES.find((item) => item.tier === body.tier);
  if (route === 'public/terms') return { tier: l.tier, termsVersion: 'v3', text: contract(l, '[Your legal name]', beat.name) };
  if (route === 'public/checkout' || route === 'checkout') {
    const refused = { price: [409, 'PRICE_CHANGED', { priceMinor: l.priceMinor }], terms: [409, 'TERMS_CHANGED'], sold: [409, 'SOLD_EXCLUSIVE'], taken: [409, 'EXCLUSIVE_UNAVAILABLE'], closed: [409, 'COUNTRY_NOT_AVAILABLE', { role: 'BUYER' }],
      provider: [502, 'PAYMENT_PROVIDER_UNAVAILABLE'], signed: [401, 'UNAUTHENTICATED'] }[body.legalName.split(' ')[0].toLowerCase()];
    if (refused) throw new Refused(...refused);
    const token = makeOrder({ tier: body.tier, beatId: body.beatId, buyer: body.legalName, ...withTax(body.country, l) });
    return { orderId: orders.get(token).orderId, checkoutUrl: orders.get(token).pay ? `${APP}/o/${token}` : `${APP}/__pago/${token}`, orderPath: `/o/${token}` };
  }
  if (route === 'public/orders/open') { if (!orders.has(body.token)) throw gone(); return { order: orders.get(body.token) }; }
  if (route === 'public/orders/pay' || route === 'public/orders/pay/status') return cardPayment(orders.get(body.token), body.cardId);
  if (route === 'orders') return { orders: [{ orderId: 'order-1', status: 'PAID', beatName: 'Haze', tier: 'PREMIUM', amountMinor: 4900, currency: 'usd', sellerHandle: 'maya', delivered: true, copyBeatId: 'visual-9', orderPath: `/o/${T('Ready')}` }] };
  if (/^orders\/[^/]+\/license$/.test(route)) return { orderId: 'order-1', status: 'PAID', termsVersion: 'v3', sha256: 'sample', text: contract(LICENSES[1], 'Sam Sample', 'Haze') };
  throw gone();
}

// ---------- el camino entero ----------
// Quien vende es la Gallery de tests/visual/folders.html (`store=remote`) y su tienda el doble de las pruebas (tests/helpers/storeFakeServer.ts), que
// vive aquí: lo que se pone en venta en una página es lo que se compra en la otra.
const SELLER = 'purp4821', AFTERGLOW = { beatId: 'g29', name: 'Afterglow', bpm: 149, key: 'D minor', tags: ['trap'], color: null, color2: null, artwork: null, publishedOn: '2026-12-24', price: null, owner: { handle: SELLER } };
let shop = null, copied = false;
const onSale = () => (shop.state.seller?.state === 'READY' ? Object.entries(shop.listings.get('g29')?.tiers ?? {}).map(([tier, priceMinor]) => ({ ...LICENSES.find((item) => item.tier === tier), priceMinor })) : []);
function sellerStore(route, body) {
  const licenses = onSale();
  if (route === 'public/prices') return { currency: 'usd', prices: licenses.length ? { g29: { fromMinor: Math.min(...licenses.map((item) => item.priceMinor)), soldExclusive: false } } : {} };
  if (!licenses.length) throw gone();
  if (route === 'public/offer') return { beatId: 'g29', name: AFTERGLOW.name, seller: { handle: SELLER, name: shop.state.seller.legalName, country: 'MX' }, currency: 'usd', soldExclusive: false, samples: false, termsVersion: 'v3', priorLicenses: 0, buyerCountries: ['US', 'MX'], licenses };
  const l = licenses.find((item) => item.tier === body.tier);
  if (route === 'public/terms') return { tier: l.tier, termsVersion: 'v3', text: contract(l, '[Your legal name]', AFTERGLOW.name) };
  if (route !== 'public/checkout' || body.priceMinor !== l.priceMinor) throw new Refused(409, 'PRICE_CHANGED', { priceMinor: l.priceMinor });
  const token = makeOrder({ tier: l.tier, beat: AFTERGLOW, l, handle: SELLER, buyer: body.legalName });
  return { orderId: orders.get(token).orderId, checkoutUrl: `${APP}/__pago/${token}`, orderPath: `/o/${token}` };
}
/** Las rutas con cuenta de la Gallery: las de venta, en el doble de las pruebas; las de quien compra, aquí. */
async function accountStore(route, req, text) {
  if (route === 'orders') return { orders: [...orders].filter(([, item]) => item.seller.handle === SELLER).map(([token, item]) => ({ ...item, copyBeatId: copied ? 'g27' : null, orderPath: `/o/${token}` })) };
  if (route === 'orders/claim') { copied = true; return { beatId: 'g27' }; }
  if (route.startsWith('orders/')) return { text: [...orders.values()].find((item) => route.includes(item.orderId)).terms.text };
  const response = await shop.fetchOver(async () => Response.json({ code: 'NOT_FOUND' }, { status: 404 }))(`${APP}/api/store/v1/${route}`, { method: req.method, ...(text ? { body: text } : {}) });
  const body = await response.json();
  if (!response.ok) throw new Refused(response.status, body.code, body.detail);
  return body;
}

const FOLDER = { folderId: 'fo-00000000-0000-4000-8000-000000000001', name: 'Best of', beatCount: 6, coverBeatIds: ['b1', 'b2', 'b3', 'b4'] };
function profile(rest, handle = 'maya') {
  if (handle === SELLER) {
    if (rest === '') return { profile: { handle, line: 'Producer', colors: ['#ff6600', '#003366'], xVerified: false, publicBeats: 1, publicFolders: 0, plan: 'PRODUCER' }, viewer: { isOwner: false }, capabilities: { store: true } };
    if (rest === '/tags') return { tags: [] };
    if (rest === '/beats/g29') return { beat: AFTERGLOW };
    return { items: rest === '/beats' ? [AFTERGLOW] : [], nextCursor: null };
  }
  if (rest === '/folders') return { items: [FOLDER], nextCursor: null };
  if (rest === `/folders/${FOLDER.folderId}`) return { folder: FOLDER };
  if (rest === `/folders/${FOLDER.folderId}/beats`) return { items: BEATS.slice(0, 6), nextCursor: null };
  if (rest === '') return { profile: { handle: 'maya', line: 'Producer · Toronto', colors: ['#59b7ff', '#ff3399'], xVerified: false, publicBeats: BEATS.length, publicFolders: 1, plan: 'PRODUCER' }, viewer: { isOwner: false }, capabilities: { store: true } };
  if (rest === '/tags') return { tags: [...new Set(TAGS.flat())].map((label) => ({ label, count: 2 })) };
  if (rest === '/beats') return { items: BEATS, nextCursor: null };
  const one = BEATS.find((beat) => rest === `/beats/${beat.beatId}`);
  if (one) return { beat: one };
  throw gone();
}

/** La página del pedido: el componente y el cliente de verdad, con archivos de ejemplo. */
const orderHtml = `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" /><title>BeatGaler</title>
<style>:root { color-scheme: dark; background: #0b0b0c; color: rgba(255, 255, 255, .96); } body { margin: 0; }</style></head><body><div id="root"></div><script>
// El formulario de Stripe, dibujado aquí: el de verdad solo se ve con una clave y contra Stripe.
const append = document.head.append;
document.head.append = function (node) {
  if (!String(node.src).startsWith("https://js.stripe.com/")) return append.call(this, node);
  window.Stripe = () => ({ createPaymentMethod: async () => ({ paymentMethod: { id: "pm_sonda" } }), elements: ({ appearance: { variables: v } }) => ({ submit: async () => ({}), create: () => { let ready; return {
    on(event, then) { if (event === "ready") ready = then; }, destroy() {},
    mount(host) { const field = (label, value) => '<label style="display:grid;gap:4px;font-size:13px;color:' + v.colorTextSecondary + '">' + label + '<input value="' + value + '" style="min-width:0;font:inherit;font-size:16px;border:0;border-radius:16px;padding:14px 16px;color:' + v.colorText + ';background:' + v.colorBackground + '"></label>';
      host.innerHTML = '<div style="display:grid;gap:12px">' + field("Card number", "4242 4242 4242 4242") + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">' + field("Expiration date", "12 / 30") + field("Security code", "123") + "</div></div>"; ready(); } }; } }) });
  node.onload();
};
</script><script type="module">
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { OrderPage } from "/src/features/store/orders/OrderPage.tsx";
import { storeClient } from "/src/features/store/storeClient.ts";
import { getProceduralBeatBackgroundDataUrl } from "/src/lib/proceduralBeatBackground.ts";
import "/src/design-system/tokens.css";
import "/src/design-system/system.css";
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const files = { cover: async () => getProceduralBeatBackgroundDataUrl("b1"), async save(order, file, onProgress) { for (let i = 1; i <= 20; i++) { await wait(150); onProgress(i / 20); } } };
createRoot(document.getElementById("root")).render(createElement(OrderPage, { token: location.pathname.split("/")[2], client: storeClient, files, canceled: new URLSearchParams(location.search).get("canceled") === "1" }));
</script></body></html>`;
const payHtml = (token) => `<!doctype html><meta name="viewport" content="width=device-width"><title>Pago falso</title><body style="font:18px/1.6 system-ui;max-width:420px;margin:15vh auto;padding:0 24px">
<h1>Página de pago falsa</h1><p>Aquí iría la página de Stripe del productor. No se cobra nada.</p>
<p><a href="/__pago/${token}/pagar">Pagar</a> · <a href="/o/${token}?canceled=1">Cancelar</a></p>`;

const double = {
  name: 'sonda-tienda-compra',
  enforce: 'pre', // antes que la entrada ligera de verdad (vite.config), que pediría los archivos al Cloud
  configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      const url = new URL(req.url, 'http://sonda');
      const html = async (text) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(await server.transformIndexHtml(url.pathname, text));
      const payment = /^\/__pago\/([\w-]+)(\/pagar)?$/.exec(url.pathname);
      if (payment) {
        if (!payment[2]) return html(payHtml(payment[1]));
        pay(orders.get(payment[1]));
        return res.writeHead(302, { Location: `/o/${payment[1]}` }).end();
      }
      if (url.pathname.startsWith('/o/')) return html(orderHtml);
      if (url.pathname === '/__stripe') return html(`<!doctype html><title>Stripe falso</title><a href="/tests/visual/folders.html?looks=1&store=remote&return=1">Volver</a>`);
      const mine = /^\/api\/store\/v1\/(.+)$/.exec(url.pathname)?.[1];
      if (!mine && !url.pathname.startsWith('/beatgaler-api/')) return next();
      let text = '';
      for await (const chunk of req) text += chunk;
      const answer = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
      try {
        if (mine) return answer(200, await accountStore(mine, req, text));
        const body = text ? JSON.parse(text) : {};
        const route = /^\/beatgaler-api\/store\/v1\/(.+)$/.exec(url.pathname)?.[1];
        const [, handle, page] = /^\/beatgaler-api\/catalog\/v1\/public\/profiles\/(maya|purp4821)(.*)$/.exec(url.pathname) ?? [];
        if (route) { await sleep(250); return answer(200, store(route, body)); }
        if (page !== undefined && req.method === 'GET') return answer(200, profile(page, handle));
        throw gone();
      } catch (error) {
        return answer(error.status ?? 500, { error: error.message, code: error.code ?? 'ERROR', detail: error.detail ?? {} });
      }
    });
  },
};
const server = await createServer({
  root: ROOT, mode: 'web', envFile: false, logLevel: 'error', clearScreen: false, plugins: [double],
  resolve: { alias: { 'node:crypto': path.join(ROOT, 'tests', 'visual', 'nodeCryptoStub.ts') } },
  server: { host: '127.0.0.1', port: values.ver ? 4395 : 0, strictPort: Boolean(values.ver), watch: null, hmr: false },
});
await server.listen();
const APP = server.resolvedUrls.local[0].replace(/\/$/, '');
const { storeServer } = await server.ssrLoadModule('/tests/helpers/storeFakeServer.ts');
const openShop = () => { copied = false; for (const [token, item] of orders) if (item.seller.handle === SELLER) orders.delete(token);
  shop = storeServer({ stripeUrl: `${APP}/__stripe`, beats: (id) => ({ public: id === 'g29', classes: ['MP3', 'WAV', 'STEMS'] }), sales: [] }); };
openShop();
if (values.ver) console.log(`Tienda de prueba: ${APP}/maya   (Ctrl+C para cerrar)`);
if (!OUT) await new Promise(() => {});

// ---------- capturas ----------
const PHONE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const phone = (width, height) => ({ args: ['--hide-scrollbars'], mobileEmulation: { deviceMetrics: { width, height, pixelRatio: 2, mobile: true, touch: true }, userAgent: PHONE_UA } });
const DEVICES = [['tel-390', phone(390, 844), ['dark', 'light']], ['tel-320', phone(320, 640), ['dark']], ['pc-1440', { args: ['--window-size=1440,1000', '--force-device-scale-factor=1'] }, ['dark', 'light']]];
const tap = (selector) => async (b) => { const el = await b.$(selector); await el.waitForExist({ timeout: 20_000 }); await b.execute((node) => node.click(), el); await sleep(700); };
const write = (name, value) => async (b) => { const el = await b.$(`[name="${name}"]`); await el.waitForExist({ timeout: 30_000 }); await el.setValue(value); };
const seen = (selector) => async (b) => { await b.$(selector).waitForExist({ timeout: 30_000 }); };
const fill = (legalName, country = 'US') => [write('legalName', legalName), write('email', 'sam@example.com'), async (b) => { await b.$('[name="country"]').selectByAttribute('value', country); }, tap('[name="accept"]')];
const failing = (legalName, tier = 2) => [tap('.bgb-price'), tap(`.bgb-tiers li:nth-child(${tier}) button`), ...fill(legalName), tap('.bgb-pay [type="submit"]'), () => sleep(900)];
const SHOTS = [
  ['01-perfil', '/maya', [seen('.bgb-price')]],
  ['01-carpeta', `/maya/f/${FOLDER.folderId}`, [seen('.bg-row .bgb-price')]],
  ['02-ficha-del-beat', '/maya/b/b1', [seen('.bgb-buy')]],
  ['03-licencias', '/maya', [tap('.bgb-price'), seen('.bgb-tier b')]],
  ['04-pagar', '/maya', [tap('.bgb-price'), tap('.bgb-tiers li:nth-child(2) button'), seen('.bgb-gist')]],
  ['05-pagar-listo', '/maya', [tap('.bgb-price'), tap('.bgb-tiers li:nth-child(2) button'), ...fill('Sam Sample')]],
  ['05-pagar-con-iva', '/maya', [tap('.bgb-price'), tap('.bgb-tiers li:nth-child(2) button'), ...fill('Sam Sample', 'ES'), tap('[name="deliverNow"]')]],
  ['06-leer-contrato', '/maya', [tap('.bgb-price'), tap('.bgb-tiers li:nth-child(2) button'), tap('.bgb-pay > .bgb-link'), seen('.bgb-license')]],
  ['07-exclusiva', '/maya', [tap('.bgb-price'), tap('.bgb-tiers li:nth-child(5) button'), seen('.bgb-gist')]],
  ['14-sin-stems', '/maya/b/b6?buy', [seen('.bgb-tier b')]],
  ['15-sin-stems-pagar', '/maya/b/b6?buy=UNLIMITED', [seen('.bgb-gist')]],
  ['16-samples-licencias', '/maya/b/b7?buy', [seen('.bgb-tier b')]],
  ['17-samples-pagar', '/maya/b/b7?buy=UNLIMITED', [seen('.bgb-gist')]],
  ['18-samples-pedido', `/o/${T('Samples')}`, [seen('.bgb-order-head img')]],
  ['08-falta-un-dato', '/maya', [tap('.bgb-price'), tap('.bgb-tiers li:nth-child(1) button'), tap('.bgb-pay [type="submit"]')]],
  ['09-pais-cerrado', '/maya', [tap('.bgb-price'), tap('.bgb-tiers li:nth-child(1) button'), async (b) => { await b.$('[name="country"]').selectByAttribute('value', 'JP'); }]],
  ['10-precio-cambiado', '/maya', failing('Price Sample')],
  ['11-exclusiva-reservada', '/maya', failing('Taken Sample', 5)],
  ['12-error-de-pago', '/maya', failing('Provider Sample')],
  ['13-exclusiva-vendida', '/maya/b/b4?buy', [seen('.bgb-message')]],
  ['20-confirmando', `/o/${T('PENDING')}`, [seen('.sm-spin')]],
  ['20-pagar-iva', `/o/${T('Tax')}`, [seen('.bgb-card input')]],
  ['20-tarjeta-rechazada', `/o/${T('TaxNo')}`, [seen('.bgb-card input')]],
  ['21-comprado-iva', `/o/${T('TaxPaid')}`, [seen('.bgb-order-head img')]],
  ['20-otro-pais', `/o/${T('Country')}`, [seen('.bgb-order-head')]],
  ['20-en-revision', `/o/${T('Review')}`, [seen('.bgb-order-head')]],
  ['21-comprado', `/o/${T('Ready')}`, [seen('.bgb-order-head img')]],
  ['22-descargando', `/o/${T('Exclusive')}`, [seen('.bgb-order-head img'), tap('[aria-label="Download WAV"]')]],
  ['23-contrato-comprado', `/o/${T('Ready')}`, [tap('.bg-list .bg-row:last-child .bg-btn'), seen('.bgb-license')]],
  ['24-cancelado', '/maya', [tap('.bgb-price'), tap('.bgb-tiers li:nth-child(2) button'), ...fill('Sam Sample'), tap('.bgb-pay [type="submit"]'), tap('a[href*="canceled"]'), seen('.bgb-order-acts')]],
  ['25-devuelto', `/o/${T('REFUNDED')}`, [seen('.bgb-order-head')]],
  ['26-no-existe', `/o/${T('Nowhere')}`, [seen('.sm-gone')]],
  ['27-copyright', '/copyright', [seen('.lab-legal-content')]],
  ['28-store-terms', '/store-terms', [seen('.lab-legal-content')]],
  ['30-comprado-en-la-gallery', '/tests/visual/copies.html?copy=object&store', [seen('.bgb-owned')]],
  ['31-tarjeta-licensed', '/tests/visual/gallery.html?copy&store', [seen('.bgb-licensed'), async (b) => { await b.execute(() => document.querySelector('.bgb-licensed').scrollIntoView({ block: 'center' })); }], 'pc'],
];
/** Lo primero que casa con un selector y empieza por un texto. */
const press = (selector, text) => async (b) => {
  await b.waitUntil(() => b.execute((s, t) => [...document.querySelectorAll(s)].some((item) => !t || item.textContent.trim().startsWith(t)), selector, text), { timeout: 30_000, timeoutMsg: `no está ${selector} «${text ?? ''}»` });
  await b.execute((s, t) => [...document.querySelectorAll(s)].find((item) => !t || item.textContent.trim().startsWith(t)).click(), selector, text);
  await sleep(700);
};
const says = (text) => async (b) => { await b.waitUntil(() => b.execute((t) => document.body.innerText.includes(t), text), { timeout: 30_000, timeoutMsg: `no dice «${text}»` }); };
const at = (route) => async (b) => { await b.url(APP + route); };
const GALLERY = '/tests/visual/folders.html?looks=1&store=remote';
const inGallery = async (b) => { await b.waitUntil(() => b.execute(() => !!document.querySelector('[data-gallery-revealed="true"] [data-beat-card-id]')), { timeout: 60_000 }); await sleep(1200); };
const selling = (isPhone) => [press('button[aria-label="Account"]'), ...(isPhone ? [press('.bgst-phone .bg-row', 'Selling')] : [press('[role="menuitem"]', 'Settings'), press('.bgst nav button', 'Selling')])];
const WALK = (isPhone) => [
  ['1-conectar', [at(GALLERY), inGallery, ...selling(isPhone), async (b) => { await b.$('.bgsl-fields input').setValue('Alex Rivera'); await b.$('.bg-country select').selectByAttribute('value', 'MX'); }, tap('.bgsl-accept input')]],
  ['2-listo-para-vender', [press('.bgsl-setup button', 'Connect Stripe'), press('a', 'Volver'), says('Ready to sell')]],
  ['3-poner-en-venta', [at(GALLERY), inGallery, press('[data-beat-card-id="g29"] .bg-card-title'), press('.bgsl-row [role="switch"]'), seen('.bgsl-window')]],
  ['4-en-venta', [press('.bgsl-window > button', 'Put on sale'), says('From $29')]],
  ['5-perfil', [at(`/${SELLER}`), says('from $29')]],
  ['6-comprar', [tap('.bgb-price'), tap('.bgb-tiers li:nth-child(2) button'), ...fill('Mika Sol')]],
  ['7-pedido', [tap('.bgb-pay [type="submit"]'), press('a', 'Pagar'), says('Your files are ready')]],
  ['8-en-mi-gallery', [async (b) => { await b.execute(() => localStorage.setItem('beatgaler:store-bought:v1', '1')); }, at(GALLERY), says('is in your Gallery'), async (b) => { await b.execute(() => document.querySelector('.bgb-licensed')?.scrollIntoView({ block: 'center' })); }, seen('.bgb-licensed')]],
  ['9-sales', [at(GALLERY), inGallery, ...selling(isPhone), press('.bgst button', 'Sales'), says('Mika Sol')]],
];
const shots = SHOTS.filter(([name]) => !values.solo || values.solo.split(',').some((part) => name.includes(part)));
/** Espera a que terminen las animaciones de entrada (las que giran sin fin no cuentan): con la máquina cargada, un tiempo fijo las corta. */
const settled = async (b) => {
  await sleep(400);
  await b.waitUntil(() => b.execute(() => document.getAnimations().every((item) => item.playState !== 'running' || item.effect?.getComputedTiming().iterations === Infinity)), { timeout: 15_000 }).catch(() => {});
  await sleep(200);
};
const problems = [];
const { chromedriver, chromeBinary } = localChromeOptions();
try {
  for (const [device, { args, mobileEmulation }, themes] of DEVICES) for (const theme of themes) {
    if (values.equipo && !`${device}-${theme === 'dark' ? 'oscuro' : 'claro'}`.includes(values.equipo)) continue;
    const browser = await remote({ logLevel: 'error', capabilities: { browserName: 'chrome', 'wdio:chromedriverOptions': { binary: chromedriver },
      'goog:chromeOptions': { binary: chromeBinary, args: ['--headless=new', '--mute-audio', '--no-first-run', '--lang=en-US', ...args], ...(mobileEmulation ? { mobileEmulation } : {}) } } });
    try {
      await browser.url(`${APP}/web-health`);
      await browser.execute((value) => localStorage.setItem('beatgaler:web-theme:v1', value), theme);
      if (values.camino) {
        openShop();
        for (const [name, steps] of WALK(device.startsWith('tel'))) {
          const id = `camino-${name}-${device}-${theme === 'dark' ? 'oscuro' : 'claro'}`;
          for (const step of steps) await step(browser);
          await settled(browser);
          await browser.saveScreenshot(path.join(OUT, `${id}.png`));
          console.log(id);
        }
        continue;
      }
      for (const [name, route, steps, only] of shots) {
        if (only && !device.startsWith(only)) continue;
        const id = `${name}-${device}-${theme === 'dark' ? 'oscuro' : 'claro'}`;
        const open = async () => {
          await browser.execute(() => sessionStorage.clear());
          await browser.url(APP + route);
          for (const step of steps) await step(browser);
          if (route.startsWith('/tests/visual/')) await browser.execute((value) => { document.documentElement.dataset.theme = value; }, theme); // esas páginas no leen el tema guardado
        };
        // Vite prepara dependencias la primera vez que aparecen y recarga la página a medias: un segundo intento, y si falla se dice.
        try { await open().catch(open); } catch (error) { problems.push(`${id}: ${String(error.message).split('\n')[0]}`); }
        await settled(browser);
        await browser.saveScreenshot(path.join(OUT, `${id}.png`));
        const { text, wide } = await browser.execute(() => ({ text: document.body.innerText, wide: document.documentElement.scrollWidth - document.documentElement.clientWidth }));
        if (/telegram/i.test(text)) problems.push(`${id}: nombra al proveedor de almacenamiento`);
        if (wide > 1) problems.push(`${id}: se sale ${wide} px a lo ancho`);
        console.log(id);
      }
    } finally { await browser.deleteSession().catch(() => {}); }
  }
} finally { await server.close(); }
if (problems.length) { console.error(`FALLO:\n${problems.join('\n')}`); process.exit(1); }
console.log(`OK: capturas en ${OUT}`);
process.exit(0);
