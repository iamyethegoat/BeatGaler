'use strict';
// Worker durable con leases. Ejecuta los pasos de conjuntos, lotes, transferencias y purgas:
//  - claim FOR UPDATE SKIP LOCKED (≤10), lease 60 s con lease_generation creciente, COMMIT y release antes de ejecutar;
//  - concurrencia 2 global y 1 por biblioteca para efectos externos; renovación de lease en transacción independiente;
//  - ningún cliente SQL retenido mientras se espera al transporte: la verificación/búsqueda remota corre fuera de toda transacción y
//    su resultado se guarda con fencing (owner + generation + época) → un worker viejo no confirma nada;
//  - dispatch incierto → RECONCILE: cero resultados no demuestra que no se envió; múltiples → BLOCKED; nunca reenvío automático;
//  - backoff exponencial con jitter (≤15 min, FLOOD_WAIT/Retry-After manda), 8 transitorios → BLOCKED (OUTAGE_ATTEMPTS en el commit y en
//    una verificación con el proveedor o la base caídos), permanentes → BLOCKED inmediato;
//  - cada heartbeatEveryMs deja su latido en worker_heartbeat;
//  - shutdown deja checkpoint y lease (expiran solos); health: backlog, oldest_age, blocked, leased, running;
//  - cada sweepEveryMs barre importaciones abandonadas (reserva vencida, ninguna parte pudo enviarse) → CANCELED; lo que pudo enviarse no se toca.
// El transporte es una interfaz inyectada (transport-gateway.js); aquí nunca se envía nada: solo verify/search sobre identidades ya persistidas.

const crypto = require('crypto');
const { recordError, withErrorContext } = require('../error-log');

const DEFAULTS = Object.freeze({ claimMax: 10, leaseMs: 60_000, renewEveryMs: 20_000, globalConcurrency: 2, perLibraryConcurrency: 1, pollMs: 1000,
  stepsPerClaim: 4, sweepEveryMs: 60_000, sweepLimit: 20, heartbeatEveryMs: 30_000 });
const KINDS = Object.freeze(['TRANSFER_VERIFY', 'TRANSFER_COMMIT', 'TRANSFER_RECONCILE', 'QUERY_SET_BUILD', 'OPERATION_STEP', 'PURGE']);

class WorkerJobError extends Error {
  constructor(code, message, { transient = true, retryAfterMs = 0 } = {}) {
    super(message);
    this.name = 'WorkerJobError';
    this.code = code;
    this.transient = transient;
    this.retryAfterMs = retryAfterMs;
  }
}
const isTransient = (error) => {
  if (error instanceof WorkerJobError) return error.transient;
  if (error && typeof error.transient === 'boolean') return error.transient; // GatewayError: clasificación explícita del proveedor
  const code = error && error.code;
  // library-tx envuelve el error de PostgreSQL: el SQLSTATE viaja en `detail`. Datos, integridad, esquema y reglas propias no se arreglan solos.
  if (/^(22|23|42|BG)/.test(String(error?.detail?.sqlstate ?? ''))) return false;
  if (
    [
      'CATALOG_QUERY_TIMEOUT',
      'CATALOG_UNAVAILABLE',
      'LEASE_FENCED',
      'FAKE_RESPONSE_LOST',
      'FAKE_WORKER_KILLED',
      'ECONNRESET',
      'ETIMEDOUT',
    ].includes(code)
  )
    return true;
  if (error && (error.status === 403 || error.status === 404 || error.code === 'FAKE_PERMISSION_DENIED' || error.code === 'FAKE_NOT_FOUND'))
    return false; // permisos/esquema/integridad → BLOCKED inmediato
  if (error && typeof error.code === 'string' && /^(42|23|BG)/.test(error.code)) return false;
  return true;
};
// Una caída del proveedor o de la base pasa sola, y con la página cerrada nadie más va a terminar la subida: su verificación y su commit
// insisten cerca de un día (esperas de hasta 15 min) en vez de los 8 intentos de los demás fallos. Después, BLOCKED: lo avisa stuck-watch.js
// y el operador lo retoma (moderation retry job). Ninguno de los dos envía nada.
const OUTAGE_ATTEMPTS = 100;
const outlastsOutage = (job, error) => job.kind === 'TRANSFER_COMMIT' || (job.kind === 'TRANSFER_VERIFY' && !(error instanceof WorkerJobError));
const retryAfterOf = (error) => Number(error?.retryAfterMs || error?.retry_after_ms || (error?.seconds ? error.seconds * 1000 : 0)) || 0;

function createCatalogWorker({
  pool,
  operations,
  queries = null,
  commands = null,
  transport = null,
  purge = null,
  owner = `worker-${crypto.randomBytes(4).toString('hex')}`,
  options = {},
  log = () => {},
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createCatalogWorker requires a pool');
  if (!operations) throw new Error('createCatalogWorker requires catalog operations');
  const o = { ...DEFAULTS, ...options };
  let stopped = true; let timer = null; let loopPromise = null; let wake = null;
  const running = new Map(); // jobId → { userId, kind, startedAt }
  const perLibrary = new Map(); // userId → count de efectos externos en curso
  const metrics = {
    claimed: 0,
    done: 0,
    failed: 0,
    waited: 0,
    blocked: 0,
    fenced: 0,
    renewals: 0,
    reconcileUncertain: 0,
    remoteCalls: 0,
    maxConcurrent: 0,
    abandonedExpired: 0,
  };
  let lastSweepAt = -Infinity; let lastBeatAt = -Infinity;

  // Contexto de biblioteca (era/época) para las llamadas de módulo: se lee en una consulta corta; nunca se retiene conexión.
  async function libraryHeaders(userId) {
    const r = await pool.query('SELECT authority_era::text AS era, authority_epoch::text AS epoch FROM catalog_libraries WHERE user_id = $1', [userId]);
    if (!r.rows.length) throw new WorkerJobError('LIBRARY_MISSING', `library ${userId} not found`, { transient: false });
    return { userId, era: r.rows[0].era, epoch: r.rows[0].epoch };
  }
  async function partIdentity(userId, operationId, partKey) {
    const r = await pool.query(
      `SELECT p.part_key, p.random_id, p.sender_id, p.chat_id, p.declared_size::text AS declared_size, p.declared_sha256, p.dispatch_state, p.receipt_json,
        p.provider_message_id::text AS message_id,
        (SELECT o.status FROM catalog_transfer_operations o WHERE o.user_id = p.user_id AND o.operation_id = p.operation_id) AS operation_status
      FROM catalog_operation_parts p WHERE p.user_id = $1 AND p.operation_id = $2 AND p.part_key = $3`,
      [userId, operationId, partKey],
    );
    if (!r.rows.length) throw new WorkerJobError('PART_MISSING', 'part not found', { transient: false });
    return r.rows[0];
  }
  // Efecto remoto: nunca dentro de una transacción ni con cliente del pool retenido. Límite por biblioteca.
  async function remote(userId, fn) {
    const inLib = perLibrary.get(userId) || 0;
    if (inLib >= o.perLibraryConcurrency) throw new WorkerJobError('LIBRARY_BUSY', 'another external effect is running for this library', { transient: true });
    perLibrary.set(userId, inLib + 1); metrics.remoteCalls++;
    try { return await fn(); } finally { const n = (perLibrary.get(userId) || 1) - 1; if (n <= 0) perLibrary.delete(userId); else perLibrary.set(userId, n); }
  }
  // Jobs encolados por el worker: un job_id ya en cola (23505) es el mismo job, así que se encola una sola vez.
  const enqueueOnce = (job) => operations.enqueueJob(job).catch((error) => { if (error?.detail?.sqlstate !== '23505') throw error; });
  // El commit pudo pedirlo antes el cliente y estar esperando su próximo intento: ya está todo, así que va ahora.
  async function commitNow(job, reason) {
    const jobId = `job-commit-${job.operationId}`;
    await enqueueOnce({ userId: job.userId, kind: 'TRANSFER_COMMIT', operationId: job.operationId, payload: { reason }, jobId });
    await operations.wakeJob({ jobId });
  }
  // → ¿la operación estaba cancelada y ya terminó?
  const finishCancelled = async (job) => operations.finishCancelled({ ...(await libraryHeaders(job.userId)), operationId: job.operationId,
    lease: { jobId: job.jobId, owner, generation: job.lease.generation } });
  // La parte se verificó en un intento que no llegó a terminar. Si era la última, su commit pudo quedarse sin encolar: con la página cerrada
  // nadie más lo pediría y la subida quedaría a medias. Si estaba cancelada, falta cerrarla.
  async function alreadyVerified(job, part) {
    if (part.operation_status === 'READY') await commitNow(job, 'READY');
    if (part.operation_status === 'RECONCILE') await finishCancelled(job);
    return { skipped: 'ALREADY_VERIFIED' };
  }
  // Un paso largo sigue en un job nuevo `${root}-cN` (acotado a 64); QUERY_SET_BUILD no lleva operación.
  function continueLater(kind, job, payload = job.payload) {
    const continuation = (job.payload.continuation || 0) + 1;
    const root = job.payload.root || job.jobId;
    return enqueueOnce({ userId: job.userId, kind, ...(kind !== 'QUERY_SET_BUILD' && { operationId: job.operationId }),
      payload: { ...payload, continuation, root }, jobId: `${root}-c${continuation}`.slice(0, 64) });
  }

  const handlers = {
    // Verificación del proveedor independiente del recibo: leer remoto fuera de SQL, luego checkpoint con fencing.
    async TRANSFER_VERIFY(job) {
      if (!transport || typeof transport.verifyMessage !== 'function')
        throw new WorkerJobError('TRANSPORT_UNAVAILABLE', 'no transport gateway configured', { transient: true, retryAfterMs: 30_000 });
      const partKey = job.payload.partKey;
      const part = await partIdentity(job.userId, job.operationId, partKey);
      if (part.dispatch_state === 'VERIFIED') return alreadyVerified(job, part);
      if (part.dispatch_state !== 'RECEIPT') throw new WorkerJobError('NO_RECEIPT', 'part has no receipt yet', { transient: true, retryAfterMs: 5000 });
      const receipt = JSON.parse(part.receipt_json);
      const evidence = await remote(job.userId, () =>
        transport.verifyMessage({
          chatId: part.chat_id,
          messageId: Number(receipt.messageId),
          documentId: receipt.documentId ?? null,
          randomId: part.random_id,
          senderId: part.sender_id,
          declaredSize: Number(part.declared_size),
          declaredSha256: part.declared_sha256,
          operationId: job.operationId,
          partKey,
        }),
      );
      if (!evidence || !Number.isSafeInteger(evidence.size) || evidence.documentId == null)
        throw new WorkerJobError('VERIFY_INCONCLUSIVE', 'provider returned no usable evidence', { transient: true });
      const r = await operations.recordVerification({
        userId: job.userId,
        operationId: job.operationId,
        partKey,
        evidence: {
          size: evidence.size,
          sha256: evidence.sha256 ?? null,
          documentId: evidence.documentId,
          provider: evidence.provider ?? 'telegram',
          messageId: Number(receipt.messageId),
        },
        lease: { jobId: job.jobId, owner, generation: job.lease.generation },
      });
      if (r.ready) await commitNow(job, 'READY');
      if (r.cancelled) await finishCancelled(job);
      return { verified: true, ready: r.ready };
    },
    // Commit idempotente: 202 → pendiente (reintento con backoff), 200 → DONE; rechazo definitivo → BLOCKED al primer intento. Una reserva
    // vencida no lo impide (el commit vuelve a comprobar la cuota); nada se reenvía: solo se instala lo ya verificado.
    async TRANSFER_COMMIT(job) {
      const h = await libraryHeaders(job.userId);
      // La operación de un colaborador se instala con el actor y el permiso persistidos al crearla; operations vuelve a comprobar
      // el permiso (retirado → 404 → BLOCKED, sin recurrir al dueño). Con Cowork apagado no hay consulta: operations la cierra (FAILED,
      // COWORK_CLOSED) y responde OPERATION_TRANSITION_INVALID, que bloquea el job sin instalar nada.
      const guest = operations.cowork
        ? (
            await pool.query('SELECT actor_id, grant_id FROM catalog_cowork_operations WHERE user_id = $1 AND operation_id = $2', [
              job.userId,
              job.operationId,
            ])
          ).rows[0]
        : null;
      let r;
      try {
        r = guest
          ? await operations.cowork.commitOperation({ ...h, userId: guest.actor_id, grantId: guest.grant_id, operationId: job.operationId })
          : await operations.commitOperation({ ...h, operationId: job.operationId });
      } catch (error) {
        // `commit`: el rechazo terminó la operación (transfer-install.js). OPERATION_TRANSITION_INVALID: ya había terminado. Repetir no cambia nada.
        if (error?.commit === true || ['VERSION_CONFLICT', 'OPERATION_TRANSITION_INVALID'].includes(error?.code))
          throw new WorkerJobError(error.code, error.message, { transient: false });
        throw error;
      }
      if (r.status === 202) throw new WorkerJobError('NOT_READY', 'verification pending', { transient: true, retryAfterMs: 5000 });
      return { committed: true, beatId: r.operation.beatId };
    },
    // Reconciliación: buscar evidencia por identidad persistida; 0 → sigue RECONCILE (no se reenvía); 1 → adopta recibo y verifica (lo cancelado se cierra sin instalarse); >1 → BLOCKED.
    async TRANSFER_RECONCILE(job) {
      if (!transport || typeof transport.searchByRandomId !== 'function')
        throw new WorkerJobError('TRANSPORT_UNAVAILABLE', 'no transport gateway configured', { transient: true, retryAfterMs: 30_000 });
      const partKey = job.payload.partKey;
      const part = await partIdentity(job.userId, job.operationId, partKey);
      if (part.dispatch_state === 'VERIFIED') return alreadyVerified(job, part);
      let found;
      try {
        found = await remote(job.userId, () => transport.searchByRandomId({ chatId: part.chat_id, senderId: part.sender_id, randomId: part.random_id,
          declaredSize: Number(part.declared_size), declaredSha256: part.declared_sha256, operationId: job.operationId, partKey }));
      } catch (error) {
        if (error?.code !== 'SEARCH_UNSUPPORTED' || !(await finishCancelled(job))) throw error;
        return { cancelled: true };
      }
      const matches = Array.isArray(found) ? found : [];
      if (matches.length > 1) throw new WorkerJobError('RECONCILE_AMBIGUOUS', 'multiple provider matches for the same random_id', { transient: false });
      if (matches.length === 0) {
        metrics.reconcileUncertain++;
        throw new WorkerJobError('RECONCILE_UNCERTAIN', 'no provider evidence yet; dispatch stays uncertain (no resend)', {
          transient: true,
          retryAfterMs: 60_000,
        });
      }
      const m = matches[0];
      // La búsqueda por marcador no es exhaustiva, así que una sola coincidencia no prueba unicidad.
      // Sin prueba explícita (transport.proveUniqueMatch === true: archivo correcto Y único) se bloquea para revisión; nunca se adopta, reenvía ni borra.
      const proven =
        typeof transport.proveUniqueMatch === 'function'
          ? (await remote(job.userId, () =>
              transport.proveUniqueMatch({
                chatId: part.chat_id,
                senderId: part.sender_id,
                declaredSize: Number(part.declared_size),
                operationId: job.operationId,
                partKey,
                match: m,
              }),
            )) === true
          : false;
      if (!proven) {
        metrics.reconcileReview = (metrics.reconcileReview || 0) + 1;
        throw new WorkerJobError(
          'RECONCILE_REVIEW_REQUIRED',
          'a recovered file is not proven correct and unique; reconciliation blocked for review (no adopt, resend or delete)',
          { transient: false },
        );
      }
      const h = await libraryHeaders(job.userId);
      if (part.dispatch_state !== 'RECEIPT')
        await operations.putReceipt({
          ...h,
          operationId: job.operationId,
          partKey,
          receipt: { messageId: m.messageId, documentId: m.documentId ?? null, size: m.size, chatId: part.chat_id },
          lease: { jobId: job.jobId, owner, generation: job.lease.generation },
        });
      const r = await operations.recordVerification({
        userId: job.userId,
        operationId: job.operationId,
        partKey,
        evidence: {
          size: m.size,
          sha256: m.sha256 ?? null,
          documentId: m.documentId,
          provider: 'telegram',
          messageId: m.messageId,
          reconciled: true,
        },
        lease: { jobId: job.jobId, owner, generation: job.lease.generation },
      });
      if (r.ready) await commitNow(job, 'RECONCILED');
      if (r.cancelled) await finishCancelled(job);
      return { reconciled: true, ready: r.ready };
    },
    // Construcción de conjuntos: hasta stepsPerClaim lotes por claim; BUILDING restante → re-encolar; READY/STALE → DONE.
    async QUERY_SET_BUILD(job) {
      if (!queries) throw new WorkerJobError('QUERIES_UNAVAILABLE', 'queries module not configured', { transient: true });
      let last = null;
      for (let i = 0; i < o.stepsPerClaim; i++) {
        last = await queries.stepQuerySet({ userId: job.userId, setId: job.payload.setId, batch: 240 });
        if (last.status !== 'BUILDING') return { status: last.status, memberCount: last.memberCount };
      }
      await continueLater('QUERY_SET_BUILD', job);
      return { status: 'BUILDING', memberCount: last.memberCount, continued: true };
    },
    // Lotes de operaciones bulk/rename: un paso por iteración, CONFLICT/CANCELLED/PARTIAL/COMPLETED terminan el job.
    async OPERATION_STEP(job) {
      if (!commands) throw new WorkerJobError('COMMANDS_UNAVAILABLE', 'commands module not configured', { transient: true });
      const h = await libraryHeaders(job.userId);
      let last = null;
      for (let i = 0; i < o.stepsPerClaim; i++) {
        last = await commands.stepOperation({ ...h, operationId: job.payload.operationId || job.operationId, batch: 50 });
        if (!['QUEUED', 'RUNNING'].includes(last.status)) return { status: last.status, progress: last.progress };
      }
      await continueLater('OPERATION_STEP', job);
      return { status: last.status, continued: true };
    },
    // Purge durable: cada paso es una transacción corta + (para objetos) journal y llamadas remotas fuera de SQL; el módulo
    // decide UNCERTAIN/BLOCKED; un fallo transitorio reintenta con backoff; nunca se borra sin journal verificado.
    async PURGE(job) {
      if (!purge || typeof purge.step !== 'function')
        throw new WorkerJobError('PURGE_UNAVAILABLE', 'purge module not configured', { transient: true, retryAfterMs: 30_000 });
      const purgeId = job.payload.purgeId || job.operationId;
      let last = null;
      for (let i = 0; i < o.stepsPerClaim; i++) {
        last = await remote(job.userId, () => purge.step({ userId: job.userId, purgeId }));
        if (!last.more) return { status: last.status, done: true };
      }
      await continueLater('PURGE', job, { ...job.payload, purgeId });
      return { status: last.status, continued: true };
    },
  };

  // Renovación periódica del lease mientras el handler trabaja (transacción propia; nunca la conexión retenida del claim).
  function keepAlive(job) {
    let active = true; let t = null;
    const tick = async () => {
      if (!active) return;
      try {
        await operations.renewJobLease({ jobId: job.jobId, lease: job.lease, leaseMs: o.leaseMs });
        metrics.renewals++;
      } catch (e) {
        active = false;
        job.fenced = true;
        return;
      }
      t = setTimeoutImpl(tick, o.renewEveryMs);
    };
    t = setTimeoutImpl(tick, o.renewEveryMs);
    return () => { active = false; if (t) clearTimeoutImpl(t); };
  }
  const execute = (job) => withErrorContext({ jobId: job.jobId, kind: job.kind }, () => executeJob(job));
  async function executeJob(job) {
    running.set(job.jobId, { userId: job.userId, kind: job.kind, startedAt: now() });
    metrics.maxConcurrent = Math.max(metrics.maxConcurrent, running.size);
    const stop = keepAlive(job);
    try {
      const handler = handlers[job.kind];
      if (!handler) throw new WorkerJobError('UNKNOWN_KIND', `no handler for ${job.kind}`, { transient: false });
      const result = await handler(job);
      if (job.fenced) { metrics.fenced++; return { jobId: job.jobId, outcome: 'fenced' }; }
      await operations.completeJob({ jobId: job.jobId, lease: job.lease });
      metrics.done++;
      return { jobId: job.jobId, outcome: 'done', result };
    } catch (error) {
      if (error && error.code === 'LEASE_FENCED') { metrics.fenced++; return { jobId: job.jobId, outcome: 'fenced' }; }
      const transient = isTransient(error);
      if (!(error instanceof WorkerJobError)) recordError('catalog-worker', error);
      try {
        const f = await operations.failJob({
          jobId: job.jobId,
          lease: job.lease,
          error: `${error?.code || 'ERROR'}: ${error?.message || error}`,
          transient,
          retryAfterMs: retryAfterOf(error),
          waited: error?.code === 'LIBRARY_BUSY',
          ...(outlastsOutage(job, error) && { maxAttempts: OUTAGE_ATTEMPTS }),
        });
        if (error?.code === 'LIBRARY_BUSY') { metrics.waited++; return { jobId: job.jobId, outcome: 'wait' }; }
        if (f.state === 'BLOCKED') metrics.blocked++; else metrics.failed++;
        log('[catalog-worker] job failed', { jobId: job.jobId, kind: job.kind, code: error?.code, transient, state: f.state });
        return { jobId: job.jobId, outcome: f.state === 'BLOCKED' ? 'blocked' : 'retry', error: error?.code };
      } catch (inner) {
        if (inner && inner.code === 'LEASE_FENCED') { metrics.fenced++; return { jobId: job.jobId, outcome: 'fenced' }; }
        throw inner;
      }
    } finally { stop(); running.delete(job.jobId); }
  }
  // Una pasada: claim (COMMIT y release antes de ejecutar) y ejecución con concurrencia global acotada.
  async function runOnce({ kinds = null } = {}) {
    const room = Math.max(0, o.globalConcurrency - running.size);
    if (room === 0) return [];
    const jobs = await operations.claimJobs({ owner, limit: Math.min(o.claimMax, room), leaseMs: o.leaseMs, kinds });
    metrics.claimed += jobs.length;
    return Promise.all(jobs.map((j) => execute(j)));
  }
  // Barrido periódico (sweepEveryMs): importaciones abandonadas sin nada enviado → CANCELED con la plaza liberada (operations.expireAbandonedImports).
  async function sweep() {
    lastSweepAt = now();
    const r = await operations.expireAbandonedImports({ limit: o.sweepLimit });
    metrics.abandonedExpired += r.expired;
    if (r.expired || r.failed) log('[catalog-worker] abandoned imports', r);
    return r;
  }
  // Latido: lo escribe el propio bucle, así que un bucle atascado también deja de latir (lo mira stuck-watch.js).
  async function beat() {
    lastBeatAt = now();
    await pool.query(`INSERT INTO worker_heartbeat(owner) VALUES ($1)
      ON CONFLICT (singleton) DO UPDATE SET owner = EXCLUDED.owner, seen_at = now()`, [owner]);
  }
  // Cuánto esperar tras una pasada. Mientras avance trabajo no se espera por esperar: solo lo justo para no pasar de globalConcurrency
  // llamadas al proveedor por pollMs, que es lo más que hacía con la pausa fija. Sin trabajo, o si todo falló, la pausa entera.
  function pauseAfter(results, calls, elapsedMs) {
    if (!results?.some((r) => r.outcome === 'done')) return o.pollMs;
    return Math.min(o.pollMs, Math.max(0, (calls * o.pollMs) / o.globalConcurrency - elapsedMs));
  }
  async function loop() {
    const guarded = (event, run) => run().catch((error) => recordError('catalog-worker', error, { event }));
    while (!stopped) {
      if (now() - lastBeatAt >= o.heartbeatEveryMs) await guarded('heartbeat', beat);
      const startedAt = now(); const callsBefore = metrics.remoteCalls;
      const results = await guarded('loop', runOnce);
      const pauseMs = pauseAfter(results, metrics.remoteCalls - callsBefore, now() - startedAt);
      if (!stopped && now() - lastSweepAt >= o.sweepEveryMs) await guarded('sweep', sweep);
      if (stopped) break;
      await new Promise((r) => { wake = r; timer = setTimeoutImpl(() => { timer = null; wake = null; r(); }, pauseMs); });
    }
  }
  function start() { if (!stopped) return; stopped = false; loopPromise = loop(); }
  // Parada: deja de reclamar, espera a los handlers en curso (sus leases y checkpoints quedan durables); no borra jobs.
  async function stop() {
    stopped = true;
    if (timer) {
      clearTimeoutImpl(timer);
      timer = null;
    }
    if (wake) {
      const w = wake;
      wake = null;
      w();
    }
    await loopPromise?.catch(() => {});
    loopPromise = null;
    while (running.size) await new Promise((r) => setTimeoutImpl(r, 20));
  }
  async function health() {
    const r =
      await pool.query(`SELECT count(*) FILTER (WHERE state = 'QUEUED')::int AS backlog,
      count(*) FILTER (WHERE state = 'LEASED')::int AS leased, count(*) FILTER (WHERE state = 'BLOCKED')::int AS blocked,
      coalesce(extract(epoch FROM (now() - min(created_at) FILTER (WHERE state IN ('QUEUED', 'LEASED')))) * 1000, 0)::bigint AS oldest_age_ms,
      count(*) FILTER (WHERE state = 'LEASED' AND lease_until <= now())::int AS expired_leases FROM catalog_jobs
      WHERE state IN ('QUEUED', 'LEASED', 'BLOCKED')`); // los terminados se guardan y solo crecen: así usa catalog_jobs_claim_idx y no los lee
    const row = r.rows[0];
    return {
      owner,
      running: running.size,
      backlog: row.backlog,
      leased: row.leased,
      blocked: row.blocked,
      oldestAgeMs: Number(row.oldest_age_ms),
      expiredLeases: row.expired_leases,
      metrics: { ...metrics },
      stopped,
    };
  }
  return Object.freeze({ owner, options: o, runOnce, sweep, start, stop, health, execute, handlers, metrics, WorkerJobError });
}

module.exports = { DEFAULTS, KINDS, OUTAGE_ATTEMPTS, WorkerJobError, isTransient, createCatalogWorker };
