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
const before = (left, right, message) => { if (left.end > right.pos) fail(message); };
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
const control = ['direct-transport-control.js', 'managed-bot-tokens.js'].map(file => read('cloud-server', file)).join('\n');
const envExample = read('cloud-server', '.env.example');
const packageJson = JSON.parse(read('cloud-server', 'package.json'));
const externalWait = parse('postgres-external-wait.js', read('cloud-server', 'postgres-external-wait.js'));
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
// Account storage composed by server.js (corte U1). Ola 2: a vault is a SQL row only, so the composition loads no module
// (no MASTER, Telegram or INDEX path) and never creates a private group.
const storageComposition = parse('cloud-storage-composition.js', read('cloud-server', 'cloud-storage-composition.js'));
if (!serverEntry.includes('require("./cloud-storage-composition")')) fail('server.js no longer composes the account storage.');
if (calls(storageComposition, 'require').length) fail('Account storage loads another module again (MASTER, Telegram or an INDEX path).');
requireCall(block(serverAst, 'start'), 'createCloudStorage');

if (!control.includes("getManagedBotToken")) fail('001BeatGaler no longer has its manager-only token role.');

const boot = block(serverAst, 'start');
// Ola 2: no bot is assigned per vault any more (shared drawers). The legacy column stays nullable, without a default or bulk fill.
if (!/ADD COLUMN transport_bot_id text REFERENCES transport_bots\(id\)\s*,/i.test(migration) || /UPDATE\s+vaults\s+SET\s+transport_bot_id/i.test(migration)) fail('Legacy ownership must stay nullable without a default or bulk assignment.');
if (!migration.includes('DROP TRIGGER IF EXISTS direct_leases_active_cap_trigger') || !migration.includes('DROP FUNCTION IF EXISTS enforce_transport_bot_active_lease_cap()')) fail('The obsolete four-active-lease cap must remain retired.');

// Work that waits on a provider holds a session advisory lock from postgres-external-wait.js, never an open SQL transaction.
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
// Ola 2: bot membership lives only in the drawer operator (drawer-operator.js, its rights covered by drawer-operator.test.cjs).
// The per-vault invite/promote path of the Direct control module must not come back.
if (/InviteToChannel|EditAdmin|ChatAdminRights|masterForVault/.test(control)) fail('Per-vault MASTER membership (invite/promote) returned to the Direct control module.');

if (/sendMessage\s*\([^\n]*beatgaler_(transport|ready)|handshakeMarker|handshake_marker/.test(control)) fail('Control plane still creates visible Telegram handshake messages.');

// T25 (b52649f): server-core ya no registra la biblioteca INDEX de MASTER ni las rutas de sesión/operación del transporte legacy
// (antes se exigía que autenticaran; ahora no existen). Que nadie las vuelva a registrar.
// La retirada completa se prueba en catalog-contract.test.cjs («T25»).
const registeredCoreRoutes = ['get', 'post', 'put', 'patch', 'delete']
  .flatMap(method => calls(coreAst, `app.${method}`))
  .map(call => call.arguments[0])
  .filter(arg => arg && ts.isStringLiteralLike(arg))
  .map(arg => arg.text);
for (const live of ['/plans/catalog', '/plans/me', '/billing/checkout', '/billing/portal']) {
  if (!registeredCoreRoutes.includes(live)) fail(`The AST guard no longer sees the live server-core route ${live}.`);
}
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
    console.log('PASS Direct guard: manager-only 001BeatGaler, no per-vault membership or decommission primitive, external waits without transactions and the secret/temp-auth boundary.');
  } catch (error) {
    console.error(`FAIL Direct persistent guard: ${error.message}`);
    process.exitCode = 1;
  }
}
