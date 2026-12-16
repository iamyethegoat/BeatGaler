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
  ['missing MASTER creation boundary', 'cloud-server/master-storage.js',
    'async function createPrivateUserStorageGroup(', 'async function renamedVaultCreation(', /function boundary createPrivateUserStorageGroup/],
  ['permanent token in the normalized transport bot', 'cloud-server/direct-vault-assignment.js',
    '    id,\n    quarantined:', '    id, token: value.token,\n    quarantined:', /whitelist public identity\/state/],
  ['bot eligibility ignores quarantine', 'cloud-server/direct-vault-assignment.js',
    'const ELIGIBLE_BOT_SQL = `tb.quarantined=false AND', 'const ELIGIBLE_BOT_SQL = `tb.id IS NOT NULL AND', /Persistent assignment lost tb\.quarantined/],
  ['existing ownership falls through', 'cloud-server/direct-vault-assignment.js',
    "        return assignmentFromRow(current);", "        assignmentFromRow(current);", /Existing ownership must return/],
  ['lease load replaces persistent counts', 'cloud-server/direct-vault-assignment.js',
    'LEFT JOIN vaults v ON v.transport_bot_id=tb.id', 'LEFT JOIN direct_leases v ON v.bot_id=tb.id', /Persistent assignment lost/],
  ['SQL comment cannot preserve candidate ordering', 'cloud-server/direct-vault-assignment.js',
    'ORDER BY COUNT(v.id) ASC,tb.id ASC', 'ORDER BY tb.id DESC /* ORDER BY COUNT(v.id) ASC,tb.id ASC */', /Persistent assignment lost ORDER BY/],
  ['legacy migration bulk assigns ownership', 'cloud-server/migrations/0010_persistent_transport_assignment.sql',
    'COMMIT;', "UPDATE vaults SET transport_bot_id='Bot01';\nCOMMIT;", /nullable without a default or bulk assignment/],
  ['repair holds a transaction during Telegram', 'cloud-server/postgres-external-wait.js',
    "const client = await pool.connect();", "const client = await pool.connect();\n  await client.query('BEGIN');", /without an open SQL transaction/],
  ['repair uses a transaction lock during Telegram', 'cloud-server/postgres-external-wait.js',
    "'SELECT pg_advisory_lock(' + hash + ')'", "'SELECT pg_advisory_xact_lock(' + hash + ')'", /without an open SQL transaction/],
  ['session lock is never released', 'cloud-server/postgres-external-wait.js',
    "'SELECT pg_advisory_unlock(' + hash + ')'", "'SELECT 1'", /release its session advisory lock/],
  ['first assignment without the (3, 0) lock', 'cloud-server/direct-vault-assignment.js',
    "      await lockAssignment(client);\n      const where = vaultWhere(selector);", "      const where = vaultWhere(selector);",
    /assignIfMissing must take the \(3, 0\)|Expected exactly one call lockAssignment|lockAssignment/],
  ['bot sync without the (3, 0) lock', 'cloud-server/direct-vault-assignment.js',
    "      await lockAssignment(client);\n      await client.query(\n        `UPDATE transport_bots", "      await client.query(\n        `UPDATE transport_bots",
    /lockAssignment/],
  ['assignment lock moved back to the capacity class', 'cloud-server/identity-admission.js',
    'const ASSIGNMENT_LOCK = Object.freeze([3, 0]);', 'const ASSIGNMENT_LOCK = Object.freeze([2, 0]);', /two-integer key \(3, 0\)/],
  ['membership runs outside the session lock', 'cloud-server/direct-vault-assignment.js',
    'return this.withExternalLock(lockKey, () => callback());', 'return callback();', /call this\.withExternalLock/],
  ['membership lock holds the main pool', 'cloud-server/direct-vault-assignment.js',
    'createExternalWaitLock(requiredPool(externalWaitPool)', 'createExternalWaitLock(requiredPool(pool)', /external wait pool/],
  ['pin permission removed', 'cloud-server/direct-transport-control.js',
    'pinMessages: false,', 'pinMessages: true,', /pinMessages must remain disabled for the Direct bot/],
  ['delete permission removed', 'cloud-server/direct-transport-control.js',
    'deleteMessages: false,', 'deleteMessages: true,', /deleteMessages must remain disabled for the Direct bot/],
  ['permanent token crosses HTTP boundary', 'cloud-server/productive-temp-auth-boundary.js',
    '    bot_token: _botToken,', '    // bot_token: _botToken,', /must strip bot_token/],
  ['catalog handle skips authenticate', 'cloud-server/catalog/routes.js',
    'const user = authenticate(req, res);', "const user = { id: 'untrusted' };", /call authenticate/],
  // Corte U1: storage lifecycle composed in cloud-storage-composition.js (rewritten checks follow that chain).
  ['storage composition not started by server.js', 'cloud-server/server.js',
    'const storage = createCloudStorage({ vaults: identity.port.vaults, env });', 'const storage = null;',
    /Expected exactly one call createCloudStorage/],
  ['MASTER vault creation sends an INDEX message', 'cloud-server/master-storage.js',
    'const request = new Api.channels.CreateChannel({', "await client.invoke(new Api.messages.SendMessage({ peer: 'me', message: 'INDEX' }));\n      const request = new Api.channels.CreateChannel({",
    /MASTER may have regained the normal index path: vault creation reaches Api\.messages\.SendMessage/],
  ['storage provisioning uploads an INDEX', 'cloud-server/user-storage-lifecycle.js',
    'const attempt = { userId, attemptId: randomUUID() };', 'const attempt = { userId, attemptId: randomUUID() };\n    await vaults.sendDocument(attempt);',
    /MASTER may have regained the normal index path: storage provisioning reaches vaults\.sendDocument/],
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
console.log(`PASS Direct persistent guard mutation checks: ${mutations.length} unsafe changes rejected; original sources pass.`);
