#!/usr/bin/env node
'use strict';
// Marca el PostgreSQL desechable de un trabajo de GitHub con su centinela: las pruebas solo tocan una instancia que lo
// tenga. Deja el identificador en BEATGALER_CLOUD_TEST_INSTANCE_ID para los pasos siguientes. Una base real nunca pasa
// por aquí: se niega fuera de GitHub Actions y si la dirección no es la del propio trabajo.
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { withAdmin } = require('../cloud-test-pg.cjs');

async function main() {
  if (process.env.GITHUB_ACTIONS !== 'true' || !process.env.GITHUB_ENV) throw new Error('solo para trabajos de GitHub Actions.');
  const connectionString = process.env.BEATGALER_CLOUD_TEST_ADMIN_URL || '';
  if (new URL(connectionString).hostname !== '127.0.0.1') throw new Error('solo se marca el PostgreSQL del propio trabajo (127.0.0.1).');
  const id = `bgct-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}-${randomBytes(16).toString('hex')}`;
  await withAdmin(path.resolve(__dirname, '..', '..'), { connectionString }, async (client) => {
    await client.query('CREATE SCHEMA bg_test_lab');
    await client.query('CREATE TABLE bg_test_lab.lab_identity(instance_id text PRIMARY KEY)');
    await client.query('INSERT INTO bg_test_lab.lab_identity VALUES ($1)', [id]);
    console.log('centinela puesto en', (await client.query('SHOW server_version')).rows[0].server_version);
  });
  fs.appendFileSync(process.env.GITHUB_ENV, `BEATGALER_CLOUD_TEST_INSTANCE_ID=${id}\n`);
}

main().catch((error) => { console.error(`centinela-pg: ${error.message}`); process.exit(1); });
