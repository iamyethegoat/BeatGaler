'use strict';
// Sesión Direct: arrendar un bot, renovar o traspasar el arriendo y vincular la clave temporal del navegador. La comparten el dueño y el
// visitante sin cuenta (visitor-direct.js).

const { stripDirectPublicJson } = require('./authority');
const { requireUserId } = require('./contract');
const { CatalogQueryError, inputInvalid } = require('./cursor');
const { UNBOUND, PART_MAY_HAVE_SENT_SQL } = require('./transfer-rows');

const SESSION_PROTOCOL = 'catalog-v1-direct';
// Remitente de una parte no terminada que pudo llegar al proveedor: el arriendo nuevo prefiere ese bot para no fijarla a otro (C7.8).
const PENDING_SENDER_SQL = `SELECT p.sender_id FROM catalog_operation_parts p
  JOIN catalog_transfer_operations o ON o.user_id = p.user_id AND o.operation_id = p.operation_id
  WHERE p.user_id = $1 AND o.status IN ('PREPARED', 'TRANSFERRING', 'VERIFYING')
    AND p.dispatch_state IN ('PENDING', 'DISPATCHED') AND p.sender_id <> '${UNBOUND}'
    AND ${PART_MAY_HAVE_SENT_SQL}
  ORDER BY p.dispatched_at DESC NULLS LAST LIMIT 1`;

// ---------- sesión compartida con visitor-direct.js ----------

// Caducidad pedida para la clave temporal: misma ventana que el límite legacy (30 s … capS sobre el reloj `at`); null sin metadatos. Fuera
// de ella no se emite ningún bloque de vinculación.
function tempAuthExpiresAt(tempAuthMetadata, at, capS) {
  if (tempAuthMetadata === null) return null;
  const exp = Number(tempAuthMetadata && tempAuthMetadata.expiresAt);
  const t = Math.floor(at.getTime() / 1000);
  if (!Number.isInteger(exp) || exp <= t + 30 || exp > t + capS) throw inputInvalid('TEMP_AUTH_EXPIRY');
  return new Date(exp * 1000);
}

// Bootstrap de una sesión Direct B (dueño o visitante): mueve el arriendo según la petición —sin sessionId lo reserva (`reserve`), con
// sessionId comprueba la renovación (el mismo arriendo o un relevo) y con la caducidad de la clave la vincula— y devuelve el bloque que vincula la
// clave temporal al bot del arriendo con los cajones vivos. Sin chat suelto: stripDirectPublicJson quita cualquier credencial permanente que se
// colara en la salida. → { body, lease, replaced, ms }
async function buildBootstrap({
  drawers,
  owner,
  sessionId = null,
  expiresAt = null,
  tempAuthMetadata = null,
  rebind = false,
  reserve,
  sessionSource,
  bindBuilder,
  requireWritable = true,
  extra = {},
}) {
  let lease;
  let replaced = null;
  if (sessionId === null) lease = await reserve();
  else if (expiresAt === null) {
    const r = await drawers.renewLease({ ...owner, sessionId });
    lease = r.handover || r.lease;
    if (r.handover) replaced = sessionId;
  } else lease = await drawers.bindLease({ ...owner, sessionId, expiresAt, rebind: rebind === true });
  const live = await drawers.liveDrawers();
  if (!(requireWritable ? live.some((d) => d.writable) : live.length))
    throw new CatalogQueryError('DRAWERS_NOT_READY', 503, 'storage drawers are not ready', {
      reason: requireWritable ? 'NO_OPEN_DRAWER' : 'NO_LIVE_DRAWER',
    });
  const t0 = Date.now();
  const out = await bindBuilder(await sessionSource({ botId: lease.botId, sessionId: lease.sessionId }), tempAuthMetadata);
  const ms = Date.now() - t0;
  const { chat_id: _chat, resolver_chat_id: _resolver, ...safe } = out;
  const tempAuth = safe.temp_auth || {};
  const body = stripDirectPublicJson(
    {
      ...safe,
      session_id: lease.sessionId,
      transport_id: String(lease.botId),
      lease_state: lease.status,
      drawers: live,
      ...(replaced
        ? {
            handover: {
              replaces: replaced,
              session_id: lease.sessionId,
              expected_bot_id: tempAuth.expected_bot_id ?? null,
              dc_id: tempAuth.dc_id ?? null,
            },
          }
        : {}),
      protocol: SESSION_PROTOCOL,
      ...extra,
    },
    [],
  );
  return { body, lease, replaced, ms };
}

// E73 (C): precalienta en segundo plano la autorización permanente (handshake MTProto + login del bot) de los próximos bots que tomaría un
// arriendo nuevo de `drawers`. Sin vinculación (metadata null): no emite claves temporales. Secuencial, espaciado y fail-soft: el primer fallo
// (flood, red, credencial) detiene la tanda para no insistir contra Telegram; el arranque y /readyz no dependen de esto. Los bots listos van a
// `warm`.
async function prewarmBots({ drawers, sessionSource, bindBuilder, warm, maxBots, gapMs, sleep, log, tag }) {
  if (typeof sessionSource !== 'function' || typeof bindBuilder !== 'function' || !drawers) return [];
  const n = Math.max(0, Math.min(8, Math.floor(Number(maxBots) || 0)));
  if (!n) return [];
  let bots;
  try {
    bots = await drawers.prewarmCandidates(n);
    if (!(await drawers.liveDrawers()).length) return [];
  } catch (error) {
    log(`[${tag}] prewarm skipped code=${String((error && error.code) || 'ERROR').slice(0, 40)}`);
    return [];
  }
  const out = [];
  for (let i = 0; i < bots.length; i++) {
    if (i) await sleep(gapMs);
    const botId = String(bots[i]);
    const t0 = Date.now();
    try {
      await bindBuilder(await sessionSource({ botId, sessionId: null }), null);
      warm.add(botId);
      out.push({ botId, ok: true, ms: Date.now() - t0 });
    } catch (error) {
      out.push({
        botId,
        ok: false,
        ms: Date.now() - t0,
        code: String((error && (error.code || error.name)) || 'ERROR').slice(0, 60),
        detail: String((error && error.message) || '')
          .replace(/\d{6,12}:[A-Za-z0-9_-]{30,}/g, '<token>')
          .slice(0, 160),
      });
      break;
    }
  }
  log(`[${tag}] prewarm ${JSON.stringify(out)}`);
  return out;
}

function createDirectSessions({
  authority,
  drawers,
  drawer,
  checkSession,
  journal,
  sessionSource,
  bindBuilder,
  sessionTtlCapS,
  now,
  log,
  metrics,
}) {
  // Bots con la autorización permanente ya hecha en este proceso: a igual carga, el arriendo nuevo prefiere uno de ellos (E73).
  const warm = new Set();
  const requireTransport = () => {
    if (typeof sessionSource !== 'function' || typeof bindBuilder !== 'function')
      throw new CatalogQueryError('TRANSFER_UNAVAILABLE', 503, 'direct transport is not configured', { reason: 'NO_DIRECT' });
  };

  // ---------- POST /catalog/v1/direct/session ----------
  // `{}` reserva un arriendo (RESERVED); `{sessionId}` comprueba la renovación (el mismo arriendo, o uno nuevo con `handover`);
  // `{sessionId, tempAuthMetadata}` vincula la clave temporal al bot del arriendo (ACTIVE); el primer vínculo solo vale sobre una reserva
  // (otra pestaña que ya la vinculó → 409 ALREADY_BOUND) y `rebind: true` renueva la clave del arriendo propio. Nunca sale una credencial
  // permanente.
  async function startSession({ userId, webSessionHash, sessionId = null, tempAuthMetadata = null, rebind = false } = {}) {
    requireTransport();
    const uid = requireUserId(userId);
    const sid = checkSession({ webSessionHash, sessionId }, { required: tempAuthMetadata !== null });
    let expiresAt;
    try {
      expiresAt = tempAuthExpiresAt(tempAuthMetadata, now(), sessionTtlCapS);
    } catch (error) {
      metrics.sessionRejected++;
      throw error;
    }
    ['reserveLease', 'renewLease', 'bindLease', 'liveDrawers'].forEach(drawer); // sin cajones: 503 antes de tocar la biblioteca
    const ctx = await authority.resolveContext({ userId: uid }); // 404/409 fail-closed si no hay biblioteca nativa
    if (ctx.migration_state !== 'IDLE')
      throw new CatalogQueryError('LIBRARY_FROZEN', 409, 'library is not accepting transfers', { migration_state: ctx.migration_state });
    const reserve = async () => {
      const pending = (await journal(PENDING_SENDER_SQL, [uid])).rows[0];
      return drawers.reserveLease({
        userId: uid,
        webSessionHash,
        preferBotId: pending ? String(pending.sender_id) : null,
        warmBotIds: [...warm],
      });
    };
    const r = await buildBootstrap({
      drawers,
      owner: { userId: uid, webSessionHash },
      sessionId: sid,
      expiresAt,
      tempAuthMetadata,
      rebind,
      reserve,
      sessionSource,
      bindBuilder,
      extra: { catalog: { authority_era: ctx.authority_era, authority_epoch: ctx.authority_epoch } },
    });
    if (r.replaced) metrics.handovers++;
    warm.add(r.lease.botId);
    metrics.sessions++;
    metrics.lastSessionMs = r.ms;
    // E73: una autorización lenta delata un bot sin precalentar (handshake permanente dentro de la petición del usuario).
    if (r.ms >= 2000) log(`[catalog-direct] slow session authorization ms=${r.ms} bind=${tempAuthMetadata !== null}`);
    return r.body;
  }

  // ---------- POST /catalog/v1/direct/session/stop ----------
  async function stopSession({ userId, webSessionHash, sessionId } = {}) {
    const uid = requireUserId(userId);
    const sid = checkSession({ webSessionHash, sessionId }, { required: true });
    const r = await drawer('releaseLease')({ userId: uid, webSessionHash, sessionId: sid });
    if (r.released) metrics.released++;
    return { released: r.released };
  }

  // E73 (C): precalentamiento de los bots TRANSPORT (prewarmBots).
  async function prewarm({ maxBots = 3, gapMs = 1500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    const out = await prewarmBots({ drawers, sessionSource, bindBuilder, warm, maxBots, gapMs, sleep, log, tag: 'catalog-direct' });
    metrics.prewarmed += out.filter((x) => x.ok).length;
    return out;
  }

  return { startSession, stopSession, prewarm };
}

module.exports = { SESSION_PROTOCOL, tempAuthExpiresAt, buildBootstrap, prewarmBots, createDirectSessions };
