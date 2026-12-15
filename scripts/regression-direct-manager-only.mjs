import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fail = (message) => { throw new Error(message); };

// Parse real function/block boundaries: missing/renamed boundaries must fail,
// and comments or strings that merely mention a call must not satisfy it.
const nodes = (node, predicate) => {
  const found = [];
  const visit = current => { if (predicate(current)) found.push(current); ts.forEachChild(current, visit); };
  visit(node);
  return found;
};
const parse = (name, source) => {
  const ast = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) fail(`${name} cannot be parsed for architecture guards.`);
  return ast;
};
const one = (matches, label) => {
  if (matches.length !== 1) fail(`Expected exactly one ${label}; found ${matches.length}.`);
  return matches[0];
};
const functionNode = (ast, name) => one(nodes(ast, node =>
  ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name?.getText() === name && node.body) ||
  (ts.isVariableDeclaration(node) && node.name.getText() === name && node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) && node.initializer.body)
), `function boundary ${name}`);
const bodyOf = node => node.body || node.initializer.body;
const block = (ast, name) => bodyOf(functionNode(ast, name));
const calls = (node, name) => nodes(node, item => ts.isCallExpression(item) && item.expression.getText() === name);
const requireCall = (node, name) => one(calls(node, name), `call ${name}`);
const compact = node => node.getText().replace(/\s+/g, '');
const withoutSqlComments = source => source.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '');
const querySql = (node, receiver) => withoutSqlComments(calls(node, `${receiver}.query`).map(call => call.arguments[0]?.getText() || '').join('\n'));
const branch = (node, condition) => one(nodes(node, item => ts.isIfStatement(item) && compact(item.expression) === condition), `branch ${condition}`);
const before = (left, right, message) => { if (left.end > right.pos) fail(message); };
const noCalls = (node, forbidden, label) => {
  for (const call of nodes(node, item => ts.isCallExpression(item) || ts.isNewExpression(item))) {
    if (forbidden.test(call.expression.getText())) fail(`${label} reaches ${call.expression.getText()}.`);
  }
};
const noLocalReachability = (ast, entry, forbidden, label, seen = new Set()) => {
  noCalls(entry, forbidden, label);
  for (const call of nodes(entry, ts.isCallExpression)) {
    if (!ts.isIdentifier(call.expression) || seen.has(call.expression.text)) continue;
    const name = call.expression.text;
    const local = nodes(ast, node => ts.isFunctionDeclaration(node) && node.name?.text === name && node.body);
    if (!local.length) continue;
    seen.add(name);
    noLocalReachability(ast, bodyOf(one(local, `local function ${name}`)), forbidden, label, seen);
  }
};
const boundedSection = (source, startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end <= start || source.indexOf(startMarker, start + 1) >= 0 || source.indexOf(endMarker, end + 1) >= 0) {
    fail(`Missing or ambiguous source boundaries: ${startMarker} -> ${endMarker}.`);
  }
  return source.slice(start, end);
};

// E15b · guarda de texto (a): otra instancia de servidor duplicaría la caché y el temporizador.
const listCloudFiles = (...flags) => execFileSync('git', ['--no-optional-locks', 'ls-files', '-z', ...flags, '--', 'cloud-server'],
  { cwd: root, encoding: 'utf8' }).split('\0');

export function verifyDirectFactoryReferences(read = (...parts) => readFileSync(path.join(root, ...parts), 'utf8'), list = listCloudFiles) {
  const control = 'cloud-server/direct-transport-control.js';
  const factory = 'createDirectTransportControl';
  requireCall(parse(control, read(...control.split('/'))), factory);
  const deleted = new Set(list('--deleted'));
  const files = list('--cached', '--others', '--exclude-standard');
  const reference = new RegExp(`\\b${factory}\\b`);
  for (const file of files) {
    if (deleted.has(file) || file === control || file.startsWith('cloud-server/tests/')
      || /(?:^|\/)\.env[^/]*$/.test(file) || !/\.[cm]?[jt]s$/.test(file)) continue;
    if (reference.test(read(...file.split('/')))) fail(`${file} references ${factory} outside its module or tests.`);
  }
}

export function verifyDirectArchitecture(read = (...parts) => readFileSync(path.join(root, ...parts), 'utf8')) {
verifyDirectFactoryReferences(read);

const serverEntry = read('cloud-server', 'server.js');
const serverCore = read('cloud-server', 'server-core.js');
const server = `${serverEntry}\n${serverCore}`;
const master = read('cloud-server', 'master-storage.js');
const control = read('cloud-server', 'direct-transport-control.js');
const envExample = read('cloud-server', '.env.example');
const packageJson = JSON.parse(read('cloud-server', 'package.json'));
const assignmentStore = parse('direct-vault-assignment.js', read('cloud-server', 'direct-vault-assignment.js'));
const externalWait = parse('postgres-external-wait.js', read('cloud-server', 'postgres-external-wait.js'));
const controlAst = parse('direct-transport-control.js', control);
const serverAst = parse('server.js', serverEntry);
const coreAst = parse('server-core.js', serverCore);
const migration = withoutSqlComments(read('cloud-server', 'migrations', '0010_persistent_transport_assignment.sql'));

// 001BeatGaler is manager-only.
if (packageJson.dependencies?.['node-telegram-bot-api']) fail('node-telegram-bot-api returned to runtime dependencies.');
if (/TELEGRAM_BOT_TOKEN\s*=/.test(envExample)) fail('A service/data-plane bot token is still requested in .env.example.');
if (!envExample.includes('MANAGER_BOT_TOKEN_1=')) fail('Managed-bot manager credential is missing from .env.example.');
if (!envExample.includes('BEATGALER_DIRECT_REQUIRED=true')) fail('Direct fail-closed mode is not documented as required.');
if (!serverEntry.includes('require("./server-core")')) fail('server.js no longer boots the contained server core.');
if (server.includes('new TelegramBot(') || server.includes('.startPolling(') || server.includes('bot.on("message"')) fail('001BeatGaler polling/command runtime returned.');
if (/\bTELEGRAM_BOT_TOKEN\b|\bconst\s+BOT_TOKEN\b/.test(server)) fail('Cloud server still contains a permanent service/data-plane bot token variable.');
if (!server.includes('001BeatGaler manager-only: no polling, no commands, no vault membership, no data plane')) fail('Manager-only invariant marker disappeared.');
// Storage lifecycle composed by server.js (corte U1).
const storageComposition = read('cloud-server', 'cloud-storage-composition.js');
const storageLifecycle = read('cloud-server', 'user-storage-lifecycle.js');
if (!serverEntry.includes('require("./cloud-storage-composition")')
  || !storageComposition.includes("require('./user-storage-lifecycle')")) fail('server.js no longer composes the storage lifecycle.');

// MASTER owns only vault/control responsibilities.
const createBlock = block(parse('master-storage.js', master), 'createPrivateUserStorageGroup').getText();
if (!createBlock.includes('new Api.channels.CreateChannel')) fail('MASTER no longer creates vaults.');
if (/InviteToChannel|EditAdmin/.test(createBlock)) fail('Vault creation adds/promotes a permanent bot again.');
const masterAst = parse('master-storage.js', master);
const lifecycleAst = parse('user-storage-lifecycle.js', storageLifecycle);
requireCall(block(serverAst, 'start'), 'createCloudStorage');
// Neither MASTER vault creation nor the lifecycle's provisioning flight sends, uploads or pins any message (an INDEX).
const indexWrite = /SendMessage|SendMedia|SendMultiMedia|UploadFile|UpdatePinnedMessage|sendMessage|sendDocument|sendFile|uploadFile|pinChatMessage|createIndex|writeIndex/;
noLocalReachability(masterAst, block(masterAst, 'createPrivateUserStorageGroup'), indexWrite, 'MASTER may have regained the normal index path: vault creation');
noLocalReachability(lifecycleAst, block(lifecycleAst, 'provision'), indexWrite, 'MASTER may have regained the normal index path: storage provisioning');

if (!control.includes("getManagedBotToken")) fail('001BeatGaler no longer has its manager-only token role.');

// PostgreSQL is the sole authority. An existing assignment returns before candidate selection
// even if the bot is unavailable/quarantined.
const boot = block(serverAst, 'start');
const fields = nodes(block(assignmentStore, 'normalizeTransportBot'), node => ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)).map(node => node.name.getText());
if (fields.sort().join(',') !== 'id,quarantined,rotationPending') fail('normalizeTransportBot must whitelist public identity/state without transport secrets.');
const assign = block(assignmentStore, 'assignIfMissing');
const existing = branch(assign, 'current.transport_bot_id');
requireCall(existing.thenStatement, 'assignmentFromRow');
if (!ts.isReturnStatement(existing.thenStatement.statements?.at(-1))) fail('Existing ownership must return before selecting a candidate.');
const candidate = one(nodes(assign, node => ts.isVariableDeclaration(node) && node.name.getText() === 'candidateResult'), 'persistent candidate query');
before(existing, candidate, 'Existing ownership must win before candidate selection.');
// The eligibility rule is one shared constant (also used by the lazy provisioning check): resolve it into the query text.
const assignmentSource = read('cloud-server', 'direct-vault-assignment.js');
const eligibleSql = withoutSqlComments(/const ELIGIBLE_BOT_SQL = `([^`]*)`;/.exec(assignmentSource)?.[1] ?? fail('The shared bot eligibility SQL is missing.'));
const assignText = querySql(assign, 'client').replace('${ELIGIBLE_BOT_SQL}', eligibleSql);
if (!querySql(assign, 'client').includes('${ELIGIBLE_BOT_SQL}')) fail('The first assignment must use the shared eligibility rule.');
// E5 §3.2: both first-assignment takes are the two-integer key (3, 0) through lockAssignment(client), each one checked.
for (const name of ['assignIfMissing', 'syncTransportBots']) {
  const take = requireCall(block(assignmentStore, name), 'lockAssignment');
  if (compact(take.arguments[0]) !== 'client') fail(`${name} must take the (3, 0) assignment lock on its transaction client.`);
}
if (!/const ASSIGNMENT_LOCK = Object\.freeze\(\[3, 0\]\);/.test(read('cloud-server', 'identity-admission.js'))) {
  fail('The Direct assignment lock must stay the two-integer key (3, 0).');
}
if (/pg_advisory_xact_lock\(hashtext/.test(assignText)) fail('The Direct assignment lock must not return to a bigint key.');
for (const sql of ['FOR UPDATE', 'v.transport_bot_id=tb.id', 'tb.quarantined=false AND tb.rotation_pending=false', 'ORDER BY COUNT(v.id) ASC,tb.id ASC', "transport_membership_state='pending'"]) {
  if (!assignText.includes(sql)) fail(`Persistent assignment lost ${sql}.`);
}
if (/direct_leases|leasesForBot|leaseNextBot|state\.queue/.test(assignText)) fail('Ephemeral sessions/FIFO must not decide PostgreSQL ownership.');
const setMembership = querySql(block(assignmentStore, 'setMembershipState'), 'this.pool');
if (/SET\s+transport_bot_id/i.test(setMembership)) fail('Membership transitions must not reassign ownership.');
const expectedBotGuard = one(nodes(block(assignmentStore, 'setMembershipState'), node => ts.isBinaryExpression(node) && node.left.getText() === 'botGuard'), 'same-bot membership update guard');
if (!expectedBotGuard.right.getText().includes('AND transport_bot_id=$') || !setMembership.includes('${botGuard}')) fail('Membership transitions must guard the expected transport bot.');
if (!/ADD COLUMN transport_bot_id text REFERENCES transport_bots\(id\)\s*,/i.test(migration) || /UPDATE\s+vaults\s+SET\s+transport_bot_id/i.test(migration)) fail('Legacy ownership must stay nullable without a default or bulk assignment.');
if (!migration.includes('DROP TRIGGER IF EXISTS direct_leases_active_cap_trigger') || !migration.includes('DROP FUNCTION IF EXISTS enforce_transport_bot_active_lease_cap()')) fail('The obsolete four-active-lease cap must remain retired.');

// The session lock lives in postgres-external-wait.js: the store must delegate to it, and the callback runs under it.
const membershipLock = block(assignmentStore, 'withMembershipLock');
const membershipDelegate = requireCall(membershipLock, 'this.withExternalLock');
requireCall(membershipDelegate.arguments[1], 'callback');
requireCall(membershipLock, 'callback');
const storeLock = one(nodes(assignmentStore, node => ts.isBinaryExpression(node) && node.left.getText() === 'this.withExternalLock'), 'membership lock binding');
if (compact(storeLock.right) !== "createExternalWaitLock(requiredPool(externalWaitPool),'hashtext($1)')") fail('Membership lock must use the external wait pool.');
const externalLock = block(externalWait, 'createExternalWaitLock');
const acquireLock = requireCall(externalLock, 'client.query');
if (compact(acquireLock.arguments[0]) !== "'SELECTpg_advisory_lock('+hash+')'") fail('Membership network work must use a session advisory lock without an open SQL transaction.');
const lockedAction = requireCall(externalLock, 'action');
before(acquireLock, lockedAction, 'The session lock must be held before the external action.');
const releaseLock = requireCall(externalLock, 'unlockExternalWaitClient');
before(lockedAction, releaseLock, 'The session lock must outlive the external action.');
if (compact(releaseLock.arguments[2]) !== "'SELECTpg_advisory_unlock('+hash+')'") fail('Membership network work must release its session advisory lock.');
const unlockQuery = requireCall(block(externalWait, 'unlockExternalWaitClient'), 'client.query');
if (compact(unlockQuery.arguments[0]) !== 'sql' || compact(unlockQuery.arguments[1]) !== '[key]') fail('Membership network work must release its session advisory lock.');
for (const literal of nodes(externalWait, ts.isStringLiteralLike)) {
  if (/\bBEGIN\b|START\s+TRANSACTION|pg_advisory_xact_lock/i.test(literal.text)) fail('Membership network work must use a session advisory lock without an open SQL transaction.');
}

// Membership removal (kick/unban/decommission) is retired dead code: it must not return unnoticed.
if (/(?:decommissionVaultMembership|kickAndUnban)/.test(control)) fail('Membership removal (decommission/kick) returned to the Direct control module.');
const invite = block(controlAst, 'inviteAndPromote');
for (const rpc of ['Api.channels.InviteToChannel', 'Api.channels.EditAdmin']) {
  one(nodes(invite, node => ts.isNewExpression(node) && node.expression.getText() === rpc), `exceptional provisioning ${rpc}`);
}
requireCall(invite, 'directBotAdminRights');
const rights = one(nodes(block(controlAst, 'directBotAdminRights'), node => ts.isNewExpression(node) && node.expression.getText() === 'Api.ChatAdminRights'), 'transport admin rights');
for (const right of ['pinMessages', 'deleteMessages']) {
  const field = one(nodes(rights, node => ts.isPropertyAssignment(node) && node.name.getText() === right), `required ${right} permission`);
  if (field.initializer.kind !== ts.SyntaxKind.FalseKeyword) fail(`${right} must remain disabled for the Direct bot; MASTER owns INDEX pin/delete.`);
}
const otherRight = one(nodes(rights, node => ts.isPropertyAssignment(node) && node.name.getText() === 'other'), 'Direct topic administration right');
if (otherRight.initializer.kind !== ts.SyntaxKind.TrueKeyword) fail('Direct topic administration right is required.');

if (/sendMessage\s*\([^\n]*beatgaler_(transport|ready)|handshakeMarker|handshake_marker/.test(control)) fail('Control plane still creates visible Telegram handshake messages.');

// T25 (b52649f): server-core ya no registra la biblioteca INDEX de MASTER ni las rutas de sesión/operación del transporte legacy
// (antes se exigía que autenticaran; ahora no existen). Que nadie las vuelva a registrar.
// La retirada completa se prueba en catalog-contract.test.cjs («T25»).
const registeredCoreRoutes = ['get', 'post', 'put', 'patch', 'delete']
  .flatMap(method => calls(coreAst, `app.${method}`))
  .map(call => call.arguments[0])
  .filter(arg => arg && ts.isStringLiteralLike(arg))
  .map(arg => arg.text);
if (registeredCoreRoutes.length < 10) fail('server-core route inventory is unexpectedly small; the AST guard no longer sees route registrations.');
const retiredRoutes = ['/library/upsert', '/library/get', '/transport/session/start', '/transport/session/activate', '/transport/session/heartbeat', '/transport/session/stop', '/transport/operation/begin', '/transport/operation/end', '/transport/operation/renew', '/transport/index/commit'];
for (const route of retiredRoutes) {
  if (registeredCoreRoutes.includes(route)) fail(`Retired legacy route ${route} was registered again in server-core.`);
}
// Since corte U1 routes are also mounted as routers outside server-core (cloud-account-composition, account modules):
// no runtime Cloud source may register (app/router .get/.post/.put/.patch/.delete/.all/.use/.route) a retired route.
const deletedCloudFiles = new Set(listCloudFiles('--deleted'));
const registrationMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'use', 'route']);
for (const file of listCloudFiles('--cached', '--others', '--exclude-standard')) {
  if (deletedCloudFiles.has(file) || file.startsWith('cloud-server/tests/') || file.includes('/node_modules/')
    || /(?:^|\/)\.env[^/]*$/.test(file) || !/\.[cm]?js$/.test(file)) continue;
  const fileAst = ts.createSourceFile(file, read(...file.split('/')), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  for (const call of nodes(fileAst, item => ts.isCallExpression(item) && ts.isPropertyAccessExpression(item.expression)
    && registrationMethods.has(item.expression.name.text))) {
    const route = call.arguments[0];
    if (route && ts.isStringLiteralLike(route) && retiredRoutes.includes(route.text)) fail(`Retired legacy route ${route.text} was registered again in ${file}.`);
  }
}

// Native Direct routes share the catalog handler's authentication boundary.
const catalogRoutes = parse('catalog/routes.js', read('cloud-server', 'catalog', 'routes.js'));
const catalogHandle = block(block(catalogRoutes, 'createCatalogRouter'), 'handle');
const authenticate = requireCall(catalogHandle, 'authenticate');
if (!ts.isVariableDeclaration(authenticate.parent) || authenticate.parent.name.getText() !== 'user' || compact(authenticate) !== 'authenticate(req,res)') {
  fail('The catalog handler must use authenticate(req, res) for its user.');
}

// The control module keeps credentials internally; the installed HTTP boundary
// must strip permanent secrets before returning temporary authorization.
const tempBoundary = parse('productive-temp-auth-boundary.js', read('cloud-server', 'productive-temp-auth-boundary.js'));
const installTemp = requireCall(boot, 'installProductiveTempAuthBoundary');
const loadCore = one(calls(boot, 'require').filter(call => call.arguments[0]?.text === './server-core'), 'contained core bootstrap');
before(installTemp, loadCore, 'Temporary-auth boundary must install before registering HTTP routes.');
const strip = block(tempBoundary, 'stripPermanentSecrets');
const strippedNames = nodes(strip, ts.isBindingElement).map(node => node.propertyName?.getText()).filter(Boolean);
for (const secret of ['bot_token', 'telegram_api_id', 'telegram_api_hash', 'credential_envelope']) {
  if (!strippedNames.includes(secret)) fail(`HTTP temporary-auth boundary must strip ${secret}.`);
}
const transform = block(tempBoundary, 'transformSession');
requireCall(transform, 'stripPermanentSecrets');
if (nodes(transform, node => ts.isSpreadAssignment(node) && node.expression.getText() === 'session').length) fail('Temporary-auth responses must not spread permanent session credentials.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    verifyDirectArchitecture();
    console.log('PASS Direct persistent guard: PostgreSQL ownership, no decommission primitive, secret/temp-auth boundary and MASTER-only INDEX pin/delete rights.');
  } catch (error) {
    console.error(`FAIL Direct persistent guard: ${error.message}`);
    process.exitCode = 1;
  }
}
