'use strict';

// The six pieces of billing at boot, in their order: the sale (Polar), the web checkout, the portal, the webhook inbox, the
// lifecycle worker and the reconciliation. A piece that is not ready says so and stays off; the Cloud starts without it.

const webCheckoutRuntime = require('./billing-web-checkout-runtime');
const lifecycleRuntime = require('./billing-lifecycle-runtime');
const { createPurchaseReporter } = require('./billing-purchase-analytics');
const reconciliationRuntime = require('./billing-reconciliation-runtime');
const webPortalRuntime = require('./billing-web-portal-runtime');
const webBillingRuntime = require('./billing-web-runtime');
const webhookRuntime = require('./billing-webhook-runtime');
const { operationsRuntime } = require('./operations-runtime');
const { serverEnv } = require('./runtime-env');

const report = (name, { ready, failureCode }) =>
  console.log(`[billing] ${name}=${ready ? 'ready' : 'unavailable'} code=${failureCode || 'OK'}`);

async function configure({ pool, externalWaitPool, env }) {
  const billing = await webBillingRuntime.configure({ env });
  const adapter = billing.ready ? webBillingRuntime.provider() : null;
  report(`${serverEnv.billingProviderEnvironment()} sale`, billing);
  const checkout = webCheckoutRuntime.configure({ pool, externalWaitPool, adapter, env });
  report('web checkout', checkout);
  const portal = webPortalRuntime.configure({ pool, adapter, env });
  report('web portal', portal);
  const webhook = webhookRuntime.configure({ pool, externalWaitPool, adapter, env });
  report('webhook inbox', webhook);
  const purchaseReporter = createPurchaseReporter({
    enabled: env.BEATGALER_DEPLOYMENT_ENV === 'production',
    onError: (code) => console.error(`[billing] purchase analytics code=${code}`),
  });
  const lifecycle = lifecycleRuntime.configure({
    pool,
    adapter: webhook.ready ? adapter : null,
    inbox: webhook.ready ? webhookRuntime.current() : null,
    onError: (area, code) => console.error(`[billing] lifecycle ${area} code=${code}`),
    onProcessed: (event) => { void purchaseReporter.report(event); },
  });
  report('lifecycle', lifecycle);
  const reconciliation = reconciliationRuntime.configure({
    pool, externalWaitPool, authority: 'postgres', adapter,
    onError: () => operationsRuntime.recordCondition('billing_reconciliation_exception'),
    onBacklog: () => operationsRuntime.recordCondition('queue_backlog'),
  });
  report('reconciliation', reconciliation);
  const allReady = [billing, checkout, portal, webhook, lifecycle, reconciliation].every(piece => piece.ready);
  if (!allReady) operationsRuntime.recordCondition('provider_failure');
  return { allReady };
}

function start() {
  lifecycleRuntime.start();
  reconciliationRuntime.start();
}

const stop = () => Promise.all([lifecycleRuntime.stop(), reconciliationRuntime.stop()]);

module.exports = { configure, start, stop };
