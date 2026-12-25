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
const { writeDrawerFor, recordStored, createDrawers } = require('./catalog/drawers');
const { createVisitorDirect } = require('./catalog/visitor-direct');
const { createLibraryTx, API_TIMEOUT_MS } = require('./catalog/library-tx');
const { insertDoorInTx } = require('./catalog/door-store');
const { createProfiles, resolveHandle } = require('./catalog/profiles');
const { createFolders } = require('./catalog/folders');
const { createPublicGallery } = require('./catalog/public-gallery');
const { createModeration } = require('./catalog/moderation');
const { enabled: coworkOn } = require('./catalog/cowork-access');

// Lo que las operaciones y el MAIN necesitan de los cajones es solo SQL (a qué cajón escribir y qué se guardó en él).
const DRAWER_SQL = Object.freeze({ writeDrawerFor, recordStored });

// Lo que una operación delegada a un colaborador necesita para volver a comprobar su permiso: los hechos de las puertas (solo
// SQL, sin tokens) y los cerrojos sociales. Solo con Cowork encendido (historial, amigos y la bandera); si no, null y operations.cowork
// también: ninguna consulta nombra Cowork. Lo usan el Cloud y el worker, que instala las operaciones delegadas ya verificadas.
function coworkOperationPorts(config, catalogConfig) {
  if (!config || !coworkOn(catalogConfig)) return null;
  const { createDoorStore } = require('./catalog/door-store');
  const libraryTx = createLibraryTx({ pool: config.pool, authority: config.authority, variant: 'doors' });
  return Object.freeze({ doorStore: createDoorStore({ libraryTx, catalogConfig }), lockUsers: require('./social/graph').lockUsers });
}

// fileKeys: claves de archivo envueltas con el anillo del servidor; null en el worker (sin anillo: crear operaciones → 503).
function configureCatalogServices(config, catalogConfig, fileKeys) {
  // Con Cowork, la galería mixta resuelve el plan de cada dueño que me compartió algo (sin bandera no se usa).
  const queries = catalogQueries.buildCatalogQueries(
    config ? { ...config, catalogConfig, resolveAccess: accessRuntime.catalogAccess } : null,
  );
  // Con BEATGALER_LOOKS_ENABLED, nada se hace público sin «Create profile» (también en el worker, que corre los lotes).
  const commands = catalogCommands.buildCatalogCommands(
    config ? { ...config, catalogConfig, lookGate: require('./looks/public-gate').lookGateOf(catalogConfig) } : null,
  );
  // La cuota usa Access (quotas.max_beats; null = sin límite comercial, con tope de uso razonable).
  const operations = catalogOperations.buildCatalogOperations(
    config
      ? {
          ...config,
          catalogConfig,
          resolveAccess: accessRuntime.catalogAccess,
          drawers: DRAWER_SQL,
          fileKeys,
          cowork: coworkOperationPorts(config, catalogConfig),
        }
      : null,
  );
  return { queries, commands, operations };
}

// Historial de versiones (BEATGALER_HISTORY_ENABLED) y Cowork (además BEATGALER_COWORK_ENABLED, que exige historial y
// amigos). Apagados: null y sus rutas responden 404. El historial del dueño va por su sesión (su biblioteca); Cowork reúne los permisos
// (invitar, enlace, aceptar, cerrar), las ediciones del colaborador, sus lecturas, el historial que lee (sin restaurar) y sus estrellas
// personales, todo en la biblioteca del dueño validado.
// resolveAccess: la cuota del plan (por defecto access-runtime.catalogAccess; las pruebas de integración inyectan la suya).
function assembleOla6({
  pool,
  authority,
  catalogConfig,
  fileKeys,
  keyring,
  queries,
  doors,
  social,
  resolveAccess = accessRuntime.catalogAccess,
}) {
  const tx = (variant) => createLibraryTx({ pool, authority, variant });
  const historyTx = catalogConfig.historyEnabled && authority ? tx('history') : null;
  const history = historyTx
    ? Object.freeze({
        ...require('./catalog/history').createHistory({ libraryTx: historyTx, catalogConfig }),
        ...require('./catalog/history-media').createHistoryMedia({
          libraryTx: historyTx,
          catalogConfig,
          cursorSigner: queries.signer,
          fileKeys,
          media: require('./catalog/media'),
        }),
      })
    : null;
  if (!history || !coworkOn(catalogConfig) || !doors || !social || !keyring) return { history, cowork: null };
  const graph = require('./social/graph');
  const libraryTx = tx('cowork');
  const ports = { pool, libraryTx, catalogConfig, resolveAccess };
  const grants = require('./catalog/cowork').createCowork({
    ...ports,
    inbox: social.inbox,
    signer: queries.signer,
    graph,
    tokens: require('./catalog/door-tokens').createDoorTokens({ keyring }),
  });
  const edits = require('./catalog/cowork-edits').createCoworkEdits({ ...ports, doorStore: doors.doorStore, lockUsers: graph.lockUsers });
  const reads = require('./catalog/cowork-reads').createCoworkReads({ ...ports, cursorSigner: queries.signer });
  // Decisiones del propietario (2026-12-19): el colaborador ve el historial del beat (lo restaura por cowork.edits) y pone sus propias estrellas.
  const guestHistory = require('./catalog/history-media').createHistoryMedia({
    libraryTx: historyTx,
    catalogConfig,
    cursorSigner: queries.signer,
    fileKeys,
    media: require('./catalog/media'),
    guest: { pool, resolveAccess },
  });
  const ratings = require('./catalog/cowork-ratings').createCoworkRatings(ports);
  return { history, cowork: grants && reads ? Object.freeze({ grants, edits, reads, history: guestHistory, ratings }) : null };
}

function configurePurge(config, gateway, journalDir) {
  // El journal externo es obligatorio para cualquier borrado físico.
  return catalogPurge.buildCatalogPurge(
    config
      ? {
          ...config,
          gateway,
          journal: journalDir ? createFileDeletionJournal({ dir: journalDir }) : null,
        }
      : null,
  );
}

// Perfiles, carpetas, galería pública y denuncias. Solo existen con las puertas (BEATGALER_DOORS_ENABLED): sin ellas,
// null y sus rutas responden 404. Las lecturas públicas van en la instantánea del dueño con un tope total (API_TIMEOUT_MS).
// lookGate: «nada público sin perfil» (looks/public-gate.js) o null; looks: la foto del dueño en la página pública (o null);
// planTagOf: el nombre del plan del dueño en su página pública (o null: no se dice).
function assemblePublicSide({ pool, authority, doors, queries, lookGate = null, looks = null, planTagOf = null, store = false }) {
  if (!doors) return null;
  const tx = (variant, options) => createLibraryTx({ pool, authority, variant, ...options });
  const reader = tx('public', { readDeadlineMs: API_TIMEOUT_MS });
  const handles = { resolveHandle };
  const gallery = createPublicGallery({
    pool,
    libraryTx: reader,
    sharedMedia: doors.sharedMedia,
    cursorSigner: queries.signer,
    looks,
    planTagOf,
    store,
  });
  return Object.freeze({
    profiles: createProfiles({ libraryTx: tx('profiles'), doorStore: { insertDoorInTx } }),
    folders: createFolders({ libraryTx: tx('folders'), lookGate }),
    gallery,
    sessions: doors.sharePublic?.sessionsFor(gallery.visitorDoor),
    moderation: createModeration({ pool, libraryTx: reader, profiles: handles, doorStore: doors.doorStore }),
  });
}

// Monitor de membresía de los cajones: una pasada cada 10 min, cada una con su propia sesión MASTER acotada (cerrojo MASTER, abre, revisa,
// cierra). Si la pasada agota su plazo (`signal`), se cierra MASTER: sus llamadas pendientes fallan y el cerrojo se suelta.
function membershipMonitorOperator({ pool, log }) {
  const { createDrawerOperator, openMasterSession } = require('./drawer-operator');
  return Object.freeze({
    async monitorOnce({ signal } = {}) {
      const session = await openMasterSession({ pool, masterId: 'Master01' });
      const close = () => session.close();
      signal?.addEventListener('abort', close, { once: true });
      try {
        signal?.throwIfAborted();
        return await createDrawerOperator({ pool, master: session.port, log }).monitorOnce();
      } finally {
        signal?.removeEventListener('abort', close);
        await close();
      }
    },
  });
}

// keyring: el anillo de claves del servidor (server.js lo resuelve una vez con resolveSecretEnvelopeKeyring). Obligatorio con la autoridad.
// ownerNameOf: userId → nombre público | null (identity-authority.publicName); la página pública de packs y enlaces lo muestra.
async function assembleServerCatalog({ ctx, env, onGatewayConfigured, keyring = null, ownerNameOf, sendMail = null }) {
  const { pool, config: catalogConfig } = ctx;
  const { directEnabled: directFlag, journalDir, reusedBotRiskAccepted, directPrewarmBots: maxBots } = catalogConfig;
  const catalogPlayback = require('./catalog/playback');
  const catalogMedia = require('./catalog/media');
  const catalogDirect = require('./catalog/direct');
  const catalogPrefixPacks = require('./catalog/prefix-packs');
  const catalogPublisherPresets = require('./catalog/publisher-presets');
  const catalogPublishPermits = require('./catalog/publish-permits');

  // Sin pool (solo en pruebas, con la autoridad de cuentas en memoria) no hay catálogo.
  const authority = pool ? createCatalogAuthority({ pool }) : null;
  const config = authority ? { pool, authority } : null;
  const fileKeys = authority ? require('./catalog/file-keys').createFileKeys({ keyring }) : null;
  const { queries, commands, operations } = configureCatalogServices(config, catalogConfig, fileKeys);

  // Owner-authorized reduced-fencing rollout: distinct from a G2 PASS.
  if (reusedBotRiskAccepted) {
    if (!authority) {
      throw new Error('STOP-GATE: reused bot risk acceptance requires an enabled native PostgreSQL authority');
    }
    const activation = (await pool.query('SELECT transport_bot_ids, direct_token_exposure FROM catalog_native_activation')).rows;
    if (activation.length !== 1 || activation[0].direct_token_exposure !== 'REUSED_UNROTATED') {
      throw new Error('STOP-GATE: reused bot risk acceptance requires REUSED_UNROTATED SQL activation');
    }
    console.warn('[catalog] OWNER_RISK_ACCEPTED: unrotated Telegram tokens reused; G2 NOT_PROVEN; E8 residual risk');
  }

  // Sin gateway de medios, transferencias 503 y jobs en reintento.
  const gatewayRuntime = catalogGateway.gatewayFromEnv({ pool: authority ? pool : null, env, catalogConfig, log: console });
  // El cierre PostgreSQL debe conocer el gateway aun si falla una configuración posterior.
  onGatewayConfigured(gatewayRuntime);
  const mediaGateway = gatewayRuntime ? gatewayRuntime.gateway : null;
  const playback = catalogPlayback.buildCatalogPlayback(config);
  const media = catalogMedia.buildCatalogMedia(config && { ...config, fileKeys });
  const purge = configurePurge(config, mediaGateway, journalDir);

  // Direct B: apagado por defecto. En producción exige el dictamen G2 o riesgo aceptado.
  if (directFlag && catalogConfig.production && !catalogConfig.g2Approved && !reusedBotRiskAccepted) {
    throw new Error(
      'STOP-GATE: BEATGALER_CATALOG_DIRECT_ENABLED=true in production requires proven G2 or owner-accepted unrotated-bot risk; refusing to start.',
    );
  }
  // Los arriendos de bots de los cajones (solo con Direct B; sin ellos, sesiones, tickets y MAIN responden 503 DRAWERS_NOT_READY).
  const drawers = directFlag && authority ? createDrawers({ pool, log: console.warn }) : null;
  // El gateway solo comprueba el mensaje publicado por el navegador.
  const prefixPacks = catalogPrefixPacks.buildPrefixPacks(
    authority
      ? {
          pool,
          authority,
          gateway: mediaGateway,
          drawers: drawers && { ...DRAWER_SQL, leaseForTicket: drawers.leaseForTicket },
          fileKeys,
          log: console.warn,
        }
      : null,
  );
  const publisherPresets = catalogPublisherPresets.buildPublisherPresets(authority ? { pool, authority } : null);
  const publishPermits = catalogPublishPermits.buildPublishPermits(
    authority ? { pool, authority, resolveAccess: accessRuntime.catalogAccess } : null,
  );
  // La sesión del bot y el vínculo con la clave temporal del navegador: los mismos para dueños (TRANSPORT) y visitantes (VISITOR).
  const sessionSource = ({ botId, sessionId }) => getCatalogTelegramTransport().catalogDirectSession({ botId, sessionId });
  const bindBuilder = (session, metadata) => require('./productive-temp-auth-boundary').transformSession(session, metadata);
  const direct = catalogDirect.buildCatalogDirect(
    drawers && operations
      ? {
          pool,
          authority,
          operations,
          drawers,
          resolveProjectAccess: accessRuntime.projectAccess,
          sessionSource,
          bindBuilder,
          log: console.warn,
        }
      : null,
  );
  // Los visitantes sin cuenta de un pack o enlace arriendan bots VISITOR (solo leen los cajones); solo con puertas y Direct B.
  const visitorDirect =
    catalogConfig.doorsEnabled && drawers
      ? createVisitorDirect({
          drawers: createDrawers({ pool, principal: 'VISITOR', log: console.warn }),
          sessionSource,
          bindBuilder,
          log: console.warn,
        })
      : null;
  // Puertas de acceso compartido y packs y enlaces: solo con BEATGALER_DOORS_ENABLED; si no, null y sus rutas responden 404.
  const doors = require('./catalog/shared-media').buildDoors({
    catalogConfig,
    enabled: catalogConfig.doorsEnabled,
    pool,
    authority,
    fileKeys,
    keyring,
    resolveAccess: accessRuntime.catalogAccess,
    visitorDirect,
    ownerNameOf,
    log: console.warn,
  });
  // Amigos, Inbox, Send to friend (con las puertas) y copias guardadas (BEATGALER_SOCIAL_ENABLED, que exige las puertas); si no, null: /social/v1 y
  // POST /copies responden 404. El catálogo no importa social/: guardar una copia recibe aquí el Inbox para avisar al autor.
  const social =
    catalogConfig.socialEnabled && authority
      ? require('./social/routes').buildSocial({
          pool,
          profiles: require('./catalog/social-profiles'),
          ...(doors?.doorStore && { doorStore: doors.doorStore }),
        })
      : null;
  const copies = social
    ? require('./catalog/saved-copies').createSavedCopies({
        pool,
        authority,
        catalogConfig,
        fileKeys,
        resolveAccess: accessRuntime.catalogAccess,
        inbox: social.inbox,
      })
    : null;
  const stopInboxSweep = social
    ? require('./social/inbox-sweep').startInboxSweep({
        inbox: social.inbox,
        log: (event, fields) => console.warn(`[social] ${event} ${JSON.stringify(fields)}`),
      })
    : null;
  // La foto de perfil por capas (BEATGALER_LOOKS_ENABLED, con PostgreSQL); si no, null y /looks/v1 responde 404. Con el Inbox
  // avisa de las piezas desbloqueadas (0113); sin él, la pantalla de desbloqueo de la Web basta.
  const looks =
    catalogConfig.looksEnabled && authority
      ? require('./looks/routes').buildLooks({
          pool,
          store: require('./auth-durable-abuse-controls').createDurableRateLimitStore(pool),
          inbox: social ? social.inbox : null,
        })
      : null;
  // El lado público: la foto del dueño en su página y, con la bandera, nada público sin «Create profile».
  const publicSide = assemblePublicSide({
    pool,
    authority,
    doors,
    queries,
    lookGate: looks ? require('./looks/public-gate').lookGateOf(catalogConfig) : null,
    looks: looks
      ? Object.freeze({ looksInTx: require('./looks/looks').looksInTx, hasInTx: require('./looks/public-gate').hasLookProfileInTx })
      : null,
    planTagOf: (userId) => accessRuntime.publicPlanTag(pool, userId),
    store: Boolean(catalogConfig.storeEnabled && authority),
  });
  // La tienda de beats (BEATGALER_STORE_ENABLED, con las puertas); si no, null y sus rutas responden 404.
  const store =
    catalogConfig.storeEnabled && authority && doors
      ? require('./store').buildStoreServices({
          pool,
          authority,
          keyring,
          fileKeys,
          env,
          webOrigin: require('./billing-web-checkout-runtime').callbackOrigin(env),
          sharePublic: doors.sharePublic ?? null,
          inbox: social ? social.inbox : null,
          sendMail,
          log: console.warn,
        })
      : null;
  const { history, cowork } = assembleOla6({ pool, authority, catalogConfig, fileKeys, keyring, queries, doors, social });
  // La pertenencia de los bots a los cajones la mantiene el monitor (MASTER, fuera de toda petición); el Cloud solo lee SQL.
  const monitorLog = (event, fields) => console.warn(`[catalog] ${event} ${JSON.stringify(fields)}`);
  const stopMembershipMonitor = drawers
    ? require('./drawer-operator').startMembershipMonitor({
        operator: membershipMonitorOperator({ pool, log: monitorLog }),
        log: monitorLog,
      })
    : null;

  // Precalentamiento en segundo plano, sin bloquear el arranque ni /readyz. Después, los bots VISITOR (con la misma bandera; 0
  // apaga los dos), para que ningún visitante pague el login del bot.
  if (direct && maxBots > 0) {
    const timer = setTimeout(() => {
      direct
        .prewarm({ maxBots })
        .catch(() => {})
        .then(() => visitorDirect?.prewarm())
        .catch(() => {});
    }, 3000);
    if (typeof timer.unref === 'function') timer.unref();
  }
  const on = (service) => (service ? 'on' : 'off');
  const mounted = [
    `native=${authority ? 'enabled' : 'not-mounted'}`,
    `cursor-keys=${queries ? queries.keySource : 'n/a'}`,
    `gateway=${mediaGateway ? 'bot-router(lazy)' : 'none'}`,
    `journal=${journalDir ? 'file' : 'none'}`,
    `drawers=${on(drawers)}`,
    `doors=${on(doors)}`,
    `share=${on(doors?.sharePublic)}`,
    `social=${on(social)}`,
    `history=${on(history)}`,
    `cowork=${on(cowork)}`,
    `looks=${on(looks)}`,
    ...(store ? [`store=${store.paymentsConfigured ? 'on' : 'no-payments'}`] : []),
  ];
  console.log(`[catalog] ${mounted.join(' ')}`);
  return {
    authority,
    queries,
    commands,
    operations,
    playback,
    media,
    purge,
    prefixPacks,
    publisherPresets,
    publishPermits,
    direct,
    drawers,
    doors,
    publicSide,
    social,
    copies,
    history,
    cowork,
    stopMembershipMonitor,
    stopInboxSweep,
    looks,
    store,
  };
}

// The worker never migrates, never reads or decrypts accounts. catalog-worker.js checks the authority, the exact
// schema and the live Cloud before calling this; here only the catalog is assembled. No keyring (fileKeys null).
async function assembleWorkerCatalog({ ctx, env }) {
  const { pool, config: catalogConfig } = ctx;
  const authority = createCatalogAuthority({ pool });
  await authority.availability();
  accessRuntime.configure({ pool });
  const config = { pool, authority };
  const { queries, commands, operations } = configureCatalogServices(config, catalogConfig, null);
  const gatewayRuntime = catalogGateway.gatewayFromEnv({ pool, env, catalogConfig, log: console });
  const mediaGateway = gatewayRuntime ? gatewayRuntime.gateway : null;
  const purge = configurePurge(config, mediaGateway, catalogConfig.journalDir);
  const { createCatalogWorker } = require('./catalog/worker');
  const worker = createCatalogWorker({
    pool,
    operations,
    queries,
    commands,
    transport: mediaGateway,
    purge,
    log: (...args) => console.warn(...args),
    options: { pollMs: catalogConfig.workerPollMs },
  });
  return { worker, gatewayRuntime, mediaGateway };
}

module.exports = { assembleServerCatalog, assembleWorkerCatalog, assemblePublicSide, assembleOla6 };
