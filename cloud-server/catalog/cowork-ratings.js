'use strict';
// Ola 6 · estrellas personales (0094; decisión del propietario, 19-dic-2026): cada persona puntúa un beat para sí misma y solo ella ve su
// puntuación. Aquí, la de un colaborador sobre un beat que un amigo le comparte por un permiso Cowork ACTIVE.
//  - PATCH /cowork/:grantId/beats/:beatId/rating {rating}: valor absoluto (0 quita las estrellas), así que repetirla da lo mismo
//    (idempotente sin clave). El actor sale de la sesión; el dueño, del permiso. Cualquier negativa es el mismo 404 (permiso ajeno, cerrado
//    o pendiente, beat fuera del alcance, biblioteca o plan del dueño no disponibles).
//  - Nunca toca catalog_beats: ni la puntuación del dueño, ni la versión del beat, ni el historial, ni la auditoría, ni la revisión de una
//    biblioteca. El dueño nunca la lee; otro colaborador tampoco (la clave lleva a la persona).
//  - Una transacción breve en la biblioteca del dueño (deriveWrite: cuarentena y contexto sin su cerrojo). La fila del permiso se toma
//    FOR SHARE antes de escribir: su cierre (que borra las estrellas de esa persona, 0094) y esta escritura no se cruzan.

const { CatalogAuthorityError } = require('./authority');
const { inputInvalid, notFound } = require('./cursor');
const { enabled, ownerOf, scopeSql } = require('./cowork-access');

const GRANT_SQL = `SELECT 1 FROM catalog_cowork WHERE grant_id = $1 AND user_id = $2 AND guest_id = $3 AND state = 'ACTIVE' AND generation_id = $4 FOR SHARE`;
const IN_SCOPE_SQL = `SELECT b.generation_id ${scopeSql} AND b.beat_id = $4`;
const UPSERT_SQL = `INSERT INTO catalog_personal_ratings(viewer_id, owner_id, generation_id, beat_id, grant_id, rating) VALUES ($1, $2, $3, $4, $5, $6)
  ON CONFLICT (viewer_id, owner_id, generation_id, beat_id) DO UPDATE SET rating = EXCLUDED.rating, grant_id = EXCLUDED.grant_id, updated_at = now()
  WHERE (catalog_personal_ratings.rating, catalog_personal_ratings.grant_id) IS DISTINCT FROM (EXCLUDED.rating, EXCLUDED.grant_id)`;
const CLEAR_SQL = 'DELETE FROM catalog_personal_ratings WHERE viewer_id = $1 AND owner_id = $2 AND generation_id = $3 AND beat_id = $4';

// La puntuación de quien mira, para un beat compartido (alias b, la fila del dueño). `viewer` es la expresión SQL de quien mira.
const myRatingSql = (viewer) => `coalesce((SELECT pr.rating FROM catalog_personal_ratings pr WHERE pr.viewer_id = ${viewer}
  AND pr.owner_id = b.user_id AND pr.generation_id = b.generation_id AND pr.beat_id = b.beat_id), 0)::smallint`;

function createCoworkRatings({ pool, libraryTx, catalogConfig, resolveAccess }) {
  if (!enabled(catalogConfig)) return null;

  // → { beatId, ownerId, rating }
  async function rateBeat({ userId, grantId, beatId, rating, ...extra } = {}) {
    if (Object.keys(extra).length) throw inputInvalid('COWORK_RATING');
    if (typeof beatId !== 'string' || !beatId || beatId.length > 1024) throw inputInvalid('BEAT_ID');
    if (!Number.isInteger(rating) || rating < 0 || rating > 255) throw inputInvalid('RATING');
    const owner = await ownerOf(pool, catalogConfig, userId, grantId, 'received');
    if (!await resolveAccess(owner)) throw notFound('cowork');
    try {
      return await libraryTx.deriveWrite(owner, async ({ client, uid, ctx }) => {
        if (!(await client.query(GRANT_SQL, [grantId, uid, userId, ctx.active_generation_id])).rowCount) throw notFound('cowork');
        const row = (await client.query(IN_SCOPE_SQL, [uid, userId, grantId, beatId])).rows[0];
        if (!row) throw notFound('cowork');
        const key = [userId, uid, row.generation_id, beatId];
        if (rating === 0) await client.query(CLEAR_SQL, key);
        else await client.query(UPSERT_SQL, [...key, grantId, rating]);
        return { beatId, ownerId: uid, rating };
      });
    } catch (error) {
      if (error instanceof CatalogAuthorityError && (error.status === 404 || error.status === 409)) throw notFound('cowork');
      throw error;
    }
  }
  return Object.freeze({ rateBeat });
}

module.exports = { createCoworkRatings, myRatingSql };
