'use strict';
// Autoridad nativa PostgreSQL.
//  - resolveContext(): SOLO lectura (transacción READ ONLY). Nunca crea una biblioteca por inferencia.
//  - provisionLibrary(): POST idempotente por user_id, una transacción corta, sin red, lock del vault (FOR UPDATE) y
//    predicado nativo íntegro en SQL. Si no se cumple: ROLLBACK, 409 LIBRARY_RESET_REQUIRED y 0 escrituras.
//  - Faltan activación o PG: 503 CATALOG_UNAVAILABLE. Un error SQL nunca implica catálogo vacío.
//  - La biblioteca nace sin chat. Sus archivos van a los cajones compartidos; nada aquí lee ni
//    escribe catalog_library_chats ni vaults.telegram_chat_id.
// No importa INDEX ni consulta Telegram. No contiene ninguna ruta de borrado de cuenta.

const crypto = require('crypto');
const { requireUserId } = require('./contract');

// El alta de una biblioteca. No registra chat.
const PROVISION_LIBRARY_SQL = Object.freeze({
  insertLibrary: `INSERT INTO catalog_libraries(user_id, vault_id, authority, migration_state, authority_epoch, revision, active_generation_id,
    active_count, trash_count, purging_count, pending_count, cleanup_enabled, restore_hold)
    VALUES ($1, $2, 'POSTGRES', 'IDLE', 1, 1, $3, 0, 0, 0, 0, false, true) RETURNING authority_era`,
  insertGeneration: `INSERT INTO catalog_generations(user_id, generation_id, snapshot_id, status, source_hash, raw_index, raw_index_sha256, descriptor_json, validated_at, origin)
    VALUES ($1, $2, $3, 'ACTIVE', $4, NULL, NULL, $5, now(), 'NATIVE')`,
  revokeCapabilities: `UPDATE direct_capabilities SET status = 'REVOKED', revoked_at = now(), revoke_reason = 'CATALOG_NATIVE' WHERE user_id = $1 AND status IN ('ACTIVE', 'AUTHORIZED')`,
  finishBootstrap: 'UPDATE vaults SET index_bootstrap_pending = false, updated_at = now() WHERE id = $1 AND user_id = $2',
});

const INDEX_OPERATION_TYPES = Object.freeze(['get_index', 'replace_index', 'delete_messages']);
// Ningún cliente nativo recibe credenciales de Telegram.
const DIRECT_CREDENTIAL_KEYS = Object.freeze(['bot_token', 'telegram_api_id', 'telegram_api_hash', 'api_id', 'api_hash']);
const PERMANENT_CREDENTIAL = /^(?:bot_token|(?:telegram_)?api_hash|(?:perm|permanent)_auth_key)$/i;
const SQLSTATE = Object.freeze({
  LEGACY_WRITE_FORBIDDEN: 'BGL01', CASCADE_FORBIDDEN: 'BGC02', VAULT_REBIND_FORBIDDEN: 'BGR03', NATIVE_RULE: 'BGN04', AUTHORITY_FORBIDDEN: 'BGA05',
});

class CatalogAuthorityError extends Error {
  constructor(code, status, message, detail = {}) {
    super(`${code}: ${message}`);
    this.name = 'CatalogAuthorityError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}
// La biblioteca de otro no se puede leer (sin aprovisionar, a reiniciar, en cuarentena): para quien viene de fuera no se distingue de «no existe».
const ownerUnavailable = (error) => error instanceof CatalogAuthorityError && (error.status === 404 || error.status === 409);
const unavailable = (reason, extra = {}) => new CatalogAuthorityError('CATALOG_UNAVAILABLE', 503, `catalog is unavailable (${reason})`, { reason, ...extra });
// El fallo de la base va como causa: el registro de errores la escribe; la respuesta solo lleva su código.
const sqlFailure = (error) => Object.defineProperty(unavailable('SQL_ERROR', { sqlstate: error?.code || null }), 'cause', { value: error });
const resetRequired = (reasons) => new CatalogAuthorityError('LIBRARY_RESET_REQUIRED', 409, 'vault is not eligible for a native library', { reasons });

function sha256Hex(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
// Descriptor canónico de una generación nativa vacía: su SHA-256 es el source_hash. Sin chat (chat_id null).
function nativeGenerationDescriptor({ era, vaultId }) {
  return { schema: 'beatgaler.catalog.generation', version: 1, origin: 'NATIVE', authority_era: String(era), vault_id: String(vaultId), chat_id: null, beats: 0 };
}

function parseTransportBotIds(text) {
  let parsed;
  try { parsed = JSON.parse(String(text)); } catch { throw unavailable('ACTIVATION_INVALID', { field: 'transport_bot_ids' }); }
  if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== 'string' || !id.trim())) throw unavailable('ACTIVATION_INVALID', { field: 'transport_bot_ids' });
  return parsed.map((id) => id.trim());
}

function stripDirectPublicJson(body, rootOnlyKeys) {
  // El replacer también ve los campos que aportan los métodos toJSON anidados.
  let root;
  let first = true;
  const json = JSON.stringify(body, function (key, value) {
    if (first) {
      first = false;
      root = value;
      return value;
    }
    if (PERMANENT_CREDENTIAL.test(key) || (this === root && rootOnlyKeys.includes(key))) return undefined;
    return value;
  });
  return json === undefined ? undefined : JSON.parse(json);
}

// Devuelve una copia sin credenciales de Telegram (probado sobre el JSON serializado).
function stripDirectCredentials(session) {
  if (!session || typeof session !== 'object') return session;
  return stripDirectPublicJson(session, ['telegram_api_id', 'api_id']);
}
function containsDirectCredentials(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return DIRECT_CREDENTIAL_KEYS.some((key) => new RegExp(`"${key}"\\s*:`).test(text));
}

// Lista exacta de rastros legacy del predicado nativo. Los crean estas migraciones:
//  vault_index_pointers (0014:7), library_quota_state (0015:5), library_beat_reservations (0015:11), library_beats (0015:27),
//  library_project_uploads (0017:5), library_legacy_project_copies (0017:17), library_trash_purges (0018:5),
//  pin authority: vaults.index_pin_restricted_bot_id/index_pin_restricted_at (0016:6-7) y project_media_restricted_bot_id (0017:3),
//  garbage_journal (0001:163), index_observations (0001:155), direct_operations no terminales (0001:139) y
//  direct_capabilities de tipo INDEX (0005:3; conjunto INDEX_OPERATION_TYPES).
const VAULT_PREDICATE_SQL = (forUpdate) => `
  SELECT v.id, v.user_id, v.catalog_native_eligible, v.index_bootstrap_pending, v.transport_bot_id,
    EXISTS (SELECT 1 FROM vault_index_pointers p WHERE p.vault_id = v.id) AS t_vault_index_pointers,
    EXISTS (SELECT 1 FROM library_quota_state q WHERE q.user_id = v.user_id) AS t_library_quota_state,
    EXISTS (SELECT 1 FROM library_beats b WHERE b.user_id = v.user_id) AS t_library_beats,
    EXISTS (SELECT 1 FROM library_trash_purges t WHERE t.user_id = v.user_id) AS t_library_trash_purges,
    EXISTS (SELECT 1 FROM library_beat_reservations r WHERE r.user_id = v.user_id) AS t_library_beat_reservations,
    EXISTS (SELECT 1 FROM library_project_uploads u WHERE u.user_id = v.user_id) AS t_library_project_uploads,
    EXISTS (SELECT 1 FROM library_legacy_project_copies lc WHERE lc.user_id = v.user_id) AS t_library_legacy_project_copies,
    (v.index_pin_restricted_bot_id IS NOT NULL OR v.index_pin_restricted_at IS NOT NULL OR v.project_media_restricted_bot_id IS NOT NULL) AS t_pin_authority,
    EXISTS (SELECT 1 FROM garbage_journal g WHERE g.vault_id = v.id) AS t_garbage_journal,
    EXISTS (SELECT 1 FROM index_observations o WHERE o.vault_id = v.id) AS t_index_observations,
    EXISTS (SELECT 1 FROM direct_operations d WHERE d.vault_id = v.id AND d.state NOT IN ('COMMITTED', 'FAILED')) AS t_direct_operations_live,
    EXISTS (SELECT 1 FROM direct_capabilities dc WHERE dc.user_id = v.user_id AND dc.operation_type = ANY($2::text[])) AS t_direct_capabilities_index
  FROM vaults v WHERE v.user_id = $1${forUpdate ? ' FOR UPDATE OF v' : ''}`;

const LIBRARY_SQL = (forUpdate) => `
  SELECT l.user_id, l.vault_id, l.authority, l.migration_state, l.authority_era, l.authority_epoch::text AS authority_epoch,
    l.revision::text AS revision, l.active_generation_id, l.active_count::text AS active_count, l.trash_count::text AS trash_count,
    l.purging_count::text AS purging_count, l.pending_count::text AS pending_count, l.cleanup_enabled, l.restore_hold, l.created_at,
    g.origin AS generation_origin, g.status AS generation_status
  FROM catalog_libraries l
  LEFT JOIN catalog_generations g ON g.user_id = l.user_id AND g.generation_id = l.active_generation_id
  WHERE l.user_id = $1${forUpdate ? ' FOR UPDATE OF l' : ''}`;

function evaluateNativePredicate(row, activation) {
  const reasons = [];
  if (!row) return { eligible: false, reasons: ['NO_VAULT'] };
  if (row.catalog_native_eligible !== true) reasons.push('NOT_MARKED_ELIGIBLE');
  if (row.index_bootstrap_pending !== true) reasons.push('BOOTSTRAP_NOT_PENDING');
  for (const [key, value] of Object.entries(row)) if (key.startsWith('t_') && value === true) reasons.push(`LEGACY_TRACE:${key.slice(2)}`);
  if (row.transport_bot_id && activation && !activation.transportBotIds.includes(String(row.transport_bot_id))) reasons.push('TRANSPORT_BOT_NOT_ALLOWED');
  return { eligible: reasons.length === 0, reasons };
}

function contextOf(lib) {
  return Object.freeze({
    authority: 'POSTGRES',
    user_id: lib.user_id,
    vault_id: lib.vault_id,
    authority_era: String(lib.authority_era),
    authority_epoch: String(lib.authority_epoch),
    revision: String(lib.revision),
    generation_id: lib.active_generation_id,
    generation_origin: lib.generation_origin,
    migration_state: lib.migration_state,
    counts: { active: Number(lib.active_count), trash: Number(lib.trash_count), purging: Number(lib.purging_count), pending: Number(lib.pending_count) },
    restore_hold: lib.restore_hold === true,
    cleanup_enabled: lib.cleanup_enabled === true,
  });
}

async function readActivation(client) {
  const r = await client.query('SELECT environment_id, run_id, transport_bot_ids, direct_token_exposure, activated_at FROM catalog_native_activation');
  if (r.rows.length !== 1) return null;
  const row = r.rows[0];
  return Object.freeze({ environmentId: row.environment_id, runId: row.run_id, transportBotIds: parseTransportBotIds(row.transport_bot_ids), directTokenExposure: row.direct_token_exposure, activatedAt: row.activated_at });
}
// Fail-closed por usuario: en cuarentena del flush nadie lee ni escribe un valor dudoso, con o sin biblioteca.
async function assertNotQuarantined(client, userId) {
  const r = await client.query('SELECT 1 FROM control_plane_flush_quarantine WHERE user_id = $1 AND resolved_at IS NULL LIMIT 1', [userId]);
  if (r.rows.length) throw new CatalogAuthorityError('VAULT_QUARANTINED', 409, 'vault is quarantined by the control-plane flush', {});
}

function createCatalogAuthority({ pool = null, randomUUID = () => crypto.randomUUID() } = {}) {
  // Precondiciones de disponibilidad. Cualquier fallo: 503 sin efectos. Nunca "catálogo vacío".
  async function availability(client = pool) {
    if (!pool || typeof pool.connect !== 'function') throw unavailable('POSTGRES_UNAVAILABLE');
    let activation;
    try { activation = await readActivation(client); } catch (error) {
      if (error instanceof CatalogAuthorityError) throw error;
      throw sqlFailure(error);
    }
    if (!activation) throw unavailable('NOT_ACTIVATED');
    return activation;
  }

  async function resolveContext({ userId } = {}) {
    const uid = requireUserId(userId);
    const activation = await availability();
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      try {
        await assertNotQuarantined(client, uid);
        const lib = (await client.query(LIBRARY_SQL(false), [uid])).rows[0] || null;
        if (lib) {
          if (lib.authority === 'POSTGRES') return contextOf(lib);
          throw resetRequired(['LIBRARY_LEGACY']);
        }
        const vault = (await client.query(VAULT_PREDICATE_SQL(false), [uid, INDEX_OPERATION_TYPES])).rows[0] || null;
        const verdict = evaluateNativePredicate(vault, activation);
        if (verdict.eligible) throw new CatalogAuthorityError('LIBRARY_NOT_PROVISIONED', 404, 'library is not provisioned yet', { provision: 'POST /catalog/v1/library/provision' });
        throw resetRequired(verdict.reasons);
      } finally {
        await client.query('COMMIT').catch(() => {});
      }
    } catch (error) {
      if (error instanceof CatalogAuthorityError) throw error;
      throw sqlFailure(error);
    } finally { client.release(); }
  }

  // Una transacción, sin red. Idempotente por PK user_id.
  async function provisionLibrary({ userId } = {}, { attempt = 0 } = {}) {
    const uid = requireUserId(userId);
    const activation = await availability();
    const client = await pool.connect();
    let retryAfterUniqueRace = false;
    try {
      await client.query('BEGIN');
      try {
        // 2. Mismo lock que la publicación legacy (library-index-publication.js:211): serializa provisiones y publicaciones.
        //    El predicado se evalúa en una sentencia POSTERIOR al lock: en READ COMMITTED, una consulta bloqueada en
        //    FOR UPDATE reevalúa solo la fila bloqueada (EvalPlanQual) y sus subconsultas EXISTS conservarían el snapshot
        //    anterior al COMMIT del rival; separar lock y predicado garantiza ver el ledger que ese rival dejó.
        await client.query('SELECT id FROM vaults WHERE user_id = $1 FOR UPDATE', [uid]);
        const vault = (await client.query(VAULT_PREDICATE_SQL(false), [uid, INDEX_OPERATION_TYPES])).rows[0] || null;
        await assertNotQuarantined(client, uid);
        // 3. Fila existente.
        const existing = (await client.query(LIBRARY_SQL(true), [uid])).rows[0] || null;
        if (existing) {
          if (existing.authority === 'POSTGRES') { await client.query('COMMIT'); return { created: false, context: contextOf(existing) }; }
          throw resetRequired(['LIBRARY_LEGACY']);
        }
        // 4. Predicado nativo íntegro en SQL.
        const verdict = evaluateNativePredicate(vault, activation);
        if (!verdict.eligible) throw resetRequired(verdict.reasons);
        // 5. Escrituras, en este orden (la FK a la generación es DEFERRABLE INITIALLY DEFERRED).
        const generationId = `native-${randomUUID()}`;
        const lib = (await client.query(PROVISION_LIBRARY_SQL.insertLibrary, [uid, vault.id, generationId])).rows[0];
        const descriptor = canonicalJson(nativeGenerationDescriptor({ era: lib.authority_era, vaultId: vault.id }));
        await client.query(PROVISION_LIBRARY_SQL.insertGeneration, [uid, generationId, `native:${generationId.slice(7)}`, sha256Hex(descriptor), descriptor]);
        await client.query(PROVISION_LIBRARY_SQL.revokeCapabilities, [uid]);
        await client.query(PROVISION_LIBRARY_SQL.finishBootstrap, [vault.id, uid]);
        const created = (await client.query(LIBRARY_SQL(false), [uid])).rows[0];
        await client.query('COMMIT');
        return { created: true, context: contextOf(created) };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    } catch (error) {
      if (error instanceof CatalogAuthorityError) throw error;
      // Respaldo de la PK/índice único si alguien se saltó el lock: releer una sola vez.
      if (error?.code === '23505' && attempt === 0) retryAfterUniqueRace = true;
      else throw sqlFailure(error);
    } finally { client.release(); }
    return provisionLibrary({ userId: uid }, { attempt: 1 });
  }

  // Guard reutilizable para mutaciones: biblioteca POSTGRES bajo lock, era y época exigidas y revalidadas.
  async function requireLibraryForMutation(client, { userId, era, epoch } = {}) {
    const uid = requireUserId(userId);
    if (!era || !epoch) throw new CatalogAuthorityError('CATALOG_ERA_REQUIRED', 400, 'authority_era and authority_epoch are required');
    const lib = (await client.query(LIBRARY_SQL(true), [uid])).rows[0] || null;
    if (!lib || lib.authority !== 'POSTGRES') throw new CatalogAuthorityError('LIBRARY_RESET_REQUIRED', 409, 'no PostgreSQL library for this tenant', { reasons: [lib ? 'LIBRARY_LEGACY' : 'NO_LIBRARY'] });
    if (String(lib.authority_era) !== String(era)) throw new CatalogAuthorityError('CATALOG_ERA_MISMATCH', 409, 'authority era does not match', { current_era: String(lib.authority_era) });
    if (String(lib.authority_epoch) !== String(epoch)) throw new CatalogAuthorityError('CATALOG_EPOCH_STALE', 409, 'authority epoch is stale', { current_epoch: String(lib.authority_epoch) });
    return contextOf(lib);
  }

  return Object.freeze({ availability, resolveContext, provisionLibrary, requireLibraryForMutation, evaluateNativePredicate });
}

module.exports = {
  DIRECT_CREDENTIAL_KEYS, SQLSTATE,
  CatalogAuthorityError, ownerUnavailable, createCatalogAuthority, evaluateNativePredicate, canonicalJson, sha256Hex, assertNotQuarantined,
  stripDirectCredentials, stripDirectPublicJson, containsDirectCredentials,
};
