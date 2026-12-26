#!/usr/bin/env node
'use strict';
// Marca el PostgreSQL desechable de un trabajo de GitHub con su centinela: las pruebas solo tocan una instancia que lo
// tenga. Deja el identificador en el entorno de los pasos siguientes. Una base real nunca pasa por aquí: se niega fuera
// de GitHub Actions y si la dirección no es la del propio trabajo.
//   node scripts/ci/centinela-pg.cjs            pruebas del Cloud y recorrido
//   node scripts/ci/centinela-pg.cjs catalogo   pruebas del catálogo (lo que exige catalog-test-descriptor.json)
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { withAdmin } = require('../cloud-test-pg.cjs');

const TARGETS = {
  cloud: { url: 'BEATGALER_CLOUD_TEST_ADMIN_URL', host: '127.0.0.1', id: 'BEATGALER_CLOUD_TEST_INSTANCE_ID', prefix: 'bgct', schema: 'bg_test_lab' },
  catalogo: { url: 'CATALOG_TEST_ADMIN_URL', host: 'postgres', id: 'CATALOG_TEST_INSTANCE_ID', prefix: 'gha', schema: 'catalog_lab' },
};

async function main() {
  if (process.env.GITHUB_ACTIONS !== 'true' || !process.env.GITHUB_ENV) throw new Error('solo para trabajos de GitHub Actions.');
  const target = TARGETS[process.argv[2] || 'cloud'];
  if (!target) throw new Error('destino desconocido.');
  const connectionString = process.env[target.url] || '';
  if (new URL(connectionString).hostname !== target.host) throw new Error(`solo se marca el PostgreSQL del propio trabajo (${target.host}).`);
  const id = `${target.prefix}-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}-${randomBytes(16).toString('hex')}`;
  await withAdmin(path.resolve(__dirname, '..', '..'), { connectionString }, async (client) => {
    await client.query(`CREATE SCHEMA ${target.schema}`);
    await client.query(`CREATE TABLE ${target.schema}.lab_identity(instance_id text PRIMARY KEY)`);
    await client.query(`INSERT INTO ${target.schema}.lab_identity VALUES ($1)`, [id]);
    console.log('centinela puesto en', (await client.query('SHOW server_version')).rows[0].server_version);
  });
  fs.appendFileSync(process.env.GITHUB_ENV, `${target.id}=${id}\n`);
}

main().catch((error) => { console.error(`centinela-pg: ${error.message}`); process.exit(1); });
