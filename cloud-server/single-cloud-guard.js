'use strict';

const { randomBytes: systemRandom } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');

// M7.4d: clave bigint de sesión "BGSCLOUD" en ASCII (0x424753434c4f5544).
// PostgreSQL acota este lock a la base que contiene la autoridad del Cloud.
const LOCK_KEY = BigInt('0x424753434c4f5544').toString();
const APPLICATION_NAME = 'beatgaler-single-cloud-guard';
// E5 §1.5: each acquisition publishes a new 128-bit epoch in its application_name BEFORE taking the lock, so the epoch read
// by identity-oauth-evidence (guardEpoch) is always the one of the live holder: `beatgaler-single-cloud-guard:<32 hex>` (61 bytes).
const EPOCH = /^[0-9a-f]{32}$/;
const AUTHORITY_HELD = 'STOP-ENV CLOUD_AUTHORITY_ALREADY_HELD: otro Cloud ya sirve esta autoridad PostgreSQL.';

async function acquireSingleCloudGuard(config, { onLost, retryMs = 30_000, randomBytes = systemRandom }) {
  const deadline = performance.now() + retryMs;
  const epoch = Buffer.from(randomBytes(16)).toString('hex');
  if (!EPOCH.test(epoch)) throw new Error('STOP-ENV CLOUD_AUTHORITY_LOCK_UNAVAILABLE: no se pudo generar la época.');
  const client = new Client({
    connectionString: config.connectionString,
    ssl: config.ssl,
    connectionTimeoutMillis: Math.min(config.connectionTimeoutMillis, retryMs),
    statement_timeout: config.statementTimeoutMillis,
    application_name: `${APPLICATION_NAME}:${epoch}`,
    keepAlive: true,
    keepAliveInitialDelayMillis: 5000,
  });
  let held = false;
  let lost = false;
  let attempts = 0;
  const connectionLost = () => {
    if (lost) return;
    lost = true;
    if (held) onLost();
  };
  client.on('error', connectionLost);
  client.once('end', connectionLost);

  try {
    await client.connect();
    while (!lost && performance.now() < deadline) {
      attempts += 1;
      let rows;
      try {
        ({ rows } = await client.query({
          text: 'SELECT pg_try_advisory_lock($1::bigint) AS locked',
          values: [LOCK_KEY],
          query_timeout: Math.max(1, Math.ceil(deadline - performance.now())),
        }));
      } catch (error) {
        // The last attempt may have only milliseconds left. Every earlier attempt already found the lock busy.
        if (attempts > 1 && !lost && error.message === 'Query read timeout') break;
        throw error;
      }
      if (rows[0].locked && !lost && performance.now() <= deadline) {
        held = true;
        // Mantener el lock hasta la salida real, también mientras se drenan HTTP y workers.
        client.unref();
        return Object.freeze({
          epoch,
          held: () => !lost,
          assertHeld() {
            if (lost) throw new Error('STOP-ENV CLOUD_AUTHORITY_LOCK_LOST');
          },
        });
      }
      console.info(`[single-cloud-guard] lock busy; retry attempt=${attempts}`);
      const remaining = deadline - performance.now();
      if (remaining <= 0 || lost) break;
      await delay(Math.min(250, remaining));
    }
    if (lost) throw new Error('STOP-ENV CLOUD_AUTHORITY_LOCK_LOST');
    throw new Error(AUTHORITY_HELD);
  } catch (error) {
    await client.end().catch(() => {});
    if (error.message.startsWith('STOP-ENV')) throw error;
    throw new Error('STOP-ENV CLOUD_AUTHORITY_LOCK_UNAVAILABLE: no se pudo comprobar el lock de PostgreSQL.');
  }
}

module.exports = { APPLICATION_NAME, acquireSingleCloudGuard };
