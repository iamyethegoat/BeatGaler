'use strict';

require('dotenv').config({ quiet: true });
const { createWebBillingRuntime } = require('../billing-web-runtime');

async function main() {
  const runtime = createWebBillingRuntime({ env: process.env });
  const result = await runtime.initialize();
  if (!result.ready) {
    console.error(`[web-billing-preflight] FAIL ${result.failureCode}`);
    process.exitCode = 1;
    return;
  }
  // Every offer on sale was checked against Polar by initialize(): the monthly ones always, a yearly one where it is configured.
  const offers = runtime.planCatalog().flatMap(plan => plan.prices.map(price => price.offer_id));
  console.log(`[web-billing-preflight] PASS ${runtime.provider().environment} ${offers.join(' ')}`);
}

main().catch(() => {
  console.error('[web-billing-preflight] FAIL WEB_BILLING_UNAVAILABLE');
  process.exitCode = 1;
});
