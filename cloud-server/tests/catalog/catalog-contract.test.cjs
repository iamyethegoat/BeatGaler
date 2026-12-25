'use strict';
// T03 — Contrato del esquema (guard), repositorio sin DB y aislamiento de transporte.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mig = require('../../postgres-migrations.js');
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
  // Vigilancia de lo atascado (0126): el latido del worker, los problemas abiertos y su correo.
  assert.equal(all.length, 83);
  assert.deepEqual(all.map((m) => m.version), [...Array.from({ length: 55 }, (_, i) => String(i + 1).padStart(4, '0')), '0060', '0061', '0070', '0071', '0072', '0073', '0080', '0081', '0082', '0083', '0084', '0090', '0091', '0092', '0093', '0094', '0110', '0111', '0112', '0113', '0114', '0115', '0117', '0120', '0123', '0124', '0125', '0126']);
  const named = new Set(all.map((m) => m.name));
  const expected = [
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
  mig.assertInitialSchemaContract(all);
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
  for (const [label, sql] of Object.entries(cases)) assert.throws(() => mig.assertInitialSchemaContract(withCore(sql)), /catalog/i, label);
  assert.throws(() => mig.assertInitialSchemaContract(withCore(`${core.sql}\nCREATE TABLE beats (id text);`)), /Forbidden authority/, 'beats sigue prohibido');
});

test('catalog/ no importa transporte ni red', () => {
  const dir = path.join(__dirname, '..', '..', 'catalog');
  const runtimeEnv = path.join(dir, '..', 'runtime-env.js');
  const requires = (file) => [...fs.readFileSync(file, 'utf8').matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.deepEqual(requires(runtimeEnv), [], 'runtime-env.js debe ser un módulo sin dependencias');
  assert.deepEqual(requires(path.join(dir, '..', 'error-log.js')), ['node:async_hooks'], 'error-log.js solo escribe en stderr');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const reqs = requires(path.join(dir, f));
    // T05-N: ./authority es módulo interno del catálogo (solo SQL + crypto); sigue prohibido importar transporte o red.
    // T06: ./cursor y ./queries son módulos internos (SQL + HMAC); routes.js es el único que requiere express (servidor HTTP, no cliente de red).
    // M4.3: ./library-tx es módulo interno (política de transacción + SQL); sin transporte ni red.
    // Ola 2: ./file-keys es módulo interno (SQL + envolver claves con ../secret-envelope, que solo usa crypto); sin transporte ni red.
    const allowed = ['crypto', './history', './history-contract', './contract', './beat-projection', './authority', './cursor', './queries', './metadata-rules', './commands', './facets', './name-uniqueness', './library-tx', './file-keys',
      // Ola 4: idempotencia en catalog_requests, reglas del @ (puras), el predicado público (SQL), los perfiles y su puerta PROFILE
      // (door-store.insertDoorInTx, solo SQL): SQL y reglas, sin red.
      './requests', './handle-rules', './public-visibility', './profiles', './door-store'];
    // S6: only the SQL scope and the pure decision. Social locks and Inbox stay injected.
    if (['cowork.js', 'cowork-edits.js', 'cowork-reads.js', 'door-store.js'].includes(f)) allowed.push('./cowork-access'); // cowork-reads: lecturas del colaborador con el mismo alcance SQL
    // Ola 6 · galería mixta: el mismo alcance SQL del permiso (cowork-access) y sus piezas SQL (cowork-gallery); el plan del dueño se inyecta.
    if (f === 'cowork-gallery.js') allowed.push('./cowork-access');
    if (f === 'queries.js') allowed.push('./cowork-access', './cowork-gallery');
    if (f === 'cowork-reads.js') allowed.push('./cowork-gallery'); // las carpetas compartidas conmigo: la misma SQL de la galería mixta
    if (f === 'cowork.js') allowed.push('./door-tokens'); // S6b: forma y hash del token del enlace para colaborar; la derivación se inyecta
    if (f === 'cowork-edits.js') allowed.push('./cowork'); // deduplicación SQL por actor
    if (f === 'cowork-access.js') allowed.push('./doors');
    // Decisión del propietario (2026-12-19): estrellas personales (cowork-ratings, 0094) y el historial leído por el colaborador
    // (history-media, variante guest): el mismo alcance SQL del permiso; la galería y las lecturas leen la puntuación personal.
    if (['cowork-ratings.js', 'history-media.js'].includes(f)) allowed.push('./cowork-access');
    if (['cowork-gallery.js', 'cowork-reads.js'].includes(f)) allowed.push('./cowork-ratings');
    if (f === 'config.js') allowed.push('../runtime-env');
    if (f === 'file-keys.js') allowed.push('../secret-envelope');
    if (['authority.js', 'cursor.js'].includes(f)) allowed.push('./config');
    if (f === 'worker.js') allowed.length = 1; // transporte inyectado, nunca importado
    if (f === 'transport-gateway.js') allowed.length = 1; // T11: solo crypto; el SDK (telegram/big-integer) y el cliente se inyectan
    if (f === 'library-tx.js') allowed.push('./queue'); // C7: el resto encola por la transacción (tx.enqueue/enqueueAutocommit) o por operations
    if (f === 'queue.js') allowed.splice(0, allowed.length, './authority'); // C7: solo JSON canónico; la conexión se recibe del llamador
    if (f === 'prefix-packs.js') allowed.push('./transport-gateway'); // E75: solo el marcador del paquete; verificador inyectado; sin fs, SDK ni red
    if (f === 'direct.js') allowed.push('./transport-gateway', './operations'); // E70: Direct B; solo caption/identidad del gateway (sin SDK ni red); sesión y vinculación inyectadas. Ola 2: de ./operations solo la regla SQL de posible envío (C7.8)
    if (f === 'visitor-direct.js') allowed.push('./direct'); // Ola 3 S4: el Bootstrap y el precalentado de direct.js; sesión y vinculación inyectadas
    if (f === 'shared-media.js') allowed.push('./doors', './door-store', './media'); // Ola 2 S6b: regla pura, hechos SQL y fila/DTO de acceso de S3; sin transporte ni red
    if (f === 'moderation.js') allowed.push('./doors', '../email-verification-authority'); // Ola 4 S6: regla pura de acceso y el estado del correo verificado (solo SQL); sin transporte ni red
    // Ola 3 S5: buildDoors arma con el anillo los tokens, los packs y enlaces del dueño y la API pública (los arriendos se inyectan)
    if (f === 'shared-media.js') allowed.push('./door-tokens', './share-store', './share-public');
    if (f === 'share-store.js') allowed.push('./door-store', './door-tokens'); // Ola 3 S2: piezas de órdenes de puertas y ruta del enlace; sin transporte ni red
    if (f === 'operations.js') allowed.push('./queue'); // despertar un trabajo que espera (wake)
    if (f === 'operations.js') allowed.push('./cowork-access', './cowork'); // Ola 6 S8: permiso del colaborador (SQL y decisión pura) y su deduplicación por actor; puertas y bloqueos sociales inyectados
    if (f === 'saved-copies.js') allowed.push('./doors', './door-store', './media', './operations'); // Ola 5 S6b: regla pura y hechos de puertas, fila de acceso, rango/ruta del IMPORT; Inbox inyectado; sin transporte ni red
    if (f === 'native-cli.js') allowed.push('fs', '../legacy-import-executor'); // T17: manifiestos en disco y el id determinista de vault del importador (R12)
    if (f === 'backup.js') allowed.push('fs', 'path'); // T19-N: almacén de backups en disco local (fake/laboratorio); journal, gateway y proveedor inyectados
    if (f === 'backup.js') allowed.push('./queue', './operations'); // Ola 6 S9: el restore cierra las operaciones delegadas en vuelo; de ./operations solo la regla SQL de posible envío (C7.8) y encola su reconciliación por ./queue
    if (f === 'routes.js') allowed.push('express', './public-routes'); // Ola 4 S8: las rutas de la Ola 4 se montan sobre el mismo router
    if (f === 'share-public.js') allowed.push('./share-limits', './door-tokens'); // Ola 3 S3: límites en memoria y forma/hash del token; acceso y arriendos inyectados
    if (f === 'share-routes.js') allowed.push('express', './share-limits'); // Ola 3 S3: el HTTP público /share/v1, sin sesión
    if (f === 'public-routes.js') allowed.push('./share-limits'); // Ola 4 S8: los mismos límites en memoria para la galería pública; servicios inyectados, sin red
    if (f === 'profiles.js') allowed.push('../identity-keys'); // S2: el cerrojo de nombres de la identidad (advisory lock en la misma transacción)
    // El registro de errores (sin red, comprobado arriba) lo usa quien ve un error inesperado.
    if (['library-tx.js', 'routes.js', 'public-routes.js', 'share-routes.js', 'worker.js'].includes(f)) allowed.push('../error-log');
    for (const r of reqs) assert.ok(allowed.includes(r), `${f} requiere ${r}`);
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

// Guarda de TEXTO (no de comportamiento): el archivo de 0084 solo sirve para volver atrás. Ningún módulo del servidor lo nombra, salvo la lista
// de tablas del contrato y un comentario del backup (lo copia por el prefijo catalog_, sin nombrarlo en SQL).
test('0084: ningún módulo del servidor lee catalog_access_0084_archive', () => {
  const cloud = path.resolve(__dirname, '..', '..');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name.startsWith('.') || ['node_modules', 'tests', 'diagnostics', 'migrations'].includes(e.name) ? [] : walk(path.join(dir, e.name));
    return e.isFile() && /\.[cm]?js$/.test(e.name) ? [path.join(dir, e.name)] : [];
  });
  const naming = walk(cloud).filter((f) => fs.readFileSync(f, 'utf8').includes('catalog_access_0084_archive')).map((f) => path.relative(cloud, f));
  assert.deepEqual(naming.sort(), [path.join('catalog', 'backup.js'), 'postgres-migrations.js']);
});

test('beatIdIssues coincide con D-06 y el fixture t01-id-astral', () => {
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'catalog', 't01-id-astral.json'), 'utf8'));
  const [ok, tooLong, mixed] = fx.beats.map((b) => b.id);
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

