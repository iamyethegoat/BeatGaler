'use strict';
// Direct B del visitante sin cuenta. Un visitante de un pack o enlace arrienda un bot VISITOR (solo lee los cajones)
// con su clave temporal, igual que un dueño con un bot TRANSPORT: misma reserva, renovación con relevo y vínculo (buildBootstrap de direct.js),
// sin catálogo ni cajones escribibles, y nunca una credencial permanente.
//  - Identidad: el hash del secreto del visitante (visitorHash) es su sesión web y 'vs-' + sus 32 primeros hex, su usuario. No hay tabla.
//  - La puerta y el origen solo cuentan al reservar (topes de drawers.VISITOR_CAPS); el arriendo los conserva en un relevo.
//  - Flood: un informe solo vale con un arriendo vivo y propio y una espera de más de FLOOD_MIN_MS. El bot pasa a flood cuando dos orígenes
//    distintos lo informan en FLOOD_QUORUM_MS (un visitante solo no puede sacar un bot del reparto); sus arriendos reciben relevo al renovar.
//    El quórum vive en memoria: un solo proceso Cloud (ADR-0004).
const { tempAuthExpiresAt, buildBootstrap, prewarmBots } = require('./direct-session');
const { inputInvalid } = require('./cursor');

const HASH_RE = /^[0-9a-f]{64}$/;
const FLOOD_MIN_MS = 5000;
const FLOOD_QUORUM_MS = 60_000;
const VISITOR_PREWARM_BOTS = 4;

const visitorOwner = (visitorHash) => {
  if (typeof visitorHash !== 'string' || !HASH_RE.test(visitorHash)) throw inputInvalid('VISITOR');
  return { userId: `vs-${visitorHash.slice(0, 32)}`, webSessionHash: visitorHash };
};

// drawers: createDrawers({ principal: 'VISITOR' }). Con otro papel daría bots TRANSPORT a un anónimo: el constructor lo rechaza.
function createVisitorDirect({
  drawers = null,
  sessionSource = null,
  bindBuilder = null,
  sessionTtlCapS = 900,
  now = () => new Date(),
  log = () => {},
} = {}) {
  if (!drawers || drawers.principal !== 'VISITOR') throw new Error('createVisitorDirect requires VISITOR drawers');
  if (typeof sessionSource !== 'function' || typeof bindBuilder !== 'function')
    throw new Error('createVisitorDirect requires sessionSource and bindBuilder');
  const warm = new Set();
  // botId → { originHash, at } del último informe de flood sin quórum.
  const floodReports = new Map();

  // Sin sessionId reserva (puerta y origen); con sessionId renueva o releva; con tempAuthMetadata vincula la clave temporal.
  async function session({
    visitorHash,
    sessionId = null,
    tempAuthMetadata = null,
    rebind = false,
    doorId = null,
    originHash = null,
  } = {}) {
    const owner = visitorOwner(visitorHash);
    if (sessionId === null && tempAuthMetadata !== null) throw inputInvalid('SESSION_ID');
    const expiresAt = tempAuthExpiresAt(tempAuthMetadata, now(), sessionTtlCapS);
    const reserve = () => drawers.reserveLease({ ...owner, warmBotIds: [...warm], doorId, originHash });
    const r = await buildBootstrap({
      drawers,
      owner,
      sessionId,
      expiresAt,
      tempAuthMetadata,
      rebind,
      reserve,
      sessionSource,
      bindBuilder,
      requireWritable: false,
    });
    warm.add(r.lease.botId);
    if (r.ms >= 2000) log(`[visitor-direct] slow session authorization ms=${r.ms} bind=${tempAuthMetadata !== null}`);
    return r.body;
  }

  const reserve = ({ visitorHash, doorId, originHash } = {}) => session({ visitorHash, doorId, originHash });

  async function stop({ visitorHash, sessionId } = {}) {
    const r = await drawers.releaseLease({ ...visitorOwner(visitorHash), sessionId });
    return { released: r.released };
  }

  async function reportFlood({ visitorHash, sessionId, retryAfterMs, originHash } = {}) {
    const owner = visitorOwner(visitorHash);
    if (typeof originHash !== 'string' || !HASH_RE.test(originHash)) throw inputInvalid('ORIGIN');
    if (!Number.isFinite(retryAfterMs)) throw inputInvalid('RETRY_AFTER');
    if (retryAfterMs <= FLOOD_MIN_MS) return { accepted: false };
    let lease;
    try {
      lease = await drawers.liveLease({ ...owner, sessionId });
    } catch (error) {
      if (error && error.code === 'SESSION_LEASE_INVALID') return { accepted: false };
      throw error;
    }
    const at = now().getTime();
    const last = floodReports.get(lease.botId);
    if (!last || last.originHash === originHash || at - last.at > FLOOD_QUORUM_MS) {
      floodReports.set(lease.botId, { originHash, at });
      return { accepted: true };
    }
    floodReports.delete(lease.botId);
    await drawers.markFlood({ botId: lease.botId, retryAfterMs });
    return { accepted: true };
  }

  // Al arrancar: la autorización permanente de los bots VISITOR, para que ninguna petición de visitante pague el login del bot.
  const prewarm = ({ maxBots = VISITOR_PREWARM_BOTS, gapMs = 1500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) =>
    prewarmBots({ drawers, sessionSource, bindBuilder, warm, maxBots, gapMs, sleep, log, tag: 'visitor-direct' });

  return Object.freeze({ reserve, session, stop, reportFlood, prewarm });
}

module.exports = { FLOOD_MIN_MS, FLOOD_QUORUM_MS, createVisitorDirect };
