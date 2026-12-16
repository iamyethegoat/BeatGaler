'use strict';

const accessRuntime = require('./access-runtime');
const { createCatalogAuthority } = require('./catalog/authority');
const catalogQueries = require('./catalog/queries');
const catalogCommands = require('./catalog/commands');
const catalogOperations = require('./catalog/operations');
const catalogPurge = require('./catalog/purge');
const { createFileDeletionJournal } = require('./catalog-deletion-journal');
const catalogGateway = require('./catalog-gateway-runtime');
const { getCatalogTelegramTransport } = require('./catalog-telegram-transport');

function configureCatalogServices(config, catalogConfig) {
  const queries = catalogQueries.buildCatalogQueries(config ? { ...config, catalogConfig } : null);
  const commands = catalogCommands.buildCatalogCommands(config);
  // T09: la cuota usa Access (quotas.max_beats; null = sin límite comercial, con tope de uso razonable).
  const operations = catalogOperations.buildCatalogOperations(config ? { ...config, resolveAccess: accessRuntime.catalogAccess } : null);
  return { queries, commands, operations };
}

function configurePurge(config, gateway, journalDir) {
  // C9: el journal externo es obligatorio para cualquier borrado físico.
  return catalogPurge.buildCatalogPurge(config ? {
    ...config,
    gateway,
    journal: journalDir ? createFileDeletionJournal({ dir: journalDir }) : null,
  } : null);
}

async function assembleServerCatalog({ ctx, env, cutover, onGatewayConfigured }) {
  const { pool, externalWaitPool, config: catalogConfig } = ctx;
  const { directEnabled: directFlag, journalDir, reusedBotRiskAccepted, directPrewarmBots: maxBots } = catalogConfig;
  const catalogPlayback = require('./catalog/playback');
  const catalogMedia = require('./catalog/media');
  const catalogDirect = require('./catalog/direct');
  const catalogNativeTransport = require('./catalog/native-transport-provisioning');
  const catalogPrefixPacks = require('./catalog/prefix-packs');
  const catalogPublisherPresets = require('./catalog/publisher-presets');
  const catalogPublishPermits = require('./catalog/publish-permits');

  // T05-N: la autoridad solo se monta con el plano PostgreSQL.
  const authority = cutover.authority === 'postgres' && pool
    ? createCatalogAuthority({ pool, catalogConfig, controlPlaneAuthority: cutover.authority }) : null;
  const config = authority ? { pool, authority } : null;
  const { queries, commands, operations } = configureCatalogServices(config, catalogConfig);

  // Owner-authorized reduced-fencing rollout: distinct from a G2 PASS.
  if (reusedBotRiskAccepted) {
    if (!pool || !authority || !authority.config.nativeEnabled) {
      throw new Error('STOP-GATE: reused bot risk acceptance requires an enabled native PostgreSQL authority');
    }
    const activation = (await pool.query('SELECT transport_bot_ids, direct_token_exposure FROM catalog_native_activation')).rows;
    if (activation.length !== 1 || activation[0].direct_token_exposure !== 'REUSED_UNROTATED') {
      throw new Error('STOP-GATE: reused bot risk acceptance requires REUSED_UNROTATED SQL activation');
    }
    console.warn('[catalog] OWNER_RISK_ACCEPTED: unrotated Telegram tokens reused; G2 NOT_PROVEN; E8 residual risk');
  }

  // T16: sin gateway de medios, transferencias 503 y jobs en reintento.
  const gatewayRuntime = catalogGateway.gatewayFromEnv({ pool: authority ? pool : null, env, catalogConfig, log: console });
  // El cierre PostgreSQL debe conocer el gateway aun si falla una configuración posterior.
  onGatewayConfigured(gatewayRuntime);
  const mediaGateway = gatewayRuntime ? gatewayRuntime.gateway : null;
  const playback = catalogPlayback.buildCatalogPlayback(config);
  const media = catalogMedia.buildCatalogMedia(config);
  const purge = configurePurge(config, mediaGateway, journalDir);

  // Direct B (E70): apagado por defecto. En producción exige el dictamen G2 o riesgo aceptado.
  if (directFlag && catalogConfig.production && !catalogConfig.g2Approved && !reusedBotRiskAccepted) {
    throw new Error('STOP-GATE: BEATGALER_CATALOG_DIRECT_ENABLED=true in production requires proven G2 or owner-accepted unrotated-bot risk; refusing to start.');
  }
  // E75: el gateway solo comprueba el mensaje publicado por el navegador.
  const prefixPacks = catalogPrefixPacks.buildPrefixPacks(catalogConfig.prefixPacksEnabled && authority ? {
    pool, authority, gateway: mediaGateway, directReads: directFlag, log: console.warn,
  } : null);
  const publisherPresets = catalogPublisherPresets.buildPublisherPresets(authority ? { pool, authority } : null);
  const publishPermits = catalogPublishPermits.buildPublishPermits(authority ? { pool, authority, resolveAccess: accessRuntime.catalogAccess } : null);
  const direct = catalogDirect.buildCatalogDirect(directFlag && authority && operations ? {
    pool, authority, operations,
    resolveProjectAccess: accessRuntime.projectAccess,
    sessionSource: ({ botId, chatId }) => getCatalogTelegramTransport().catalogDirectSession({ botId, chatId }),
    bindBuilder: (session, metadata) => require('./productive-temp-auth-boundary').transformSession(session, metadata),
    log: console.warn,
  } : null);
  // La pertenencia al vault se verifica de forma perezosa con MASTER y el bot.
  const transportProvisioner = catalogNativeTransport.buildNativeTransportProvisioner(
    authority?.config.nativeEnabled && directFlag && mediaGateway
      ? { pool, assignmentStore: require('./direct-vault-assignment').createDirectVaultAssignmentStore(pool, externalWaitPool), transport: getCatalogTelegramTransport(), log: console.warn }
      : null);

  // E73: precalentamiento en segundo plano, sin bloquear el arranque ni /readyz.
  if (direct && maxBots > 0) {
    const timer = setTimeout(() => { direct.prewarm({ maxBots }).catch(() => {}); }, 3000);
    if (typeof timer.unref === 'function') timer.unref();
  }
  console.log(`[catalog] native=${authority ? (authority.config.nativeEnabled ? 'enabled' : 'flag-off') : 'not-mounted'} cursor-keys=${queries ? queries.keySource : 'n/a'} gateway=${mediaGateway ? 'bot-router(lazy)' : 'none'} journal=${journalDir ? 'file' : 'none'}`);
  return { authority, queries, commands, operations, playback, media, purge, prefixPacks, publisherPresets, publishPermits, direct, transportProvisioner };
}

// E5 · P10: the worker never migrates, never reads or decrypts accounts. catalog-worker.js checks the authority, the exact
// schema and the live Cloud before calling this; here only the catalog is assembled.
async function assembleWorkerCatalog({ ctx, env }) {
  const { pool, config: catalogConfig } = ctx;
  const authority = pool ? createCatalogAuthority({ pool, catalogConfig, controlPlaneAuthority: 'postgres' }) : null;
  if (!authority || !authority.config.nativeEnabled) {
    console.error('[catalog-worker] refused: native catalog flag is off');
    await pool.end();
    return null;
  }
  await authority.availability();
  accessRuntime.configure({ pool });
  const config = { pool, authority };
  const { queries, commands, operations } = configureCatalogServices(config, catalogConfig);
  const gatewayRuntime = catalogGateway.gatewayFromEnv({ pool, env, catalogConfig, log: console });
  const mediaGateway = gatewayRuntime ? gatewayRuntime.gateway : null;
  const purge = configurePurge(config, mediaGateway, catalogConfig.journalDir);
  const { createCatalogWorker } = require('./catalog/worker');
  const worker = createCatalogWorker({
    pool, operations, queries, commands, transport: mediaGateway, purge,
    log: (...args) => console.warn(...args),
    options: { pollMs: catalogConfig.workerPollMs },
  });
  return { worker, gatewayRuntime, mediaGateway };
}

module.exports = { assembleServerCatalog, assembleWorkerCatalog };
