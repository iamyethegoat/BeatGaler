"use strict";

require('dotenv').config({ quiet: true });
const { setTimeout: delay } = require('node:timers/promises');
const { getRuntimeEnv, serverEnv } = require('./runtime-env');
const express = require("express");
const { prepareCloudBoot, prepareCloudCatalog } = require("./cloud-boot");
const { createGuardContext } = require("./account-route-guards");
const { assertProductionStateDir } = require("./state-dir");
const { resolveSecretEnvelopeKeyring } = require("./secret-envelope-provider");
const { createAccountEmailNotifier } = require("./account-email-provider");
const { createModerationMail } = require("./moderation-mail");
const { createStuckWatch } = require("./stuck-watch");
const { installProductiveTempAuthBoundary } = require("./productive-temp-auth-boundary");
const { installSecurityHeaders } = require("./security-headers");
const { postgresConfig } = require("./postgres-runtime-config");
const { openPostgresPools, installPostgresShutdown } = require("./postgres-bootstrap");
const { acquireSingleCloudGuard } = require("./single-cloud-guard");
const authorityBoot = require("./cloud-authority-boot");
const { createIdentityAuthority, signupPepperFrom } = require("./identity-authority");
const { createPortAlerts } = require("./identity-port-alerts");
const { createAccountComposition, publicRegistrationOpen } = require("./cloud-account-composition");
const { createCloudStorage } = require("./cloud-storage-composition");
const accessRuntime = require("./access-runtime");
const cloudBilling = require("./cloud-billing-boot");
const { installRuntimeOperability, configureRuntimeDependencies } = require("./runtime-operability");
const { operationsRuntime } = require('./operations-runtime');
const { recordError } = require('./error-log');
const { installProcessGuards } = require('./process-guards');

const { assembleServerCatalog } = require("./catalog-assembly");
const { readCatalogConfig } = require("./catalog/config");

const guardContext = createGuardContext();
installRuntimeOperability(guardContext, { env: getRuntimeEnv() });
installSecurityHeaders(guardContext);

async function start(boot) {
  // 1. Configuration. PostgreSQL is the ONLY account authority: without DATABASE_URL it stops here, before any pool,
  // migration or listener exists.
  const env = getRuntimeEnv();
  authorityBoot.assertAccountAuthorityConfig(env);
  assertProductionStateDir(env);
  const pgConfig = postgresConfig(env);
  // Everything that starts below and that the shutdown must stop.
  let catalogGatewayRuntime = null;
  let stopCatalogTimers = null;
  let moderationMail = null;
  let stopStuckWatch = null;
  let billingOff = false;
  // The server keyring, resolved once: the account authority and the catalog file keys share it.
  let keyring = null;
  let account = null;
  let closePostgres;
  let stopping = false;

  const runtime = guardContext.entries.runtime;
  // Any stop that is not a signal: drain HTTP, close PostgreSQL and exit with code 1.
  boot.stop = reason => {
    process.exitCode = 1;
    if (runtime.shutdown) runtime.shutdown(reason);
    // Durante el arranque todavía no existe un servidor HTTP que pueda drenar.
    else setTimeout(() => process.exit(1), runtime.config.shutdownGraceMs + 5000).unref();
    return closePostgres?.();
  };
  const portAlerts = createPortAlerts({ sink: event => console.error(`[identity] ${JSON.stringify(event)}`) });

  // 2. The account authority. cloud-authority-boot.js: exclusion → lock + epoch → schema → migrate → exact schema and
  // tombstones → compose. Only a test may inject the memory authority, explicitly (refused in production).
  const bootAuthority = authorityBoot.takeAccountAuthorityBoot(env);
  const booted = await bootAuthority({
    env,
    openPools: () => openPostgresPools({ env }),
    acquireGuard: ({ onLost }) => acquireSingleCloudGuard(pgConfig, { onLost }),
    migrate: async (migrationPool, migrations) => {
      try {
        return await require("./postgres-migrations").applyMigrations(migrationPool, migrations);
      } catch (error) {
        operationsRuntime.recordCondition('migration_failure');
        throw error;
      }
    },
    compose: async ({ pool: authorityPool, epoch }) => {
      keyring = await resolveSecretEnvelopeKeyring(env);
      return createIdentityAuthority({
        pool: authorityPool, epoch, keyring,
        signupPepper: signupPepperFrom(env),
        providerRegistrationOpen: publicRegistrationOpen(env),
        alert: portAlerts.alert,
      });
    },
    // The authority is already closed (no OAuth flow, no new transaction) when this runs: drain HTTP and exit.
    onLost: () => {
      console.error('[control-plane] STOP-ENV CLOUD_AUTHORITY_LOCK_LOST');
      void boot.stop('CLOUD_AUTHORITY_LOCK_LOST');
    },
  });
  const identity = booted.authority;
  const pool = booted.pool ?? null;
  const externalWaitPool = booted.externalWaitPool ?? null;
  const singleCloudGuard = booted.guard ?? null;

  // 3. Its orderly shutdown, before anything else can start.
  if (pool) {
    if (!externalWaitPool || externalWaitPool === pool) throw new Error("Distinct PostgreSQL external wait pool is required.");
    closePostgres = installPostgresShutdown(pool, process, { externalWaitPool, beforeClose: async () => {
      stopping = true;
      // The mail in flight reports to the authority: it ends first (5 s at most), or a sent mail would go out again.
      await Promise.race([account?.stopWorker(), delay(5000, null, { ref: false })]);
      identity?.close('SHUTDOWN');
      await stopStuckWatch?.();
      await moderationMail?.stop();
      await stopCatalogTimers?.();
      await catalogGatewayRuntime?.close?.();
      await cloudBilling.stop();
    } });
    boot.closePools = closePostgres;
  } else if (serverEnv.isProduction()) {
    throw new Error("Production requires the PostgreSQL account authority and its pools.");
  }

  // 4. Access and the account routes. One storage lifecycle over the vaults of the authority (SQL rows only).
  configureRuntimeDependencies({ pool, postgresRequired: Boolean(pool) });
  accessRuntime.configure({ pool });
  const storage = createCloudStorage({ vaults: identity.port.vaults });
  const mailNotifier = createAccountEmailNotifier({ env });
  account = createAccountComposition({
    identity, express, env, pool, durableStore: booted.durableStore, storage,
    resolveUserPlan: accessRuntime.resolveUserPlan,
    registrationOpen: () => publicRegistrationOpen(getRuntimeEnv()),
    sesNotifier: mailNotifier,
    alert: portAlerts.alert,
  });

  // 5. The handoff to server-core.
  installProductiveTempAuthBoundary(guardContext);
  prepareCloudBoot({ guards: guardContext, identity, account });

  // 6. The catalog, over PostgreSQL alone.
  const catalogContext = Object.freeze({ pool, config: readCatalogConfig(env), postgres: pgConfig });
  const { stopMembershipMonitor, stopInboxSweep, ...catalogServices } = await assembleServerCatalog({
    ctx: catalogContext, env, keyring, ownerNameOf: identity.publicName,
    sendMail: typeof mailNotifier === 'function' ? mailNotifier : null,
    onGatewayConfigured: (gateway) => { catalogGatewayRuntime = gateway; },
  });
  // The drawer membership monitor and the hourly Inbox sweep stop before PostgreSQL closes (beforeClose).
  stopCatalogTimers = () => Promise.all([stopMembershipMonitor?.(), stopInboxSweep?.(), catalogServices.store?.stop()]);
  prepareCloudCatalog(catalogServices);

  // 7. Billing, only over PostgreSQL. Off in production, the stuck watch warns about it.
  if (pool) {
    const { allReady } = await cloudBilling.configure({ pool, externalWaitPool, env });
    billingOff = !allReady && serverEnv.isProduction();
  }
  const source = pool ? 'postgres' : 'injected-test';
  console.log(`[control-plane] authority=postgres accounts=${source} ` +
    `email-delivery=${account.deliveryConfigured ? 'ses' : 'disabled'} direct-capabilities=${source}`);

  // 8. Mount and listen, only while this process still holds the lock.
  singleCloudGuard?.assertHeld();
  if (singleCloudGuard && stopping) return;
  boot.serving = true;
  // Keep this literal require: regression tooling verifies contained core boot order.
  const { listenCloudServer } = require("./server-core");
  listenCloudServer();

  // 9. The workers, once writes are admitted. All stop before PostgreSQL closes (beforeClose).
  cloudBilling.start();
  account.startWorker();
  // Moderation notices (reports, decisions, appeals) and the alerts of the stuck watch leave through the same mail notifier.
  if (pool && typeof mailNotifier === 'function') {
    moderationMail = createModerationMail({ pool, send: mailNotifier, alertTo: catalogContext.config.moderationAlertTo }).start();
  }
  if (pool) stopStuckWatch = createStuckWatch({ pool, billingOff: () => billingOff }).start();
}

const boot = { serving: false, closePools: null, stop: () => process.exit(1) };
if (require.main === module) installProcessGuards({ stop: reason => boot.stop(reason) });
start(boot).catch(async (error) => {
  recordError('startup', error);
  console.error("[control-plane] startup failed; cloud-server will not start:", error?.message || String(error));
  process.exitCode = 1;
  // Until the core may answer requests, a failed start closes its pools; afterwards it stops like any running Cloud.
  if (boot.serving) await boot.stop('STARTUP_FAILED');
  else await boot.closePools?.().catch(() => {});
});
