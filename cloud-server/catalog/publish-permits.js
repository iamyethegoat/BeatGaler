'use strict';
// P-6/P-7 — Permisos de publicación del Publisher (catalog_publish_permits): el servidor apunta qué beat se manda a publicar y cuándo.
//  - Límites del plan: vídeos en las últimas 24 horas y en los últimos 30 días. Un lote se concede entero o no se concede.
//  - Duplicados: `status` dice qué beats ya se publicaron y cuándo, igual en todos los dispositivos de la cuenta.
// No guarda ningún dato de Google. El usuario es el de la sesión. Un cliente manipulado puede subir sin pedir permiso: riesgo aceptado.
const { CatalogQueryError } = require('./cursor');
const { createLibraryTx } = require('./library-tx');

const BATCH_MAX = 100;
const WINDOWS = Object.freeze({ day: '24 hours', month: '30 days' });
const invalid = (reason) => new CatalogQueryError('INPUT_INVALID', 400, 'invalid publish permits request', { reason });

function createPublishPermits({ pool = null, authority = null, resolveAccess = null } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createPublishPermits requires a pool');
  if (!authority || typeof authority.requireLibraryForMutation !== 'function') throw new Error('createPublishPermits requires the catalog authority');
  if (typeof resolveAccess !== 'function') throw new Error('createPublishPermits requires resolveAccess');
  const libraryTx = createLibraryTx({ pool, authority, variant: 'publisherPresets' });

  async function limitsOf(userId) {
    const access = await resolveAccess(userId);
    return { day: access.youtubePerDay, month: access.youtubePerMonth };
  }
  async function read(client, uid, limits) {
    const used = (await client.query(`SELECT count(*) FILTER (WHERE granted_at > now() - interval '${WINDOWS.day}')::int AS day, count(*)::int AS month
      FROM catalog_publish_permits WHERE user_id = $1 AND granted_at > now() - interval '${WINDOWS.month}'`, [uid])).rows[0];
    const rows = (await client.query('SELECT beat_id, max(granted_at) AS at FROM catalog_publish_permits WHERE user_id = $1 GROUP BY beat_id', [uid])).rows;
    return { published: Object.fromEntries(rows.map((row) => [row.beat_id, row.at.toISOString()])), used: { day: used.day, month: used.month }, limits };
  }

  // ---------- GET /catalog/v1/publisher/permits ----------
  async function status({ userId } = {}) {
    const limits = await limitsOf(userId);
    return libraryTx.read(userId, ({ client, uid }) => read(client, uid, limits));
  }

  // ---------- POST /catalog/v1/publisher/permits ---------- (la biblioteca queda bloqueada: dos lotes a la vez no se cuelan por el límite)
  async function grant({ userId, era, epoch, beatIds } = {}) {
    if (!Array.isArray(beatIds) || !beatIds.length || beatIds.length > BATCH_MAX) throw invalid('BEAT_IDS');
    if (beatIds.some((id) => typeof id !== 'string' || !id || Buffer.byteLength(id) > 200) || new Set(beatIds).size !== beatIds.length) throw invalid('BEAT_ID');
    const limits = await limitsOf(userId);
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid }) => {
      const before = await read(client, uid, limits);
      for (const window of ['day', 'month']) {
        const over = before.used[window] + beatIds.length - limits[window];
        if (over <= 0) continue;
        // Vuelve a haber sitio para el lote cuando salen de la ventana los `over` permisos más antiguos (si el lote cabe en el límite).
        const freed = (await client.query(`SELECT granted_at + interval '${WINDOWS[window]}' AS at FROM catalog_publish_permits
          WHERE user_id = $1 AND granted_at > now() - interval '${WINDOWS[window]}' ORDER BY granted_at OFFSET $2 LIMIT 1`, [uid, over - 1])).rows[0];
        throw new CatalogQueryError('PUBLISH_LIMIT', 409, 'the plan does not allow more videos now', {
          window, limit: limits[window], used: before.used[window], requested: beatIds.length, retry_at: freed ? freed.at.toISOString() : null,
        });
      }
      await client.query('INSERT INTO catalog_publish_permits(user_id, beat_id) SELECT $1, unnest($2::text[])', [uid, beatIds]);
      return read(client, uid, limits);
    });
  }

  return Object.freeze({ status, grant });
}

function buildPublishPermits(options = null) { return options && options.pool && options.authority ? createPublishPermits(options) : null; }

module.exports = { buildPublishPermits };
