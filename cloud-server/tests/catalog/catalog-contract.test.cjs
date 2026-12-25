'use strict';
// T03 — Contrato del esquema (guard), repositorio sin DB y aislamiento de transporte.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mig = require('../../postgres-migrations.js');
const { assertInitialSchemaContract } = require('../helpers/schema-contract.cjs');
const contract = require('../../catalog/contract.js');

const all = mig.listMigrations();
const core = all.find((m) => m.name === '0026_catalog_core.sql');
const withCore = (sql) => [...all.filter((m) => m !== core), { ...core, sql }];

test('0026 (T03), 0027 (T05-N) y 0028 (T06) son las migraciones del catálogo y el guard reconoce el contrato', () => {
  // T05-N añade 0027_catalog_native.sql; T06 añade 0028_catalog_queries.sql (colación ICU, proyecciones, índices). 0026/0027 intactas: checksum del runner.
  // X111 añade 0043_account_tombstones.sql (identidad, aditiva); el catálogo no cambia.
  // X80C-E3a añade 0045_account_installations.sql (identidad, aditiva); el catálogo no cambia.
  // X80C-E4b añade 0046_vault_creations.sql (identidad, aditiva).
  // P-4b añade 0048_catalog_publisher_presets.sql (catálogo, aditiva): presets del Publisher.
  // P-6/P-7 añade 0049_catalog_publish_permits.sql (catálogo, aditiva): permisos de publicación.
  // 0050_session_client_name.sql (identidad, aditiva): nombre del navegador de cada sesión.
  // Ola 2 (additive, inert until switched on): drawers, BGE1 file keys, drawer storage, access doors and the document of a verified part.
  // Ola 3 (0060 Quick Packs y enlaces, 0061 arriendos de visitante) y Ola 4 (0070 perfiles públicos y peticiones idempotentes, 0071 carpetas,
  // 0072 moderación, 0073 foto de perfil). Cada ola numera en su bloque (Ola 3 = 0060–0069, Ola 4 = 0070–0079, Ola 5 = 0080–0089): el runner
  // ordena por nombre y acepta huecos.
  // Ola 5 (additive, inert until switched on): social graph, Inbox, requires_friend on door kinds and saved copies (0080–0083).
  // Ola 6 (0090–0094): historial, Cowork, barrera de mensajes, cierre de enlaces abiertos al romper una amistad y estrellas personales.
  // Ola 8 (0110): la foto de perfil por capas (piezas, colección, foto puesta, metas y códigos).
  // Ola 8 (0111): invitaciones por mes con premios que rotan. (0112): cuentan con el correo verificado y 5 beats subidos. (0113): desbloqueos con una sola medida, avisos y temporadas.
  // Beta testers (0114): personal beta links and one beta grant per account for life. Crecimiento (0115): meses gratis por invitar. Ola 7 (0120): la tienda de beats.
  // Borrar cuenta (0117): lo que termina con la cuenta y la cancelación de su suscripción.
  // Tienda (0123): los samples sin limpiar que declara el productor. (0124): PayPal como segundo proveedor de pago. (0125): el impuesto del comprador y sus dos cobros.
  // Vigilancia de lo atascado (0126): el latido del worker, los problemas abiertos y su correo. (0127): el impuesto que vuelve, listo ya.
  assert.equal(all.length, 84);
  assert.deepEqual(all.map((m) => m.version), [...Array.from({ length: 55 }, (_, i) => String(i + 1).padStart(4, '0')), '0060', '0061', '0070', '0071', '0072', '0073', '0080', '0081', '0082', '0083', '0084', '0090', '0091', '0092', '0093', '0094', '0110', '0111', '0112', '0113', '0114', '0115', '0117', '0120', '0123', '0124', '0125', '0126', '0127']);
  const named = new Set(all.map((m) => m.name));
  const expected = [
    '0127_store_tax_back_due.sql',
    '0126_operations_watch.sql',
    '0117_account_close.sql',
    '0115_referral_months.sql',
    '0120_store.sql',
    '0123_store_samples.sql',
    '0124_store_paypal.sql',
    '0125_store_taxes.sql',
    '0114_beta_testers.sql',
    '0113_looks_unlocks.sql',
    '0112_looks_invites_qualify.sql',
    '0111_looks_invites.sql',
    '0110_looks.sql',
    '0094_personal_ratings.sql',
    '0093_cowork_unfriend_links.sql',
    '0092_catalog_message_barrier.sql',
    '0091_catalog_cowork.sql',
    '0090_catalog_history.sql',
    '0084_unified_access.sql',
    '0083_saved_copies.sql',
    '0082_inbox_doors.sql',
    '0081_social_inbox.sql',
    '0080_social_graph.sql',
    '0073_profile_images.sql',
    '0072_moderation.sql',
    '0071_folders.sql',
    '0070_public_profiles.sql',
    '0061_visitor_leases.sql',
    '0060_quick_packs.sql',
    '0055_verified_part_document.sql',
    '0054_access_doors.sql',
    '0053_drawer_storage.sql',
    '0052_catalog_file_keys.sql',
    '0051_transport_drawers.sql',
    '0050_session_client_name.sql',
    '0049_catalog_publish_permits.sql',
    '0048_catalog_publisher_presets.sql',
    '0047_account_authority.sql',
    '0046_vault_creations.sql',
    '0045_account_installations.sql',
    '0044_identity_command_id.sql',
    '0043_account_tombstones.sql',
    '0042_catalog_reused_bots.sql',
    '0041_catalog_prefix_packs.sql',
    '0040_catalog_autovacuum.sql',
    '0039_catalog_search_gram_counts.sql',
    '0038_catalog_search_indexes.sql',
    '0037_catalog_search_text.sql',
    '0036_catalog_beat_tags_label_stats.sql',
    '0035_catalog_restore.sql',
    '0034_catalog_native_cli.sql',
    '0033_catalog_purge.sql',
    '0032_catalog_playback.sql',
    '0031_catalog_transfer_capabilities.sql',
    '0030_catalog_transfer_operations.sql',
    '0029_catalog_commands.sql',
    '0028_catalog_queries.sql',
  ];
  for (const name of expected) assert.ok(named.has(name), name);
  assertInitialSchemaContract(all);
});

test('el guard rechaza desviaciones del contrato del catálogo', () => {
  const cases = {
    'legacy_json jsonb': core.sql.replace('legacy_json text NOT NULL', 'legacy_json jsonb NOT NULL'),
    'value_json jsonb': core.sql.replace('value_json text NOT NULL', 'value_json jsonb NOT NULL'),
    'authority POSTGRES por defecto': core.sql.replace("authority text NOT NULL DEFAULT 'LEGACY'", "authority text NOT NULL DEFAULT 'POSTGRES'"),
    'cleanup habilitado': core.sql.replace('cleanup_enabled boolean NOT NULL DEFAULT false', 'cleanup_enabled boolean NOT NULL DEFAULT true'),
    'sin FK a vault': core.sql.replace('FOREIGN KEY (user_id, vault_id) REFERENCES vaults(user_id, id)', 'FOREIGN KEY (vault_id) REFERENCES vaults(id)'),
    'tabla ausente': core.sql.replace('CREATE TABLE catalog_part_locations (', 'CREATE TABLE catalog_part_locs ('),
  };
  for (const [label, sql] of Object.entries(cases)) assert.throws(() => assertInitialSchemaContract(withCore(sql)), /catalog/i, label);
  assert.throws(() => assertInitialSchemaContract(withCore(`${core.sql}\nCREATE TABLE beats (id text);`)), /Forbidden authority/, 'beats sigue prohibido');
});

test('catalog/ no importa transporte ni red', () => {
  const dir = path.join(__dirname, '..', '..', 'catalog');
  const runtimeEnv = path.join(dir, '..', 'runtime-env.js');
  const requires = (file) => [...fs.readFileSync(file, 'utf8').matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.deepEqual(requires(runtimeEnv), [], 'runtime-env.js debe ser un módulo sin dependencias');
  assert.deepEqual(requires(path.join(dir, '..', 'error-log.js')), ['node:async_hooks'], 'error-log.js solo escribe en stderr');
  // Dentro de catalog/ un módulo puede usar cualquier otro: todos pasan por esta misma regla. Hacia fuera, solo lo que dice la tabla
  // (express es servidor HTTP, no cliente de red; lo demás es SQL, crypto o el registro de errores). El transporte siempre se inyecta.
  const outside = {
    'routes.js': ['express'], 'http.js': ['../error-log'], 'share-routes.js': ['express', '../error-log'],
    'library-tx.js': ['../error-log'],
    'config.js': ['../runtime-env'], 'file-keys.js': ['../secret-envelope'], 'profiles.js': ['../identity-keys'], 'moderation.js': ['../email-verification-authority'],
  };
  // Estos tres no usan nada más: al worker y al gateway se les inyecta todo; la cola recibe la conexión del llamador.
  const alone = { 'worker.js': ['crypto', '../error-log'], 'transport-gateway.js': ['crypto'], 'queue.js': ['./authority'] };
  // Encolar va por la transacción o por los trabajos de operations; del gateway solo se leen la identidad y la marca de los paquetes.
  const usersOf = {
    './queue': ['library-tx.js', 'jobs.js', 'transfer-cancel.js', 'restore.js'],
    './transport-gateway': ['prefix-packs.js', 'direct-tickets.js'],
  };
  const files = fs.readdirSync(dir).filter((x) => x.endsWith('.js'));
  for (const f of files) {
    for (const r of requires(path.join(dir, f))) {
      const allowed = alone[f] ? alone[f].includes(r)
        : r.startsWith('./') ? files.includes(`${r.slice(2)}.js`) && (!usersOf[r] || usersOf[r].includes(f))
          : r === 'crypto' || Boolean(outside[f]?.includes(r));
      assert.ok(allowed, `${f} requiere ${r}`);
    }
  }
});

test('ausencia de lecturas de process.env en los consumidores del catálogo', () => {
  const cloud = path.resolve(__dirname, '..', '..');
  const dir = path.join(cloud, 'catalog');
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[cm]?js$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
  files.push(...['catalog-assembly.js', 'catalog-gateway-runtime.js', 'catalog-worker.js'].map((file) => path.join(cloud, file)));
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /\bprocess\s*(?:\?\.|\.)\s*env\b|\bprocess\s*\[\s*['"`]env['"`]\s*\]|\{[^{}]*\benv\b[^{}]*\}\s*=\s*process\b/, path.relative(cloud, file));
  }
});

// Guarda de TEXTO (no de comportamiento): el archivo de 0084 solo sirve para volver atrás. Ningún módulo del servidor lo nombra.
test('0084: ningún módulo del servidor lee catalog_access_0084_archive', () => {
  const cloud = path.resolve(__dirname, '..', '..');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name.startsWith('.') || ['node_modules', 'tests', 'diagnostics', 'migrations'].includes(e.name) ? [] : walk(path.join(dir, e.name));
    return e.isFile() && /\.[cm]?js$/.test(e.name) ? [path.join(dir, e.name)] : [];
  });
  const naming = walk(cloud).filter((f) => fs.readFileSync(f, 'utf8').includes('catalog_access_0084_archive')).map((f) => path.relative(cloud, f));
  assert.deepEqual(naming, []);
});

test('beatIdIssues coincide con D-06: el largo se mide en UTF-16, también con caracteres astrales', () => {
  const [ok, tooLong, mixed] = ['😀'.repeat(128), '😀'.repeat(129), `${'a'.repeat(255)}😀`];
  assert.deepEqual(contract.beatIdIssues(ok), []);
  assert.ok(contract.beatIdIssues(tooLong).includes('UTF16_LENGTH'));
  assert.ok(contract.beatIdIssues(mixed).includes('UTF16_LENGTH'));
  assert.deepEqual(contract.beatIdIssues(' solo'), ['EDGE_WHITESPACE']);
  assert.ok(contract.beatIdIssues('a\u0000b').includes('NUL'));
  assert.ok(contract.beatIdIssues('x\ud800').includes('LONE_SURROGATE'));
  assert.deepEqual(contract.beatIdIssues(1), ['NOT_STRING']);
  assert.equal(contract.DIRECT_SCOPE_ID_RE.test(ok), false);
});

test('partJobId (T16/V09): ids válidos para catalog_jobs con partKeys del cliente real, distintos por parte y nunca recortados con colisión', () => {
  const { partJobId } = require('../../catalog/contract.js');
  const op = 'top-' + 'a'.repeat(36);
  const ids = ['MASTER:0', 'FILES:0:0', 'FILES:1:0', 'ARTWORK:0', 'PROJECT:0', 'x'.repeat(64)].map((k) => partJobId('verify', op, k));
  for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{1,64}$/, id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(partJobId('verify', 'op1', 'MASTER:0'), 'job-verify-op1-MASTER_0');
  assert.notEqual(partJobId('verify', op, 'FILES:0:0'), partJobId('verify', op, 'FILES:1:0'));
  assert.notEqual(partJobId('verify', op, 'y'.repeat(60)), partJobId('verify', op, 'y'.repeat(59) + 'z'));
});

test('partJobId conserva los IDs sin hash hasta 64 caracteres', () => {
  assert.equal(contract.partJobId('verify', 'op1', 'MASTER:0'), 'job-verify-op1-MASTER_0');
  assert.equal(
    contract.partJobId('verify', 'op1', 'x'.repeat(49)),
    'job-verify-op1-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  );
});

test('partJobId conserva los IDs largos con un separador NUL en el hash', () => {
  const { createHash } = require('node:crypto');
  const vectors = [
    ['verify', 'op1', 'x'.repeat(50), 'job-verify-op1-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx-cd13974834646223'],
    ['reconcile', 'top-' + 'a'.repeat(60), 'FILES:0:0', 'job-reconcile-top-aaaaaaaaaaaaaaaaaaaaaaaaaaaaa-303b16269f9410e6'],
  ];
  const suffix = (input) => createHash('sha256').update(input).digest('hex').slice(0, 16);
  for (const [kind, operationId, partKey, expected] of vectors) {
    const id = contract.partJobId(kind, operationId, partKey);
    assert.equal(id, expected);
    assert.equal(id.slice(-16), suffix(operationId + '\u0000' + partKey));
    assert.notEqual(id.slice(-16), suffix(operationId + partKey));
  }
});

// E77 — El Cloud no transporta bytes de archivos: el gateway solo expone RPC de metadatos y el router rechaza las rutas de bytes.
test('E77: el router montado rechaza las rutas retiradas de bytes', async (t) => {
  const gateway = require('../../catalog/transport-gateway.js');
  const g = gateway.createTelegramGateway({ client: { invoke: async () => ({}) }, sdk: { Api: {}, bigInt: () => 0 }, senderId: '20', resolvePeer: async () => ({}) });
  assert.deepEqual(Object.keys(g).filter((k) => typeof g[k] === 'function').sort(), ['deleteMessage', 'probeAbsence', 'searchByRandomId', 'verifyMessage'], 'el gateway solo expone RPC de metadatos');
  const { CATALOG_PREFIX, createCatalogRouter } = require('../../catalog/routes.js');
  const resolveContext = t.mock.fn(async () => ({ user_id: 'u1' }));
  const router = createCatalogRouter({
    getActor: (_req, user) => ({ userId: String(user.id), sessionHash: 'a'.repeat(64) }),
    authority: { resolveContext },
    authenticate: () => ({ id: 'u1' }),
    queries: {}, commands: {}, operations: {}, direct: {}, media: {},
  });
  function dispatch(method, pathname) {
    return new Promise((resolve, reject) => {
      const url = CATALOG_PREFIX + pathname;
      router.handle({ method, url, headers: {} }, {
        setHeader() {},
        status(code) { this.statusCode = code; return this; },
        json(body) { resolve({ status: this.statusCode, body }); },
      }, (error) => reject(error || new Error('El router no respondió a ' + url)));
    });
  }
  const context = await dispatch('GET', '/context');
  assert.equal(context.status, 200);
  assert.deepEqual(resolveContext.mock.calls[0].arguments, [{ userId: 'u1' }]);

  for (const [method, pathname] of [
    ['PUT', '/transfer/upload/fake-token'],
    ['GET', '/media/fake-token'],
    ['PUT', '/operations/op1/parts/PROJECT:0/project'],
    ['POST', '/operations/op1/parts/MASTER:0/capability'],
  ]) {
    const { status, body } = await dispatch(method, pathname);
    assert.equal(status, 501, method + ' ' + pathname);
    assert.equal(body.code, 'NOT_IMPLEMENTED', method + ' ' + pathname);
  }
});

