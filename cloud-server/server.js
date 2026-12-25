"use strict";

require('dotenv').config({ quiet: true });
const { setTimeout: delay } = require('node:timers/promises');
const { getRuntimeEnv, serverEnv } = require('./runtime-env');
const express = require("express");
const { prepareCloudBoot, prepareCloudCatalog } = require("./cloud-boot");
const { createGuardContext } = require("./account-route-guards");
const { assertProductionStateDir } = require("./state-dir");
const { installHttpContainment } = require("./http-containment");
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
const { proveAccountOAuthCookie } = require("./account-oauth-routes");
const { createAccountComposition, publicRegistrationOpen } = require("./cloud-account-composition");
const { createCloudStorage } = require("./cloud-storage-composition");
const accessRuntime = require("./access-runtime");
const webBillingRuntime = require("./billing-web-runtime");
const webCheckoutRuntime = require("./billing-web-checkout-runtime");
const webPortalRuntime = require("./billing-web-portal-runtime");
const webhookRuntime = require("./billing-webhook-runtime");
const lifecycleRuntime = require("./billing-lifecycle-runtime");
const { createPurchaseReporter } = require("./billing-purchase-analytics");
const reconciliationRuntime = require("./billing-reconciliation-runtime");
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
  const env = getRuntimeEnv();
  // E5 · P10: PostgreSQL is the ONLY account authority. `json` (or PostgreSQL disabled) stops here, before any pool,
  // migration or listener exists.
  authorityBoot.assertAccountAuthorityConfig(env);
  assertProductionStateDir(env);
  const pgConfig = postgresConfig(env);
  let pool = null;
  let externalWaitPool = null;
  let catalogGatewayRuntime = null;
  let stopCatalogTimers = null;
  let moderationMail = null;
  let stopStuckWatch = null;
  let billingOff = false;
  // The server keyring, resolved once: the account authority and the catalog file keys share it.
  let keyring = null;
  let account = null;
  let closePostgres;
  let singleCloudGuard = null;
  let stopping = false;

  // cloud-authority-boot.js: exclusion → lock + epoch → schema and P7 preflight → migrate (0047) → exact schema and
  // tombstones → compose the PostgreSQL account authority. Only a test may inject the P8-A memory authority, explicitly
  // (takeAccountAuthorityBoot refuses it in production).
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
        proveH4: proveAccountOAuthCookie,
        providerRegistrationOpen: publicRegistrationOpen(env),
        alert: portAlerts.alert,
      });
    },
    // The authority is already closed (P5 empty, no new transaction) when this runs: drain HTTP and exit.
    onLost: () => {
      console.error('[control-plane] STOP-ENV CLOUD_AUTHORITY_LOCK_LOST');
      void boot.stop('CLOUD_AUTHORITY_LOCK_LOST');
    },
    log: message => console.log(message),
  });
  const identity = booted.authority;
  pool = booted.pool ?? null;
  externalWaitPool = booted.externalWaitPool ?? null;
  singleCloudGuard = booted.guard ?? null;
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
      await Promise.all([lifecycleRuntime.stop(), reconciliationRuntime.stop()]);
    } });
    boot.closePools = closePostgres;
  } else if (serverEnv.isProduction()) {
    throw new Error("Production requires the PostgreSQL account authority and its pools.");
  }
  configureRuntimeDependencies({ pool, postgresRequired: Boolean(pool) });
  accessRuntime.configure({ pool });

  // One storage lifecycle over the vaults of the authority (SQL rows only since Ola 2): A and B provision through it.
  const storage = createCloudStorage({ vaults: identity.port.vaults });
  const mailNotifier = createAccountEmailNotifier({ env });
  account = createAccountComposition({
    identity, express, env, pool, durableStore: booted.durableStore, storage,
    resolveUserPlan: accessRuntime.resolveUserPlan,
    registrationOpen: () => publicRegistrationOpen(getRuntimeEnv()),
    sesNotifier: mailNotifier,
    alert: portAlerts.alert,
  });
  installProductiveTempAuthBoundary(guardContext);
  // Direct containment of the core routes that act for an installation, on the session the resolver accepted.
  installHttpContainment(guardContext);
  prepareCloudBoot({ guards: guardContext, identity, account });

  const catalogContext = Object.freeze({ pool, config: readCatalogConfig(env), postgres: pgConfig });
  const { stopMembershipMonitor, stopInboxSweep, ...catalogServices } = await assembleServerCatalog({
    ctx: catalogContext, env, cutover: Object.freeze({ authority: 'postgres' }), keyring, ownerNameOf: identity.publicName, sendMail: typeof mailNotifier === 'function' ? mailNotifier : null,
    onGatewayConfigured: (gateway) => { catalogGatewayRuntime = gateway; },
  });
  // The drawer membership monitor and the hourly Inbox sweep stop before PostgreSQL closes (beforeClose).
  stopCatalogTimers = () => Promise.all([stopMembershipMonitor?.(), stopInboxSweep?.(), catalogServices.store?.stop()]);
  prepareCloudCatalog(catalogServices);
  // T25: INDEX retirado del runtime. PostgreSQL es la única autoridad del catálogo.
  if (pool) {
    const billing = await webBillingRuntime.configure({ env });
    console.log(`[billing] ${serverEnv.billingProviderEnvironment()} sale=${billing.ready ? 'ready' : 'unavailable'} code=${billing.failureCode || 'OK'}`);
    const checkout = webCheckoutRuntime.configure({
      pool, externalWaitPool, adapter: billing.ready ? webBillingRuntime.provider() : null, env,
    });
    console.log(`[billing] web checkout=${checkout.ready ? 'ready' : 'unavailable'} code=${checkout.failureCode || 'OK'}`);
    const portal = webPortalRuntime.configure({ pool, adapter: billing.ready ? webBillingRuntime.provider() : null, env });
    console.log(`[billing] web portal=${portal.ready ? 'ready' : 'unavailable'} code=${portal.failureCode || 'OK'}`);
    const webhook = webhookRuntime.configure({
      pool, externalWaitPool, adapter: billing.ready ? webBillingRuntime.provider() : null, env,
    });
    console.log(`[billing] webhook inbox=${webhook.ready ? 'ready' : 'unavailable'} code=${webhook.failureCode || 'OK'}`);
    const purchaseReporter = createPurchaseReporter({
      enabled: env.BEATGALER_DEPLOYMENT_ENV === 'production',
      onError: (code) => console.error(`[billing] purchase analytics code=${code}`),
    });
    const lifecycle = lifecycleRuntime.configure({
      pool,
      adapter: billing.ready && webhook.ready ? webBillingRuntime.provider() : null,
      inbox: webhook.ready ? webhookRuntime.current() : null,
      onError: (area, code) => console.error(`[billing] lifecycle ${area} code=${code}`),
      onProcessed: (event) => { void purchaseReporter.report(event); },
    });
    console.log(`[billing] lifecycle=${lifecycle.ready ? 'ready' : 'unavailable'} code=${lifecycle.failureCode || 'OK'}`);
    const reconciliation = reconciliationRuntime.configure({
      pool, externalWaitPool, authority: 'postgres',
      adapter: billing.ready ? webBillingRuntime.provider() : null,
      onError: () => operationsRuntime.recordCondition('billing_reconciliation_exception'),
      onBacklog: () => operationsRuntime.recordCondition('queue_backlog'),
    });
    console.log(`[billing] reconciliation=${reconciliation.ready ? 'ready' : 'unavailable'} code=${reconciliation.failureCode || 'OK'}`);
    if (!billing.ready || !checkout.ready || !portal.ready || !webhook.ready || !lifecycle.ready || !reconciliation.ready) {
      operationsRuntime.recordCondition('provider_failure');
      billingOff = serverEnv.isProduction();
    }
  }
  console.log(`[control-plane] authority=postgres accounts=${pool ? 'postgres' : 'injected-test'} email-delivery=${account.deliveryConfigured ? 'ses' : 'disabled'} direct-capabilities=${pool ? 'postgres' : 'injected-test'}`);

  singleCloudGuard?.assertHeld();
  if (singleCloudGuard && stopping) return;
  boot.serving = true;
  // Keep this literal require: regression tooling verifies contained core boot order.
  const { listenCloudServer } = require("./server-core");
  listenCloudServer();

  lifecycleRuntime.start();
  reconciliationRuntime.start();
  // B: the mail worker starts once writes are admitted, and stops before PostgreSQL closes (beforeClose).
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
