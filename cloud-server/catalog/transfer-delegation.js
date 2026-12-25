'use strict';
// Cowork: los pasos de un colaborador sobre una operación del dueño, y qué pasa con ella cuando pierde el permiso.

const { ID_RE, requireUserId, partJobId } = require('./contract');
const { inputInvalid, notFound } = require('./cursor');
const { ownerOf, requirePlan, requireCoworkEditInTx } = require('./cowork-access');
const { OP_SQL, sentParts } = require('./transfer-rows');

function createTransferDelegation({ pool, catalogConfig, cowork, coworkOn, resolveAccess, libraryTx }) {
  const { translateError: sqlError } = libraryTx;

  // ---------- Cowork (Ola 6 · S8): un colaborador reemplaza archivos de un beat ajeno ----------
  // La operación, sus archivos, sus claves y su almacenamiento son del dueño; el colaborador solo es el actor. Cada paso vuelve a comprobar
  // su permiso (S6) bajo el lock de la biblioteca del dueño. El trigger de 0091 rechaza cualquier avance de una operación delegada que no
  // venga de aquí (colaborador autorizado) o del worker con lease (verificación y reconciliación internas).
  const allowDelegated = (client, operationId) => client.query("SELECT set_config('beatgaler.cowork_operation', $1, true)", [operationId]);

  // Todo paso del colaborador sobre su operación: actor, permiso y versión del permiso son los persistidos al crearla. `before(ownerId)` corre
  // fuera de la transacción (límites externos). Un permiso retirado o cambiado cierra la operación; `apply` recibe la operación bloqueada.
  async function asCollaborator({ userId, grantId, operationId, era, epoch } = {}, apply, before = null) {
    if (typeof operationId !== 'string' || !ID_RE.test(operationId)) throw inputInvalid('OPERATION_ID');
    const actorId = requireUserId(userId);
    const owner = await ownerOf(pool, catalogConfig, actorId, grantId, 'received');
    let bound;
    try {
      bound = (
        await pool.query(
          `SELECT beat_id, grant_version::text AS grant_version FROM catalog_cowork_operations
            WHERE user_id = $1 AND operation_id = $2 AND actor_id = $3 AND grant_id = $4`,
          [owner, operationId, actorId, grantId],
        )
      ).rows[0];
    } catch (error) {
      throw sqlError(error);
    }
    if (!bound) throw notFound('operation');
    const plan = await requirePlan(resolveAccess, owner);
    if (before) await before(owner);
    return libraryTx.mutate(owner, { era, epoch }, async (tx) => {
      const { client, uid } = tx;
      try {
        await requireCoworkEditInTx(tx, { ...cowork, plan, actorId, grantId, grantVersion: bound.grant_version, beatId: bound.beat_id });
      } catch (error) {
        if (!['NOT_FOUND', 'VERSION_CONFLICT'].includes(error?.code)) throw error;
        await closeDelegated(tx, operationId);
        throw Object.assign(error, { commit: true });
      }
      const operation = (await client.query(`${OP_SQL} FOR UPDATE OF o`, [uid, operationId])).rows[0];
      if (!operation) throw notFound('operation');
      await allowDelegated(client, operationId);
      return apply({ ...tx, actorId, operation });
    });
  }

  // Sin permiso la operación no se publicará nunca (FAILED). Lo que pudo llegar al proveedor queda para la reconciliación interna, que lo
  // registra sin instalarlo (C7.8: ni reenvío ni pérdida de la identidad de envío); las partes con recibo ya tienen su verificación en cola.
  async function closeDelegated({ client, uid, enqueue }, operationId) {
    await allowDelegated(client, operationId);
    const closed = await client.query(
      `UPDATE catalog_transfer_operations
        SET status = 'FAILED', completed_at = now(), last_error = 'COWORK_CLOSED'
        WHERE user_id = $1 AND operation_id = $2 AND status NOT IN ('COMMITTED', 'CANCELED', 'FAILED') RETURNING operation_id`,
      [uid, operationId],
    );
    if (!closed.rows.length) return;
    for (const p of await sentParts(client, uid, operationId)) {
      if (p.dispatch_state === 'DISPATCHED')
        await enqueue({
          jobId: partJobId('reconcile', operationId, p.part_key),
          kind: 'TRANSFER_RECONCILE',
          operationId,
          payload: { partKey: p.part_key },
        });
    }
  }
  // Una llamada sin colaborador (dueño o worker) sobre una operación delegada: con Cowork encendido no existe (404); apagado nadie podrá
  // instalarla, así que se cierra como un permiso retirado (FAILED, COWORK_CLOSED). → { status: el estado en que queda, changed }.
  const FINAL = Object.freeze(['COMMITTED', 'CANCELED', 'FAILED']);
  async function closeStranded(tx, o) {
    if (coworkOn) throw notFound('operation');
    if (FINAL.includes(o.status)) return { status: o.status, changed: false };
    await closeDelegated(tx, o.operation_id);
    return { status: 'FAILED', changed: true };
  }
  // El dueño no avanza la operación de un colaborador; el worker (con lease) solo verifica y reconcilia lo ya enviado.
  async function allowWorker(client, o, lease) {
    if (!o.delegated) return;
    if (!lease) throw notFound('operation');
    await allowDelegated(client, o.operation_id);
  }

  return { asCollaborator, closeStranded, allowWorker };
}

module.exports = { createTransferDelegation };
