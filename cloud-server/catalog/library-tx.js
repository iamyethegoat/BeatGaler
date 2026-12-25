'use strict';
// Transacción de biblioteca: el único sitio que decide cómo se abre, se protege y se cierra una transacción del catálogo.
//  read          instantánea de solo lectura + cuarentena + contexto de la biblioteca.
//  status        instantánea sin cuarentena ni contexto: estado de operaciones, purgas y rondas (D13.4).
//  deriveWrite   como read, pero READ COMMITTED y con escritura (proyecciones derivadas; sin lock de la biblioteca).
//  mutate        lock de la biblioteca con era/época + cuarentena + rechazo de una biblioteca congelada.
//  continuePurge mutate que admite una biblioteca congelada (la purga en curso termina).
//  round         igual que continuePurge, para las rondas de Shuffle (D13.3).
//  sharedTx      fuera de una biblioteca: tablas compartidas (cajones y arriendos de sesión, drawers.js).
// Sin biblioteca POSTGRES, read/deriveWrite cierran y liberan la conexión y responden con resolveContext (404/409).
// Cada llamador elige solo plazos: statement_timeout y, en las lecturas, un tope total.

const { setTimeout: delay } = require('node:timers/promises');
const { requireUserId } = require('./contract');
const { canonicalJson, CatalogAuthorityError, assertNotQuarantined } = require('./authority');
const { CatalogQueryError } = require('./cursor');
const queue = require('./queue');
const { recordError } = require('../error-log');

const STATEMENT_TIMEOUT_MS = 1000;
const API_TIMEOUT_MS = 2000;
const LIB_SQL = `SELECT l.user_id, l.vault_id, l.authority, l.migration_state, l.authority_era::text AS authority_era, l.authority_epoch::text AS authority_epoch,
  l.revision::text AS revision, l.active_generation_id, l.active_count::text AS active_count, l.trash_count::text AS trash_count,
  l.purging_count::text AS purging_count, l.pending_count::text AS pending_count, l.restore_hold, l.cleanup_enabled
  FROM catalog_libraries l WHERE l.user_id = $1`;
const NO_LIBRARY = Symbol('no native library');
const COUNTER_COLUMNS = new Map([['active', 'active_count'], ['trash', 'trash_count'], ['pending', 'pending_count'], ['purging', 'purging_count']]);
const NATIVE_RULES = new Set(['BGL01', 'BGN04', 'BGA05', 'BGC02']);
const SNAPSHOT = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
const WRITE_TX = 'BEGIN';
const LOCKED_ALLOW_FROZEN = Object.freeze({ begin: WRITE_TX, guarded: true, lock: true, writes: true, rejectFrozen: false });
const INTENTS = Object.freeze({
  read: { begin: SNAPSHOT, guarded: true },
  // D13.4 (propietario): con la cuenta en cuarentena se sigue viendo cómo terminan las operaciones en curso.
  status: { begin: SNAPSHOT, guarded: false },
  deriveWrite: { begin: WRITE_TX, guarded: true, writes: true },
  mutate: { begin: WRITE_TX, guarded: true, lock: true, writes: true, rejectFrozen: true },
  continuePurge: LOCKED_ALLOW_FROZEN,
  // D13.3 (propietario): Shuffle opera sobre la ronda, no sobre el catálogo; no se bloquea por biblioteca congelada.
  round: LOCKED_ALLOW_FROZEN,
});

class PurgeStepError extends Error {
  constructor(code, message, { transient = true, retryAfterMs = 0, reason = null } = {}) { super(message); this.name = 'PurgeStepError'; this.code = code; this.transient = transient; this.retryAfterMs = retryAfterMs; this.reason = reason; }
}

const unavailable = (reason, extra = {}) => new CatalogQueryError('CATALOG_UNAVAILABLE', 503, `catalog is unavailable (${reason})`, { reason, ...extra });

// Una sola traducción de errores SQL: el JSON HTTP lleva el SQLSTATE, nunca el texto de PostgreSQL (que solo va al log).
// La causa acompaña al error traducido solo para que el registro no lo repita en la ruta.
function translateSqlError(error, variant) {
  if (error instanceof CatalogAuthorityError || error instanceof PurgeStepError) return error;
  recordError('catalog/library-tx', error, { variant });
  return Object.defineProperty(publicError(error?.code || null), 'cause', { value: error });
}

function publicError(sqlstate) {
  if (sqlstate === '57014') return new CatalogQueryError('CATALOG_QUERY_TIMEOUT', 503, 'catalog statement timed out', { sqlstate });
  if (NATIVE_RULES.has(sqlstate)) return new CatalogQueryError('CATALOG_NATIVE_RULE', 409, 'database native rule rejected the mutation', { sqlstate });
  return unavailable('SQL_ERROR', { sqlstate });
}

function withDeadline(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new CatalogQueryError('CATALOG_QUERY_TIMEOUT', 503, 'catalog request exceeded the total time budget', { budget_ms: ms });
      onTimeout(error);
      reject(error);
    }, ms);
  });
  // The race already observes rejection from work that settles after the deadline.
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Omitir counters permite emitir con la revisión vigente después de otras escrituras del mismo callback.
function createPublish(client, uid, ctx) {
  let revision = ctx.revision;
  return async function publish({ counters, events = [] }) {
    if (counters !== undefined) {
      const params = [uid];
      const assignments = Object.entries(counters).map(([name, delta]) => {
        const column = COUNTER_COLUMNS.get(name);
        if (!column) throw new TypeError(`unknown library counter: ${name}`);
        const subtract = name === 'pending';
        params.push(subtract ? 0 - delta : delta);
        return `${column} = ${column} ${subtract ? '-' : '+'} $${params.length}, `;
      }).join('');
      const result = await client.query(`UPDATE catalog_libraries SET revision = revision + 1, ${assignments}updated_at = now() WHERE user_id = $1 RETURNING revision::text AS revision`, params);
      revision = result.rows[0].revision;
    }
    const eventSeqs = [];
    for (const { kind, beatId = null, version = null, operationId = null, payload = {} } of events) {
      const seq = (await client.query('SELECT coalesce(max(event_seq), 0) + 1 AS seq FROM catalog_events WHERE user_id = $1', [uid])).rows[0].seq;
      await client.query('INSERT INTO catalog_events(user_id, event_seq, generation_id, revision, kind, beat_id, version, operation_id, payload_json) VALUES ($1,$2,$3,$4::bigint,$5,$6,$7::bigint,$8,$9)',
        [uid, seq, ctx.generation_id, revision, kind, beatId, version, operationId, canonicalJson(payload)]);
      eventSeqs.push(String(seq));
    }
    return { revision, eventSeqs };
  };
}

// Apertura, plazo por sentencia, cierre y deshacer de toda transacción del catálogo.
async function transact(client, begin, timeoutMs, fn) {
  await client.query(begin);
  try {
    await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
    const out = await fn();
    await client.query('COMMIT');
    return out;
  } catch (error) {
    // `commit: true` conserva lo escrito antes de un error de dominio (p. ej. marcar un conflicto).
    await client.query(error?.commit === true ? 'COMMIT' : 'ROLLBACK').catch(() => {});
    throw error;
  }
}

// Bloqueo mutuo (40P01) o conflicto de serie (40001): PostgreSQL ya deshizo la transacción entera. Solo para las que no hacen nada más
// que SQL: `run` se repite completo. Cada intento queda en el registro.
async function retryDeadlock(run, attempts = 3) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await run(); } catch (error) {
      if (attempt >= attempts || !['40P01', '40001'].includes(error?.detail?.sqlstate ?? error?.code)) throw error;
      await delay(Math.random() * 50 * attempt);
    }
  }
}

// Transacción corta sobre tablas compartidas entre bibliotecas (cajones y arriendos de sesión): sin biblioteca, cuarentena ni contexto.
async function sharedTx(pool, variant, fn, { timeoutMs = STATEMENT_TIMEOUT_MS } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw unavailable('POSTGRES_UNAVAILABLE');
  let client;
  try { client = await pool.connect(); } catch (error) { throw translateSqlError(error, variant); }
  try {
    return await transact(client, WRITE_TX, timeoutMs, () => fn(client));
  } catch (error) {
    throw translateSqlError(error, variant);
  } finally { client.release(); }
}

// `variant` solo nombra al llamador en el log; no cambia la política.
function createLibraryTx({ pool, authority, variant, timeoutMs = STATEMENT_TIMEOUT_MS, readDeadlineMs = null }) {
  async function run(userId, intent, headers, fn) {
    const uid = requireUserId(userId);
    const p = INTENTS[intent];
    await authority.availability();
    if (!pool || typeof pool.connect !== 'function') throw unavailable('POSTGRES_UNAVAILABLE');
    const client = await pool.connect().catch((error) => { throw translateSqlError(error, variant); });
    const deadlineMs = p.writes ? null : readDeadlineMs;
    let deadlineError;

    const work = () => transact(client, p.begin, timeoutMs, async () => {
      const tx = { client, uid };
      if (p.guarded) {
        await assertNotQuarantined(client, uid);
        if (p.lock) {
          tx.ctx = await authority.requireLibraryForMutation(client, { userId: uid, ...headers });
          if (p.rejectFrozen && tx.ctx.migration_state !== 'IDLE') throw new CatalogQueryError('LIBRARY_FROZEN', 409, 'library is not accepting mutations', { migration_state: tx.ctx.migration_state });
          tx.publish = createPublish(client, uid, tx.ctx);
        } else {
          tx.ctx = (await client.query(LIB_SQL, [uid])).rows[0];
          if (!tx.ctx || tx.ctx.authority !== 'POSTGRES' || !tx.ctx.active_generation_id) throw NO_LIBRARY;
        }
      }
      if (p.writes) tx.enqueue = (job) => queue.enqueue(client, uid, job);
      return fn(tx);
    });

    try {
      return await (deadlineMs ? withDeadline(work(), deadlineMs, (error) => {
        deadlineError = error;
        // A suspended callback may still hold this client after it is destroyed.
        client.query = () => Promise.reject(error);
      }) : work());
    } catch (error) {
      if (error !== NO_LIBRARY) throw translateSqlError(error, variant);
    } finally {
      if (deadlineError) client.release(true);
      else client.release();
    }
    // Sin biblioteca nativa: la conexión ya está libre; resolveContext responde 404 (aprovisionar) o 409 (reinicio).
    await authority.resolveContext({ userId: uid });
    throw unavailable('CONTEXT_RACE');
  }

  return Object.freeze({
    read: (userId, fn) => run(userId, 'read', null, fn),
    status: (userId, fn) => run(userId, 'status', null, fn),
    deriveWrite: (userId, fn) => run(userId, 'deriveWrite', null, fn),
    mutate: (userId, { era, epoch }, fn) => run(userId, 'mutate', { era, epoch }, fn),
    continuePurge: (userId, { era, epoch }, fn) => run(userId, 'continuePurge', { era, epoch }, fn),
    round: (userId, { era, epoch }, fn) => run(userId, 'round', { era, epoch }, fn),
    enqueueAutocommit: (uid, job) => queue.enqueue(pool, uid, job),
    translateError: (error) => translateSqlError(error, variant),
  });
}

module.exports = { createLibraryTx, sharedTx, retryDeadlock, PurgeStepError, STATEMENT_TIMEOUT_MS, API_TIMEOUT_MS };
