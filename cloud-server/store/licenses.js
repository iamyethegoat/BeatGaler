'use strict';
// Las 5 licencias de la tienda (propietario 19-dic: «solo 5 licencias, nada más»). Puro: sin SQL ni reloj.
// Una sola tabla (LICENSES) de la que salen las tres cosas que ve la gente: el resumen de la hoja de compra (summaryOf), los archivos
// que se entregan (filesOf) y el texto del contrato (renderTerms). Así el resumen y el contrato no pueden decir cosas distintas.
// Cada productor pone el precio de cada licencia en cada beat; aquí solo está el sugerido.
// Los archivos: `needs` son los que el beat debe tener para que la licencia se venda; `extras`, los que van incluidos si el beat los tiene.
//
// `samples`: si el productor declaró que ese beat lleva samples sin limpiar.
//
// El texto del contrato es store/license-v3.en.md (lo que hay entre INICIO y FIN); las condiciones de la tienda, store/store-terms-v3.en.md.
// v3 (24-dic-2026) añade PayPal, el IVA y la entrega inmediata; los pedidos de antes conservan su texto. BORRADOR: no los ha revisado un abogado.
// Cualquier cambio de redacción o de cifras es una versión nueva: un pedido guarda su texto ya rellenado y su SHA-256, y nunca se vuelve a generar;
// un productor vuelve a firmar.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TERMS_VERSION = 'v3';
const CURRENCY = 'usd';
const PRICE_MIN_MINOR = 100; // 1 US$
const PRICE_MAX_MINOR = 1_000_000; // 10 000 US$ (el tope de PriceField en la Web)
// Comisión de BeatGaler por venta, en puntos básicos (propietario, 22-dic: 0 % para todos). Es el único sitio donde vive: con otro valor,
// el checkout la cobra como application_fee_amount del cargo directo y la guarda en store_orders.fee_minor.
const PLATFORM_FEE_BPS = 0;
const U = null; // sin límite
const license = (name, needs, extras, suggestedPriceMinor, limits) =>
  Object.freeze({ name, needs: Object.freeze(needs), extras: Object.freeze(extras), suggestedPriceMinor, limits: Object.freeze(limits) });
// limits: audioStreams, sales, musicVideos, videoStreams (0 = el video no se monetiza), radioStations: número o null (ilimitado);
// termYears: null = lo que dure el derecho de autor (15 años si el productor está en México: termOf); contentId: NONE (el artista no registra ni
// monetiza) | MONETIZE (monetiza hasta el tope, no registra) |
// REGISTER (puede registrar); exclusive: el beat deja de venderse.
const LICENSES = Object.freeze({
  BASIC: license('Basic', ['MP3'], [], 2900, {
    audioStreams: 100_000,
    sales: 2_000,
    musicVideos: 1,
    videoStreams: 0,
    radioStations: 1,
    termYears: 10,
    contentId: 'NONE',
    exclusive: false,
  }),
  PREMIUM: license('Premium', ['MP3', 'WAV'], [], 4900, {
    audioStreams: 250_000,
    sales: 5_000,
    musicVideos: 1,
    videoStreams: 100_000,
    radioStations: 2,
    termYears: 10,
    contentId: 'MONETIZE',
    exclusive: false,
  }),
  TRACKOUT: license('Trackout', ['MP3', 'WAV', 'STEMS'], [], 9900, {
    audioStreams: 500_000,
    sales: 10_000,
    musicVideos: 2,
    videoStreams: 500_000,
    radioStations: 3,
    termYears: 10,
    contentId: 'MONETIZE',
    exclusive: false,
  }),
  UNLIMITED: license('Unlimited', ['MP3', 'WAV'], ['STEMS'], 19900, {
    audioStreams: U,
    sales: U,
    musicVideos: U,
    videoStreams: U,
    radioStations: U,
    termYears: 10,
    contentId: 'MONETIZE',
    exclusive: false,
  }),
  EXCLUSIVE: license('Exclusive', ['MP3', 'WAV'], ['STEMS'], 49900, {
    audioStreams: U,
    sales: U,
    musicVideos: U,
    videoStreams: U,
    radioStations: U,
    termYears: null,
    contentId: 'REGISTER',
    exclusive: true,
  }),
});
const TIERS = Object.freeze(Object.keys(LICENSES));
// Iguales en las cinco.
const COMMON = Object.freeze({
  paidPerformances: true,
  writerSharePercent: 50,
  credit: 'Prod. by @{handle}',
  resaleOfInstrumental: false,
  territory: 'Worldwide',
});

const isTier = (tier) => typeof tier === 'string' && Object.hasOwn(LICENSES, tier);
function licenseOf(tier) {
  if (!isTier(tier)) throw new TypeError(`unknown license tier: ${String(tier).slice(0, 40)}`);
  return LICENSES[tier];
}
// Lo que recibe quien compra esta licencia de un beat que tiene los archivos `has`: los necesarios y los extras que haya. El proyecto es un
// extra solo de la exclusiva y solo si el productor lo marcó en ese beat. Es la única lista: resumen, contrato, pedido y entrega salen de ella.
function filesOf(tier, has, { includeProject = false } = {}) {
  const l = licenseOf(tier);
  const extras = tier === 'EXCLUSIVE' && includeProject ? [...l.extras, 'PROJECT'] : l.extras;
  return [...l.needs, ...extras.filter((f) => has.includes(f))];
}
// Los archivos sin los que esta licencia no se puede vender y que el beat no tiene.
const missingFiles = (tier, has) => licenseOf(tier).needs.filter((f) => !has.includes(f));
// La clase de archivo de un slot del beat (por su rol), o null si ninguna licencia lo entrega (SAMPLES, LOOP, LEGACY_OTHER, METADATA).
function fileClassOf({ slotKey, role } = {}) {
  if (slotKey === 'MASTER' || slotKey === 'ARTWORK') return 'MP3';
  if (slotKey === 'PROJECT') return 'PROJECT';
  if (typeof slotKey === 'string' && slotKey.startsWith('FILES:') && (role === 'WAV' || role === 'STEMS')) return role;
  return null;
}
const feeOf = (amountMinor) => Math.floor((amountMinor * PLATFORM_FEE_BPS) / 10_000);
const money = (minor) => `US$${(minor / 100).toFixed(2)}`;
const count = (n) => (n === null ? 'unlimited' : n.toLocaleString('en-US'));
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

// ---------- los textos ----------
const readText = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8').replace(/\r\n/g, '\n');
const LICENSE_SOURCE = readText('license-v3.en.md');
const TEMPLATE = (() => {
  const found = /<!-- INICIO -->\n([\s\S]*?)\n<!-- FIN -->/.exec(LICENSE_SOURCE);
  if (!found) throw new Error('license-v3.en.md: the contract must sit between INICIO and FIN');
  return `${found[1].trim()}\n`;
})();
// En la exclusiva no hay límites de cantidad: el resto de la sección 2 (definiciones y «al llegar a un límite») se omite.
const LIMITS_REST_RE = /\n\nThe limits are totals[\s\S]*?\{\{upgrade_note\}\}/;
if (!LIMITS_REST_RE.test(TEMPLATE)) throw new Error('license-v3.en.md: section 2 changed shape');
// Lo que firma el productor al activar las ventas: la plantilla del contrato y las condiciones de la tienda, con una sola versión y huella.
const SELLER_TERMS = Object.freeze({ version: TERMS_VERSION, sha256: sha256(`${TEMPLATE}\n${readText('store-terms-v3.en.md')}`) });

// Los valores de cada licencia, tal como los fija license-v3.en.md («Values for each license»; una prueba comprueba que coinciden).
const TEXT = Object.freeze({
  songCount: ['one new song', 'one or more new songs'],
  transferException: ['', ', except together with the New Song and with all the duties in this agreement'],
  syncClause: [
    "Use the New Song in films, series, games, ads or other people's videos. Music videos are allowed within section 2.",
    'Use the Beat in films, series, games or ads without the New Song.',
  ],
  exclusiveClause: [
    'The Licensor may keep selling licenses of the Beat to others, including an exclusive one. If the Licensor sells an exclusive license later, this license stays valid until its own term or limits end, but it cannot be renewed or upgraded.',
    'From the Effective Date, the Licensor will not license, release or sell the Beat to anyone else, or use it in a new song. **Licenses sold before the Effective Date stay valid until their own term or limits end, and the Licensor will not renew or upgrade them.** On the Effective Date, {{prior_licenses}} earlier licenses of the Beat sold through BeatGaler are active. The Licensor may also have sold licenses elsewhere, and lists them within 5 business days if the Licensee asks. The Licensor may keep the Beat on their profile, marked as sold, as part of their portfolio.',
  ],
  upgradeNote:
    'If the Licensor has sold an exclusive license to someone else, a higher license is no longer available and the Licensee must stop that use.',
  term: Object.freeze({
    YEARS_10: ['10 years', 'This license lasts 10 years from the Effective Date.'],
    COPYRIGHT: [
      'As long as copyright lasts',
      'This license lasts as long as copyright in the Beat lasts. If the law that applies only allows a shorter time, it lasts the longest time that law allows.',
    ],
    YEARS_15: ['15 years', 'This license lasts 15 years from the Effective Date.'],
  }),
  contentId: Object.freeze({
    NONE: 'The Licensee may not register the Beat or the New Song in YouTube Content ID or any similar system, and may not earn money from videos of the New Song.',
    MONETIZE:
      "The Licensee may not register the Beat or the New Song in YouTube Content ID or any similar system. The Licensee may earn money from videos of the New Song within the limits in section 2. If the Licensor's own Content ID claims one of those videos, the Licensor releases the claim within 5 business days after notice.",
    REGISTER:
      'The Licensee may register the New Song in YouTube Content ID or a similar system if the rules of that system allow it. The Beat on its own may not be registered. Earlier licensees may be using the same Beat legally: the Licensee releases any claim against them within 5 business days after notice. The Licensor removes the Beat from any such system within 5 business days after the Effective Date.',
  }),
  noLimits: 'There are no limits of quantity.',
  // [sin samples declarados, con samples sin limpiar]
  samples: Object.freeze({
    label: ['None that need to be cleared', 'Contains uncleared samples. See section 9'],
    notice:
      '**The Beat contains uncleared samples. The Licensee must clear them before releasing the New Song. Section 9 explains it, and it applies before everything else in this agreement.**',
    contentId:
      '**Until the samples are cleared, the Licensee may not register the New Song in any of these systems or earn money from videos of it.**',
    rights: [
      'they made the Beat or have all the rights needed to grant this license;',
      'they made everything in the Beat except the uncleared samples, or have all the rights needed to license it;',
    ],
    promise: [
      'the Beat contains no recording or composition by someone else without permission. Royalty-free sounds used under their own license are allowed. Selling the Beat without saying that it has a sample that is not cleared breaks this promise;',
      'they told the Licensee before the purchase that the Beat contains uncleared samples. If the Licensee asks which ones, the Licensor says everything they know about them within 5 business days;',
    ],
    clause: [
      '**Uncleared samples.** The Beat uses parts of recordings or songs that belong to other people who have not given permission yet. This license covers only what belongs to the Licensor. It gives no rights in the samples, and the Licensor does not promise that their owners will give permission or at what price.',
      'Before releasing, selling or streaming the New Song, or using it in any other way to earn money, the Licensee must get written permission from the owners of each sample, for both the recording and the composition, or take the samples out. The Licensee pays for that permission. If the Licensee uses the New Song without it, the Licensee answers for it, not the Licensor. Not getting permission is not a reason for a refund, unless the law says so.',
    ],
    claim: [
      'If the claim is valid, section 10 applies.',
      'If the claim is valid and is not about the uncleared samples, section 10 applies.',
    ],
  }),
});
const SAMPLES_HIGHLIGHT = 'Contains uncleared samples.';

// El plazo de una licencia según el país del productor (ISO de 2 letras). → { key, label, clause, years | null }
function termOf(tier, sellerCountry) {
  const { limits: l } = licenseOf(tier);
  const key = l.termYears !== null ? 'YEARS_10' : String(sellerCountry).toUpperCase() === 'MX' ? 'YEARS_15' : 'COPYRIGHT';
  return {
    key,
    label: TEXT.term[key][0],
    clause: TEXT.term[key][1],
    years: key === 'COPYRIGHT' ? null : key === 'YEARS_15' ? 15 : l.termYears,
  };
}
// Las frases de los límites: las mismas en el resumen (highlights) y en el contrato.
function limitLines(tier) {
  const { limits: l } = licenseOf(tier);
  if (l.exclusive) return [TEXT.noLimits];
  return [
    `Audio streams: ${count(l.audioStreams)}.`,
    `Paid sales or downloads: ${count(l.sales)}.`,
    `Music videos: ${count(l.musicVideos)}.`,
    l.videoStreams === 0 ? 'Monetized video streams: none.' : `Monetized video streams: ${count(l.videoStreams)}.`,
    `Radio stations: ${count(l.radioStations)}.`,
    'Paid performances: unlimited.',
  ];
}
const FILE_LABEL = Object.freeze({ MP3: 'MP3', WAV: 'WAV', STEMS: 'Track stems', PROJECT: 'Project file' });

// Lo que la Web pinta de una licencia (hoja «Choose a license»). No lleva precio: el precio es del beat (offer). `files`: los de filesOf.
function summaryOf(tier, { files, sellerCountry = null, samples = false } = {}) {
  const l = licenseOf(tier);
  const term = termOf(tier, sellerCountry);
  return {
    tier,
    name: l.name,
    files: [...files],
    samples,
    suggestedPriceMinor: l.suggestedPriceMinor,
    limits: { ...l.limits, ...COMMON, termYears: term.years },
    term: term.label,
    highlights: [...(samples ? [SAMPLES_HIGHLIGHT] : []), ...limitLines(tier), `Term: ${term.label}.`],
    termsVersion: TERMS_VERSION,
  };
}

const stamp = (date) => `${new Date(date).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
function countryName(code) {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || code;
  } catch {
    return code;
  }
}

// El contrato de una venta (Markdown), ya rellenado, con su huella. `files`: los de filesOf; `date`: el momento de la aceptación del comprador;
// `sellerSignedAt`: cuándo firmó el productor las condiciones; `samples`: lo declarado de ese beat; `priorLicenses`: licencias anteriores de ese beat
// que siguen vivas (solo sale en la exclusiva).
function renderTerms({
  tier,
  files,
  sellerName,
  sellerHandle,
  sellerCountry,
  sellerSignedAt,
  buyerName,
  beatTitle,
  priceMinor,
  date,
  orderId,
  priorLicenses = 0,
  samples = false,
} = {}) {
  const l = licenseOf(tier);
  const text = (v, field) => {
    if (typeof v !== 'string' || !v.trim() || /[{}|\r\n]/.test(v))
      throw new TypeError(`renderTerms: ${field} must be a one-line text without braces`);
    return v.trim();
  };
  if (!Array.isArray(files) || missingFiles(tier, files).length)
    throw new TypeError('renderTerms: files must bring what the license needs');
  if (!Number.isSafeInteger(priceMinor) || priceMinor < PRICE_MIN_MINOR || priceMinor > PRICE_MAX_MINOR)
    throw new TypeError('renderTerms: priceMinor out of range');
  if (!Number.isSafeInteger(priorLicenses) || priorLicenses < 0) throw new TypeError('renderTerms: priorLicenses must be a count');
  if (typeof sellerCountry !== 'string' || !/^[A-Z]{2}$/.test(sellerCountry))
    throw new TypeError('renderTerms: sellerCountry must be an ISO country code');
  for (const [d, field] of [
    [date, 'date'],
    [sellerSignedAt, 'sellerSignedAt'],
  ])
    if (!Number.isFinite(new Date(d ?? NaN).getTime())) throw new TypeError(`renderTerms: ${field} must be a valid date`);
  const x = l.limits.exclusive ? 1 : 0;
  const s = samples ? 1 : 0;
  const values = {
    license_name: l.name,
    version: TERMS_VERSION,
    exclusivity: x ? 'Exclusive license' : 'Non-exclusive license',
    exclusivity_lower: x ? 'an exclusive' : 'a non-exclusive',
    order_id: text(orderId, 'orderId'),
    date: new Date(date).toISOString().slice(0, 10),
    seller_name: text(sellerName, 'sellerName'),
    seller_handle: text(sellerHandle, 'sellerHandle'),
    seller_country: countryName(sellerCountry),
    buyer_name: text(buyerName, 'buyerName'),
    beat_title: text(beatTitle, 'beatTitle'),
    price: money(priceMinor),
    files: files.map((f) => FILE_LABEL[f]).join(', '),
    song_count: TEXT.songCount[x],
    transfer_exception: TEXT.transferException[x],
    sync_clause: TEXT.syncClause[x],
    exclusive_clause: TEXT.exclusiveClause[x],
    prior_licenses: String(priorLicenses),
    upgrade_note: TEXT.upgradeNote,
    limits: x
      ? TEXT.noLimits
      : limitLines(tier)
          .map((line) => `- ${line}`)
          .join('\n'),
    term_clause: termOf(tier, sellerCountry).clause,
    writer_share: String(COMMON.writerSharePercent),
    content_id: TEXT.contentId[l.limits.contentId],
    samples: TEXT.samples.label[s],
    rights_promise: TEXT.samples.rights[s],
    samples_promise: TEXT.samples.promise[s],
    claim_clause: TEXT.samples.claim[s],
    samples_notice: s ? `\n\n${TEXT.samples.notice}` : '',
    samples_content_id: s ? ` ${TEXT.samples.contentId}` : '',
    samples_clause: s ? `\n\n${TEXT.samples.clause[0]}\n\n${TEXT.samples.clause[1]}` : '',
    seller_signed_at: stamp(sellerSignedAt),
    buyer_signed_at: stamp(date),
  };
  let out = x ? TEMPLATE.replace(LIMITS_REST_RE, '') : TEMPLATE;
  // Dos pasadas: la cláusula de la exclusiva trae su propio relleno ({{prior_licenses}}).
  for (let pass = 0; pass < 2; pass++) {
    out = out.replace(/\{\{([a-z_]+)\}\}/g, (_m, key) => {
      if (!Object.hasOwn(values, key)) throw new Error(`renderTerms: no value for {{${key}}}`);
      return values[key];
    });
  }
  return { version: TERMS_VERSION, text: out, sha256: sha256(out) };
}

module.exports = {
  TERMS_VERSION,
  SELLER_TERMS,
  CURRENCY,
  PRICE_MIN_MINOR,
  PRICE_MAX_MINOR,
  PLATFORM_FEE_BPS,
  TIERS,
  TEXT,
  LICENSE_SOURCE,
  isTier,
  licenseOf,
  filesOf,
  missingFiles,
  fileClassOf,
  feeOf,
  termOf,
  summaryOf,
  renderTerms,
};
