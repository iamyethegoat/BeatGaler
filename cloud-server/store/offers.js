'use strict';
// Lo que se vende: las licencias de un beat con su precio, para su dueño y para el público.

const { CatalogAuthorityError } = require('../catalog/authority');
const { CatalogQueryError, inputInvalid, notFound } = require('../catalog/cursor');
const { resolveHandle } = require('../catalog/profiles');
const { publicBeatSql } = require('../catalog/public-visibility');
const licenses = require('./licenses');
const { conflict, isText, tierOf, priceOf } = require('./inputs');
const { SELLER_SQL } = require('./seller-rows');

const BEATS_MAX = 48;

// Lo que la tienda necesita saber de unos beats del dueño, en su generación activa: si salen en público, si son copias, y qué clases de
// archivo tienen (MP3, WAV, STEMS, PROJECT) con archivo vigente y verificado.
const BEAT_FACTS_SQL = `SELECT b.beat_id, b.version::text AS version, b.legacy_json,
    coalesce(s.beat_id IS NOT NULL AND ${publicBeatSql('b', 's')}, false) AS is_public,
    EXISTS (SELECT 1 FROM catalog_beat_copies c WHERE c.user_id = b.user_id AND c.generation_id = b.generation_id AND c.beat_id = b.beat_id) AS is_copy,
    ARRAY(SELECT DISTINCT CASE WHEN cf.slot_key = 'MASTER' THEN 'MP3' WHEN cf.slot_key = 'PROJECT' THEN 'PROJECT' ELSE fv.role END
      FROM catalog_current_files cf JOIN catalog_file_versions fv ON fv.user_id = cf.user_id AND fv.generation_id = cf.generation_id AND fv.file_id = cf.file_id
      WHERE cf.user_id = b.user_id AND cf.generation_id = b.generation_id AND cf.beat_id = b.beat_id AND fv.status = 'VERIFIED'
        AND (cf.slot_key IN ('MASTER', 'PROJECT') OR (cf.slot_key LIKE 'FILES:%' AND fv.role IN ('WAV', 'STEMS')))) AS classes
  FROM catalog_beats b LEFT JOIN catalog_beat_sharing s ON s.owner_user_id = b.user_id AND s.beat_id = b.beat_id
  WHERE b.user_id = $1 AND b.generation_id = $2 AND b.beat_id = ANY($3::text[]) AND b.state = 'ACTIVE'`;
const LISTINGS_SQL = 'SELECT beat_id, tier, price_minor, include_project FROM store_listings WHERE owner_user_id = $1 AND beat_id = ANY($2::text[])';
const SAMPLES_SQL = 'SELECT beat_id FROM store_beat_samples WHERE owner_user_id = $1 AND beat_id = ANY($2::text[])';
// Exclusiva vendida (expires_at NULL) o reservada todavía.
const HOLDS_SQL = `SELECT beat_id, expires_at FROM store_exclusive_holds
  WHERE seller_user_id = $1 AND beat_id = ANY($2::text[]) AND (expires_at IS NULL OR expires_at > $3::timestamptz)`;

// El título del beat en una línea, apto para el contrato (sin llaves ni barras de tabla).
const titleOf = (name) => name.replace(/[{}|\r\n]/g, ' ');
const nameOfDoc = (legacyJson) => {
  let doc = {};
  try { doc = JSON.parse(legacyJson) || {}; } catch { /* sin documento: sin nombre */ }
  const name = typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : 'Untitled';
  return { name, bpm: doc.bpm ?? '', key: doc.key ?? '', tags: Array.isArray(doc.tags) ? doc.tags : [] };
};
// Licencias no exclusivas de un beat que siguen vivas: pagadas (o en disputa) y dentro de su plazo.
const PRIOR_SQL = `SELECT count(*)::int AS n FROM store_orders
  WHERE seller_user_id = $1 AND beat_id = $2 AND tier <> 'EXCLUSIVE' AND status IN ('PAID', 'DISPUTED')
  AND paid_at > $3::timestamptz - interval '10 years'`;

// Las licencias de un beat tal como están guardadas y si hoy se pueden vender. → [{ tier, priceMinor, includeProject, files, missing, available }]
function tiersOf(rows, classes, { sold, ready, isPublic }) {
  return rows.map((r) => {
    const files = licenses.filesOf(r.tier, classes, { includeProject: r.include_project });
    const missing = licenses.missingFiles(r.tier, classes);
    const available = missing.length === 0 && !sold && ready && isPublic;
    return { tier: r.tier, priceMinor: r.price_minor, includeProject: r.include_project, files, missing, available };
  }).sort((a, b) => licenses.TIERS.indexOf(a.tier) - licenses.TIERS.indexOf(b.tier));
}

function createOffers({ pool, libraryTx, sellers, tax, take, now }) {
  const { sellerState, sellerReady } = sellers;
  // La lectura del vendedor: lo que diga de su biblioteca (sin aprovisionar, en cuarentena) no se distingue de «no existe».
  async function sellerRead(sellerId, fn) {
    try {
      return await libraryTx.read(sellerId, ({ client, uid, ctx }) => fn(client, uid, ctx.active_generation_id));
    } catch (error) {
      const missing = error instanceof CatalogAuthorityError && (error.status === 404 || error.status === 409);
      if (missing && !(error instanceof CatalogQueryError)) throw notFound('beat');
      throw error;
    }
  }
  // Hechos de venta de unos beats del vendedor, en su instantánea. → Map(beatId → { name, version, isPublic, isCopy, sold, samples, tiers })
  async function saleFacts(client, uid, gen, beatIds) {
    const seller = (await client.query(SELLER_SQL, [uid])).rows[0] || null;
    const beats = (await client.query(BEAT_FACTS_SQL, [uid, gen, beatIds])).rows;
    const listings = (await client.query(LISTINGS_SQL, [uid, beatIds])).rows;
    const samples = new Set((await client.query(SAMPLES_SQL, [uid, beatIds])).rows.map((r) => r.beat_id));
    const country = seller ? seller.country : null;
    const sold = new Set((await client.query(HOLDS_SQL, [uid, beatIds, new Date(now())])).rows.filter((h) => h.expires_at === null).map((h) => h.beat_id));
    const out = new Map();
    for (const b of beats) {
      const meta = nameOfDoc(b.legacy_json);
      const facts = {
        isPublic: b.is_public === true, isCopy: b.is_copy === true, sold: sold.has(b.beat_id), samples: samples.has(b.beat_id),
      };
      const mine = listings.filter((l) => l.beat_id === b.beat_id);
      const tiers = tiersOf(mine, b.classes, { sold: facts.sold, ready: sellerReady(seller), isPublic: facts.isPublic });
      out.set(b.beat_id, { ...meta, ...facts, country, version: b.version, classes: b.classes, tiers });
    }
    return { seller, beats: out };
  }

  // ---------- precios de un beat (dueño) ----------
  const listingDto = (beatId, f) => ({
    beatId, public: f.isPublic, soldExclusive: f.sold, samples: f.samples,
    tiers: f.tiers.map(({ tier, priceMinor, includeProject, files, missing, available }) => ({ tier, priceMinor, includeProject, files, missing, available })),
  });
  // GET /store/v1/beats/:beatId/listing
  async function getListing({ userId, beatId } = {}) {
    if (!isText(beatId)) throw inputInvalid('BEAT_ID');
    return sellerRead(userId, async (client, uid, gen) => {
      const { seller, beats } = await saleFacts(client, uid, gen, [beatId]);
      const f = beats.get(beatId);
      if (!f || f.isCopy) throw notFound('beat');
      const suggested = Object.fromEntries(licenses.TIERS.map((t) => [t, licenses.licenseOf(t).suggestedPriceMinor]));
      return { listing: listingDto(beatId, f), sellerState: sellerState(seller), suggested };
    });
  }
  // PUT /store/v1/beats/:beatId/listing {tiers: {BASIC: {priceMinor}, …}, includeProject?, samples?}: deja a la venta exactamente esas licencias
  // (ninguna = el beat deja de venderse). Sin precio, el sugerido. Solo beats propios, públicos y que no sean copias.
  // samples: si lleva samples sin limpiar; ausente = como estaba.
  async function putListing({ userId, era, epoch, beatId, tiers, includeProject = false, samples } = {}) {
    if (!isText(beatId)) throw inputInvalid('BEAT_ID');
    if (!tiers || typeof tiers !== 'object' || Array.isArray(tiers) || typeof includeProject !== 'boolean') throw inputInvalid('TIERS');
    if (samples !== undefined && typeof samples !== 'boolean') throw inputInvalid('SAMPLES');
    const rows = Object.entries(tiers).filter(([, v]) => v !== null && v !== undefined).map(([tier, v]) => {
      tierOf(tier);
      if (typeof v !== 'object' || Array.isArray(v)) throw inputInvalid('TIERS');
      return { tier, price: v.priceMinor === undefined || v.priceMinor === null ? licenses.licenseOf(tier).suggestedPriceMinor : priceOf(v.priceMinor) };
    });
    await libraryTx.mutate(userId, { era, epoch }, async ({ client, uid, ctx }) => {
      const f = (await saleFacts(client, uid, ctx.generation_id, [beatId])).beats.get(beatId);
      if (!f || f.isCopy) throw notFound('beat');
      if (rows.length && !f.isPublic) throw conflict('BEAT_NOT_PUBLIC', 'only a public beat can be for sale');
      await client.query('DELETE FROM store_listings WHERE owner_user_id = $1 AND beat_id = $2', [uid, beatId]);
      for (const r of rows) {
        await client.query('INSERT INTO store_listings(owner_user_id, beat_id, tier, price_minor, include_project) VALUES ($1, $2, $3, $4, $5)',
          [uid, beatId, r.tier, r.price, r.tier === 'EXCLUSIVE' && includeProject]);
      }
      if (samples === false) await client.query('DELETE FROM store_beat_samples WHERE owner_user_id = $1 AND beat_id = $2', [uid, beatId]);
      if (samples) await client.query('INSERT INTO store_beat_samples(owner_user_id, beat_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [uid, beatId]);
    });
    return getListing({ userId, beatId });
  }
  // GET /store/v1/listings: todos mis beats con precio (para pintar la píldora en mi galería). → { listings: [{ beatId, fromMinor, tiers }] }
  async function myListings({ userId }) {
    const rows = (await pool.query('SELECT beat_id, tier, price_minor FROM store_listings WHERE owner_user_id = $1 ORDER BY beat_id', [userId])).rows;
    const byBeat = new Map();
    for (const r of rows) byBeat.set(r.beat_id, [...(byBeat.get(r.beat_id) || []), r]);
    const listings = [...byBeat].map(([beatId, list]) => ({
      beatId, fromMinor: Math.min(...list.map((l) => l.price_minor)), tiers: list.map((l) => l.tier),
    }));
    return { currency: licenses.CURRENCY, listings };
  }

  // ---------- público: lo que se ofrece ----------
  async function publicSeller(handle) {
    const profile = isText(handle, 64) ? await resolveHandle(pool, handle) : null;
    if (!profile) throw notFound('profile');
    return profile;
  }
  // POST /store/v1/public/prices {handle, beatIds (1..48)} → { prices: { beatId: { fromMinor, soldExclusive } } } solo de los que se venden.
  async function prices({ handle, beatIds, limitKey } = {}) {
    if (!Array.isArray(beatIds) || beatIds.length < 1 || beatIds.length > BEATS_MAX || !beatIds.every((b) => isText(b))) {
      throw inputInvalid('BEAT_IDS', { max: BEATS_MAX });
    }
    take('offer', limitKey);
    const profile = await publicSeller(handle);
    return sellerRead(profile.ownerId, async (client, uid, gen) => {
      const { beats } = await saleFacts(client, uid, gen, [...new Set(beatIds)]);
      const out = {};
      for (const [beatId, f] of beats) {
        if (!f.isPublic) continue;
        const open = f.tiers.filter((t) => t.available);
        if (open.length) out[beatId] = { fromMinor: Math.min(...open.map((t) => t.priceMinor)), soldExclusive: false };
        else if (f.sold) out[beatId] = { fromMinor: null, soldExclusive: true };
      }
      return { currency: licenses.CURRENCY, prices: out };
    });
  }
  // Los hechos de la oferta de un beat público. → { profile, seller, f } o 404.
  async function offerFacts(handle, beatId) {
    if (!isText(beatId)) throw inputInvalid('BEAT_ID');
    const profile = await publicSeller(handle);
    const { seller, f } = await sellerRead(profile.ownerId, async (client, uid, gen) => {
      const facts = await saleFacts(client, uid, gen, [beatId]);
      return { seller: facts.seller, f: facts.beats.get(beatId) };
    });
    if (!f || !f.isPublic) throw notFound('beat');
    return { profile, seller, f };
  }
  // El impuesto de un precio en cada país que lo lleva: { DE: 551 }. Falta el país donde esa licencia no se puede vender (PRICE_TOO_LOW).
  const taxesOn = (priceMinor) => Object.fromEntries(tax.taxes.flatMap(({ country }) => {
    try { return [[country, tax.quote(country, priceMinor).taxMinor]]; } catch { return []; }
  }));
  // POST /store/v1/public/offer {handle, beatId} → las licencias que hoy se pueden comprar, con su precio y, si los hay, los impuestos por país.
  async function offer({ handle, beatId, limitKey } = {}) {
    take('offer', limitKey);
    const { profile, seller, f } = await offerFacts(handle, beatId);
    return {
      beatId, name: f.name, seller: { handle: profile.handle, name: seller ? seller.legal_name : null, country: f.country },
      currency: licenses.CURRENCY, soldExclusive: f.sold, samples: f.samples,
      termsVersion: licenses.TERMS_VERSION, buyerCountries: [...tax.open].sort(),
      ...(tax.active && { taxes: tax.taxes }),
      // Licencias anteriores de este beat que siguen vivas: quien compra la exclusiva lo ve antes de pagar.
      priorLicenses: (await pool.query(PRIOR_SQL, [profile.ownerId, beatId, new Date(now())])).rows[0].n,
      licenses: f.tiers.filter((t) => t.available).map((t) => ({
        ...licenses.summaryOf(t.tier, { files: t.files, sellerCountry: f.country, samples: f.samples }), priceMinor: t.priceMinor,
        ...(tax.active && { taxMinor: taxesOn(t.priceMinor) }) })),
    };
  }
  // POST /store/v1/public/terms {handle, beatId, tier} → el contrato de esa licencia tal como quedará, con el nombre del comprador y el
  // número por rellenar.
  async function termsPreview({ handle, beatId, tier, limitKey } = {}) {
    take('offer', limitKey);
    tierOf(tier);
    const { profile, seller, f } = await offerFacts(handle, beatId);
    const t = f.tiers.find((x) => x.tier === tier && x.available);
    if (!t) throw notFound('license');
    const terms = licenses.renderTerms({ tier, files: t.files, sellerName: seller.legal_name, sellerHandle: profile.handle, sellerCountry: seller.country,
      sellerSignedAt: seller.signed_at, buyerName: '[Your legal name]', beatTitle: titleOf(f.name), priceMinor: t.priceMinor,
      date: now(), orderId: '[assigned at checkout]', samples: f.samples,
      priorLicenses: (await pool.query(PRIOR_SQL, [profile.ownerId, beatId, new Date(now())])).rows[0].n });
    return { tier, termsVersion: terms.version, text: terms.text };
  }

  return Object.freeze({ getListing, putListing, myListings, prices, offer, termsPreview, offerFacts });
}

module.exports = { PRIOR_SQL, titleOf, createOffers };
