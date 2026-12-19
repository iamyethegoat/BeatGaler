'use strict';
// Ola 6 · lecturas del colaborador: los beats de un permiso Cowork activo, leídos en la instantánea del dueño con el mismo alcance que
// autoriza sus ediciones (cowork-access.scopeSql). Dan lo que el colaborador necesita para editar: la versión del beat (ETag fuerte "N",
// la que piden If-Match del PATCH y del REPLACE), la versión del permiso, la era y la época de la biblioteca del dueño y las posiciones
// actuales (para pedir acceso por /shared/...?grantId). Cualquier negativa es el mismo 404: permiso ajeno, cerrado o pendiente, beat
// fuera del alcance, biblioteca o plan del dueño no disponibles. Nunca la puntuación del dueño ni campos internos del documento: la
// puntuación que lleva cada beat (myRating) es la personal del colaborador (0094).

const { CatalogAuthorityError } = require('./authority');
const { inputInvalid, notFound } = require('./cursor');
const { COWORK, HISTORY_PAGE } = require('./history-contract');
const { enabled, ownerOf, scopeSql } = require('./cowork-access');
const { listSharedFolders } = require('./cowork-gallery');
const { myRatingSql } = require('./cowork-ratings');

const docKey = (field) => (field === 'crop' ? 'image_crop' : field);
const metadataOf = (legacyJson) => {
  const doc = JSON.parse(legacyJson);
  return Object.fromEntries(COWORK.editable.filter((f) => Object.hasOwn(doc, docKey(f))).map((f) => [f, doc[docKey(f)]]));
};
const SLOTS_SQL = `(SELECT coalesce(json_agg(json_build_object('slotKey', cf.slot_key, 'role', v.role, 'filename', v.filename) ORDER BY cf.slot_key), '[]'::json)
    FROM catalog_current_files cf JOIN catalog_file_versions v
      ON v.user_id = cf.user_id AND v.generation_id = cf.generation_id AND v.beat_id = cf.beat_id AND v.file_id = cf.file_id
    WHERE cf.user_id = b.user_id AND cf.generation_id = b.generation_id AND cf.beat_id = b.beat_id) AS slots`;
const BEAT_SQL = `SELECT b.beat_id, b.version::text AS version, b.legacy_json, ${myRatingSql('$2')} AS my_rating, ${SLOTS_SQL} ${scopeSql}`;
const GRANT_SQL = `SELECT c.version::text AS version FROM catalog_cowork c
  WHERE c.user_id = $1 AND c.guest_id = $2 AND c.grant_id = $3 AND c.state = 'ACTIVE' AND c.generation_id = $4`;
// myRating: MI puntuación personal del beat (0094; 0 sin estrellas), la que muestran las estrellas de mi Edit. Nunca la del dueño.
const beatDto = (r) => ({ beatId: r.beat_id, version: r.version, etag: `"${r.version}"`, metadata: metadataOf(r.legacy_json), myRating: Number(r.my_rating), slots: r.slots });

function createCoworkReads({ pool, libraryTx, catalogConfig, resolveAccess, cursorSigner }) {
  if (!enabled(catalogConfig)) return null;

  // La lectura del dueño: el actor sale de la sesión; el dueño, del permiso recibido. Lo que diga la biblioteca del dueño (sin
  // aprovisionar, a reiniciar, en cuarentena) o su plan tampoco se distingue de «no existe».
  async function asGuest({ userId, grantId }, fn) {
    const owner = await ownerOf(pool, catalogConfig, userId, grantId, 'received');
    if (!await resolveAccess(owner)) throw notFound('cowork');
    try {
      return await libraryTx.read(owner, async ({ client, uid, ctx }) => {
        const grant = (await client.query(GRANT_SQL, [uid, userId, grantId, ctx.active_generation_id])).rows[0];
        if (!grant) throw notFound('cowork');
        const head = { grantId, grantVersion: grant.version, ownerId: uid, era: ctx.authority_era, epoch: ctx.authority_epoch };
        return fn(client, [uid, userId, grantId], head);
      });
    } catch (error) {
      if (error instanceof CatalogAuthorityError && (error.status === 404 || error.status === 409)) throw notFound('cowork');
      throw error;
    }
  }

  // GET /cowork/:grantId/beats → { grantId, grantVersion, ownerId, era, epoch, items: Beat[], next }. Orden estable por beatId.
  async function listBeats({ userId, grantId, limit = HISTORY_PAGE.default, cursor = null } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE.max) throw inputInvalid('LIMIT');
    if (cursor !== null && typeof cursor !== 'string') throw inputInvalid('CURSOR');
    return asGuest({ userId, grantId }, async (client, ids, head) => {
      const scope = JSON.stringify(['cowork-beats', ...ids, head.era, head.epoch]);
      const after = cursor === null ? null : cursorSigner.verify(cursor).payload;
      if (after && after.scope !== scope) throw inputInvalid('CURSOR_SCOPE');
      const { rows } = await client.query(`${BEAT_SQL} AND ($4::text IS NULL OR b.beat_id COLLATE "C" > $4::text)
        ORDER BY b.beat_id COLLATE "C" LIMIT $5`, [...ids, after?.beatId ?? null, limit + 1]);
      const items = rows.slice(0, limit).map(beatDto);
      return { ...head, items, next: rows.length > limit ? cursorSigner.sign({ scope, beatId: items.at(-1).beatId }) : null };
    });
  }

  // GET /cowork/:grantId/beats/:beatId → { grantId, grantVersion, ownerId, era, epoch, beat: Beat }.
  async function getBeat({ userId, grantId, beatId } = {}) {
    if (typeof beatId !== 'string' || !beatId || beatId.length > 1024) throw inputInvalid('BEAT_ID');
    return asGuest({ userId, grantId }, async (client, ids, head) => {
      const row = (await client.query(`${BEAT_SQL} AND b.beat_id = $4`, [...ids, beatId])).rows[0];
      if (!row) throw notFound('cowork');
      return { ...head, beat: beatDto(row) };
    });
  }

  // GET /cowork/folders → { items: [{ grantId, grantVersion, ownerId, era, epoch, folderId, name, beatCount, covers[], owner }] }: las
  // carpetas compartidas conmigo, para dibujarlas junto a las mías (cowork-gallery.listSharedFolders). Sus beats se listan en la galería
  // (GET /beats?shared=only&grant=<grantId>) y se leen por su permiso como cualquier otro compartido.
  const listFolders = ({ userId } = {}) => listSharedFolders(pool, userId, resolveAccess);

  return Object.freeze({ listBeats, getBeat, listFolders });
}

module.exports = { createCoworkReads };
