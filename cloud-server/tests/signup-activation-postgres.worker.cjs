'use strict';

const { Pool } = require('pg');
const { createCloudStorage } = require('../cloud-storage-composition');
const { createIdentityVaults } = require('../identity-vaults');
const { createIdentityTransactions } = require('../identity-transaction');
const { createSignupActivationCoordinator } = require('../signup-activation-coordinator');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { openAccounts } = require('./helpers/identity-postgres.cjs');

// La activación de server.js sobre PostgreSQL real. Ola 2: el vault es solo una fila (sin grupo). `beforeCreate` y
// `afterCreate` rodean a su comando; `afterFinish` sigue al cierre ACTIVE.
function activation(pool, { beforeCreate, afterCreate, afterFinish } = {}) {
  const port = openAccounts(pool);
  const vaults = createIdentityVaults({ pool, transactions: createIdentityTransactions({ pool }) });
  const storage = createCloudStorage({
    vaults: {
      ...vaults,
      async create(input) {
        await beforeCreate?.(input);
        const vault = await vaults.create(input);
        await afterCreate?.(input);
        return vault;
      },
    },
  });
  return createSignupActivationCoordinator({
    sessions: { accounts: {
      ...port.accounts,
      async finishSignup(input) {
        const result = await port.accounts.finishSignup(input);
        await afterFinish?.();
        return result;
      },
    } },
    ensureVault: ({ userId, admission }) => storage.ensureAssigned({ id: userId }, { admission }),
  });
}

// Con `crash`, el proceso muere justo después de confirmar el vault.
async function main() {
  const { url } = runnerDatabase();
  const { input, crash } = JSON.parse(process.argv[2]);
  const pool = new Pool({ connectionString: url, ssl: false, max: 2 });
  let creates = 0;
  try {
    const activate = activation(pool, {
      beforeCreate() { creates++; },
      afterCreate() { if (crash) process.exit(82); },
    });
    const result = await activate(input);
    process.stdout.write(JSON.stringify({ status: result.status, userId: result.user_id, creates }));
  } finally {
    await pool.end();
  }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { activation };
