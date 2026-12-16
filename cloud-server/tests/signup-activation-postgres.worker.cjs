'use strict';

const fs = require('node:fs');
const { Pool } = require('pg');
const { createIdentityVaults } = require('../identity-vaults');
const { createIdentityTransactions } = require('../identity-transaction');
const { createSignupActivationCoordinator } = require('../signup-activation-coordinator');
const { createUserStorageLifecycle } = require('../user-storage-lifecycle');
const { createMasterDouble } = require('./helpers/master-double.cjs');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { openAccounts } = require('./helpers/u4b-postgres.cjs');

function activation(pool, { search, send, afterAssign, afterFinish } = {}) {
  const port = openAccounts(pool);
  const vaults = createIdentityVaults({ pool, transactions: createIdentityTransactions({ pool }), creationOpen: true });
  const storage = createUserStorageLifecycle({
    vaults: {
      ...vaults,
      async assign(input) {
        const result = await vaults.assign(input);
        await afterAssign?.(input);
        return result;
      },
    },
    createPrivateUserStorageGroup: createMasterDouble({ search, send }),
    validateStoredChatId: Number,
    masterStorageReady: () => true,
    storageGroupLimit: 450,
    logger: { warn() {} },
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
    ensureVault: ({ userId, admission }) => storage.ensureAssigned({ id: userId, username: 'signup' }, { admission }),
  });
}

async function main() {
  const { url } = runnerDatabase();
  const { input, groupFile, crash } = JSON.parse(process.argv[2]);
  const pool = new Pool({ connectionString: url, ssl: false, max: 2 });
  let sends = 0;
  try {
    const activate = activation(pool, {
      search: async () => fs.existsSync(groupFile) ? JSON.parse(fs.readFileSync(groupFile, 'utf8')) : null,
      async send() {
        sends++;
        if (!crash) throw new Error('unexpected second CreateChannel');
        fs.writeFileSync(groupFile, JSON.stringify({ botApiChatId: -1009000001, title: 'Grupo recuperable' }));
        process.exit(82);
      },
    });
    const result = await activate(input);
    process.stdout.write(JSON.stringify({ status: result.status, userId: result.user_id, sends }));
  } finally {
    await pool.end();
  }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { activation };
