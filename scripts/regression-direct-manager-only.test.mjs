import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyDirectArchitecture, verifyDirectFactoryReferences } from './regression-direct-manager-only.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cache = new Map();
const read = (...parts) => {
  const name = parts.join('/');
  if (!cache.has(name)) cache.set(name, readFileSync(path.join(root, ...parts), 'utf8'));
  return cache.get(name);
};
assert.doesNotThrow(() => verifyDirectArchitecture(read),
  'la guarda Direct debe recorrer las fuentes presentes aunque haya borrados sin commit');

{
  const removed = 'cloud-server/borrado.js';
  const added = 'cloud-server/nuevo.js';
  const envExample = 'cloud-server/.env-fixture.js';
  const inventory = (...flags) => flags.includes('--deleted') ? [removed] : [removed, envExample, ...(flags.includes('--others') ? [added] : [])];
  const source = content => (...parts) => {
    const name = parts.join('/');
    assert.notEqual(name, removed, 'la guarda no intenta abrir un archivo borrado');
    assert.notEqual(name, envExample, 'la guarda no abre archivos .env*');
    return name === added ? content : read(...parts);
  };
  assert.doesNotThrow(() => verifyDirectFactoryReferences(source(''), inventory));
  assert.throws(() => verifyDirectFactoryReferences(source('createDirectTransportControl({});'), inventory),
    /nuevo\.js references createDirectTransportControl/, 'la guarda detecta referencias en fuentes nuevas sin commit');
}

// In-memory mutations: prove the guards reject plausible regressions without
// ever modifying runtime sources or contacting Telegram/PostgreSQL.
const mutations = [
  ['legacy migration bulk assigns ownership', 'cloud-server/migrations/0010_persistent_transport_assignment.sql',
    'COMMIT;', "UPDATE vaults SET transport_bot_id='Bot01';\nCOMMIT;", /nullable without a default or bulk assignment/],
  ['repair holds a transaction during Telegram', 'cloud-server/postgres-external-wait.js',
    "const client = await pool.connect();", "const client = await pool.connect();\n  await client.query('BEGIN');", /without an open SQL transaction/],
  ['repair uses a transaction lock during Telegram', 'cloud-server/postgres-external-wait.js',
    "'SELECT pg_advisory_lock(' + hash + ')'", "'SELECT pg_advisory_xact_lock(' + hash + ')'", /without an open SQL transaction/],
  ['session lock is never released', 'cloud-server/postgres-external-wait.js',
    "'SELECT pg_advisory_unlock(' + hash + ')'", "'SELECT 1'", /release its session advisory lock/],
  // Ola 2: the per-vault invite/promote path (MASTER membership in the Direct control module) must not come back.
  ['per-vault promotion returns to the Direct control module', 'cloud-server/direct-transport-control.js',
    "'use strict';", "'use strict';\nconst promote = (Api, master, channel, bot) => master.invoke(new Api.channels.EditAdmin({ channel, userId: bot }));",
    /Per-vault MASTER membership/],
  ['permanent token crosses HTTP boundary', 'cloud-server/productive-temp-auth-boundary.js',
    '    bot_token: _botToken,', '    // bot_token: _botToken,', /must strip bot_token/],
  ['catalog handle skips authenticate', 'cloud-server/catalog/routes.js',
    'const user = authenticate(req, res);', "const user = { id: 'untrusted' };", /call authenticate/],
  // Corte U1: account storage composed in cloud-storage-composition.js. Ola 2: it loads no MASTER or Telegram module.
  ['storage composition not started by server.js', 'cloud-server/server.js',
    'const storage = createCloudStorage({ vaults: identity.port.vaults });', 'const storage = null;',
    /Expected exactly one call createCloudStorage/],
  ['account storage loads MASTER again', 'cloud-server/cloud-storage-composition.js',
    'function createCloudStorage({ vaults } = {}) {', "const master = require('./master-storage');\nfunction createCloudStorage({ vaults } = {}) {",
    /Account storage loads another module again/],
  ['retired legacy route mounted outside server-core', 'cloud-server/cloud-account-composition.js',
    "'use strict';", "'use strict';\nfunction legacy(router) { router.post('/transport/session/start', () => {}); }",
    /Retired legacy route \/transport\/session\/start was registered again in cloud-server\/cloud-account-composition\.js/],
  ['second Direct control instance in the server','cloud-server/server-core.js',
    'const directTransport = require("./direct-transport-control");', 'const directTransport = require("./direct-transport-control");\nconst extraControl = directTransport.createDirectTransportControl({});', /server-core\.js references createDirectTransportControl/],
  ['second Direct control instance inside its module', 'cloud-server/direct-transport-control.js',
    'const { poolStatus, catalogTransport } = createDirectTransportControl();', 'createDirectTransportControl({});\nconst { poolStatus, catalogTransport } = createDirectTransportControl();', /Expected exactly one call createDirectTransportControl/],
];

for (const [label, filename, original, replacement, expected] of mutations) {
  const source = read(...filename.split('/'));
  const anchor = source.indexOf(original);
  assert.notEqual(anchor, -1, `${label}: mutation anchor must exist`);
  assert.equal(source.indexOf(original, anchor + 1), -1, `${label}: mutation anchor must be unique`);
  const changed = source.replace(original, replacement);
  assert.throws(() => verifyDirectArchitecture((...parts) => parts.join('/') === filename ? changed : read(...parts)), expected, label);
}
console.log(`PASS Direct guard mutation checks: ${mutations.length} unsafe changes rejected; original sources pass.`);
