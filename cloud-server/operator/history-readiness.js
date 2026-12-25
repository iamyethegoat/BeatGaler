'use strict';
// ¿Se pueden encender el historial y Cowork en esta base? Solo lectura. Lista las puertas COWORK sin permiso, los archivos vigentes que
// fallarían la comprobación de historial (BGN04 al editar) y las operaciones delegadas en vuelo.
// catalog_history_intact (0090) bloquea filas y no puede correr en READ ONLY: aquí se repite su condición sin bloqueos.
// Cada lista se corta en LIST_LIMIT filas; `total` cuenta todas.
const LIST_LIMIT = 100;
const MIGRATED_SQL = "SELECT to_regclass('public.catalog_cowork_operations') IS NOT NULL AS ready";
// (a) Puertas COWORK sin permiso de Cowork que las respalde (anteriores a 0091 o creadas fuera de catalog/cowork.js).
const DOORS_WITHOUT_GRANT_SQL = `SELECT d.owner_user_id AS user_id, d.door_id, d.state, d.created_at, count(*) OVER()::int AS total
  FROM access_doors d
  WHERE d.kind = 'COWORK' AND ($1::text IS NULL OR d.owner_user_id = $1)
    AND NOT EXISTS (SELECT FROM catalog_cowork c WHERE c.user_id = d.owner_user_id AND c.door_id = d.door_id)
  ORDER BY d.owner_user_id, d.door_id LIMIT ${LIST_LIMIT}`;
// (b) Archivos vigentes que no pasarían catalog_history_intact: con historial encendido, editar su beat fallaría con BGN04.
const NOT_INTACT_SQL = `WITH current AS (
    SELECT f.user_id, f.generation_id, f.beat_id, b.state AS beat_state, f.slot_key, f.file_id
    FROM catalog_current_files f
    JOIN catalog_libraries lib ON lib.user_id = f.user_id AND lib.active_generation_id = f.generation_id
    JOIN catalog_beats b ON b.user_id = f.user_id AND b.generation_id = f.generation_id AND b.beat_id = f.beat_id
    WHERE b.state IN ('ACTIVE', 'TRASH') AND ($1::text IS NULL OR f.user_id = $1)
      AND NOT EXISTS (SELECT FROM catalog_beat_copies k WHERE k.user_id = f.user_id AND k.generation_id = f.generation_id
        AND k.beat_id = f.beat_id AND k.state = 'ACTIVE')
  ), checked AS (
    SELECT c.*, coalesce((
      SELECT v.size_bytes IS NOT NULL
        AND EXISTS (SELECT FROM catalog_file_keys k WHERE k.user_id = c.user_id AND k.generation_id = c.generation_id AND k.beat_id = c.beat_id
          AND k.file_id = c.file_id AND k.state = 'ACTIVE')
        AND (SELECT count(*) > 0 AND count(*) = max(p.part_index) + 1 AND sum(p.size_bytes) = v.size_bytes
            AND bool_and(p.plain_size IS NOT NULL AND p.size_bytes IS NOT NULL AND o.document_id IS NOT NULL AND o.status = 'PRESENT')
          FROM catalog_file_parts p JOIN catalog_part_locations l USING (user_id, generation_id, file_id, part_index)
          JOIN catalog_media_objects o ON o.user_id = l.user_id AND o.object_id = l.object_id
          WHERE p.user_id = c.user_id AND p.generation_id = c.generation_id AND p.file_id = c.file_id
            AND l.location = 'PRIMARY' AND l.reference_class = 'KNOWN')
      FROM catalog_file_versions v
      WHERE v.user_id = c.user_id AND v.generation_id = c.generation_id AND v.beat_id = c.beat_id AND v.file_id = c.file_id
        AND v.status IN ('VERIFIED', 'RETIRED')
    ), false) AS intact
    FROM current c
  )
  SELECT user_id, beat_id, beat_state, slot_key, file_id, count(*) OVER()::int AS total FROM checked WHERE NOT intact
  ORDER BY user_id, beat_id, slot_key LIMIT ${LIST_LIMIT}`;
// (c) Operaciones delegadas de un colaborador que aún no terminaron.
const DELEGATED_SQL = `SELECT o.user_id, o.operation_id, o.kind, o.status, o.beat_id, c.actor_id, c.grant_id::text AS grant_id,
    o.updated_at, count(*) OVER()::int AS total
  FROM catalog_transfer_operations o JOIN catalog_cowork_operations c USING (user_id, operation_id)
  WHERE o.status NOT IN ('COMMITTED', 'CANCELED', 'FAILED') AND ($1::text IS NULL OR o.user_id = $1)
  ORDER BY o.user_id, o.operation_id LIMIT ${LIST_LIMIT}`;
const iso = (t) => (t instanceof Date ? t.toISOString() : t == null ? null : String(t));
async function historyReadiness(client, { userId = null } = {}) {
  const ready = (await client.query(MIGRATED_SQL)).rows[0];
  if (!ready || ready.ready !== true) return { state: 'NOT_MIGRATED' };
  const list = async (sql, shape) => {
    const rows = (await client.query(sql, [userId])).rows;
    const total = rows.length ? rows[0].total : 0;
    return { total, truncated: total > rows.length, items: rows.map(shape) };
  };
  const legacyCoworkDoors = await list(DOORS_WITHOUT_GRANT_SQL, (r) => ({ user_id: r.user_id, door_id: r.door_id, state: r.state,
    created_at: iso(r.created_at) }));
  const historyNotIntact = await list(NOT_INTACT_SQL, (r) => ({ user_id: r.user_id, beat_id: r.beat_id, beat_state: r.beat_state,
    slot_key: r.slot_key, file_id: r.file_id }));
  const delegatedInFlight = await list(DELEGATED_SQL, (r) => ({ user_id: r.user_id, operation_id: r.operation_id, kind: r.kind, status: r.status,
    beat_id: r.beat_id,
    actor_id: r.actor_id, grant_id: r.grant_id, updated_at: iso(r.updated_at) }));
  const clear = !legacyCoworkDoors.total && !historyNotIntact.total && !delegatedInFlight.total;
  return { state: clear ? 'CLEAR' : 'REVIEW', legacy_cowork_doors: legacyCoworkDoors, history_not_intact: historyNotIntact,
    delegated_in_flight: delegatedInFlight };
}

module.exports = { historyReadiness };
