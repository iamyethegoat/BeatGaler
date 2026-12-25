// BeatGaler Cloud — backend/control plane.
//
// The long-lived bot/manager/MASTER secrets live only here. Clients never receive a bot token: the browser gets a
// temporary credential bound to the bot key, and file bytes travel browser <-> storage directly, never through here.
//
// Loaded once, by server.js, after it prepared the boot (cloud-boot.js). It composes nothing: it only mounts, from top to
// bottom, in the order that tests/server-mount-order.test.cjs fixes.

const express = require("express");
const { createPlanMeHandler } = require("./access-consumer-handlers");
const accessRuntime = require("./access-runtime");
const { mountAccountModules } = require("./account-modules-mount");
const { mountAccountRouteGuards } = require("./account-route-guards");
const { mountBetaRoutes } = require("./beta-testers");
const { createCheckoutHandlers } = require("./billing-web-checkout-route");
const webCheckoutRuntime = require("./billing-web-checkout-runtime");
const { createPortalHandlers } = require("./billing-web-portal-route");
const webPortalRuntime = require("./billing-web-portal-runtime");
const webBillingRuntime = require("./billing-web-runtime");
const { installPolarWebhookRoute } = require("./billing-webhook-route");
const webhookRuntime = require("./billing-webhook-runtime");
const { mountCatalog, mountShare } = require("./catalog-boot");
const { takeCloudBoot } = require("./cloud-boot");
const { requestErrors, requestLog } = require("./http-request-log");
const { actorOf } = require("./identity-authority");
const { createImageImportHandler } = require("./internet-image-import");
const { listenWithRuntime } = require("./runtime-operability");
const { requestSession } = require("./session-authority");
const { createWebCors } = require("./web-cors");

const PORT = process.env.PORT || 4000;
const { guards, identity, account, catalog } = takeCloudBoot();
const { isAllowedOrigin, webCors } = createWebCors(process.env);

// The user of the request: only the session the resolver accepted names it. Nothing else of the account is kept here.
function sessionUser(req) {
  const session = requestSession(req);
  return session ? { id: String(session.userId) } : null;
}

// The browser may REQUEST an operation, but only the backend decides whether the signed-in account may access its data.
function authenticatedUser(req, res) {
  const user = sessionUser(req);
  if (!user) {
    res.status(401).json({ error: "Session expired. Sign in again." });
    return null;
  }
  return user;
}

const app = express();
// 1. Health routes and security headers: the first app.use installs them (account-route-guards.js).
mountAccountRouteGuards(app, undefined, guards);

// 2. Every request: CORS (the session part first, because it completes the headers the next one writes), ID and log.
app.use(account.security.cors);
app.use(requestLog);
app.use(webCors);

// 3. Without a session: public shares, and the Polar webhook, signed over its raw body.
mountShare(app, catalog, { isAllowedOrigin });
installPolarWebhookRoute(app, express, { currentInbox: webhookRuntime.current });

// 4. Accounts. Each route runs its own chain (IP quota → fields → session → CSRF → bounded parser → body → target quota →
// command), so they go before the session resolver and the parser of everything else.
mountAccountModules(app, { identity, modules: account.modules });

// 5. From here on, one session resolver (one authority read per request with a credential) and one JSON parser. The
// ticket of the prefix pack carries one metadata entry per beat (never audio bytes), so it has a limit of its own.
app.use(account.security.requestMiddleware);
app.use("/catalog/v1/prefix-packs/main", express.json({ limit: "6mb" }));
app.use(express.json({ limit: "256kb" }));

// 6. Catalog, social, looks and store. Without a configured authority they answer 503 (CATALOG_UNAVAILABLE).
mountCatalog(app, (req, res) => authenticatedUser(req, res), catalog);

// 7. Plans and billing.
app.get("/plans/catalog", (_req, res) => {
  const checkoutReady = webCheckoutRuntime.status().ready;
  const plans = webBillingRuntime.planCatalog();
  res.json({ ok: true, plans: plans.map(plan => ({ ...plan, checkout_available: plan.checkout_available && checkoutReady })) });
});
// /billing/beta/*: redeeming a beta link, and the owner's links (the plan tells the Web who the owner is).
const beta = mountBetaRoutes(app, { getUser: sessionUser, service: accessRuntime.beta });
app.get("/plans/me", createPlanMeHandler({ getUser: sessionUser, resolveUserPlan: beta.planOf(accessRuntime.resolveUserPlan) }));
const checkout = createCheckoutHandlers({ getUser: sessionUser, getActor: actorOf, currentCheckout: webCheckoutRuntime.current });
app.post("/billing/checkout", checkout.create);
const portal = createPortalHandlers({ getUser: sessionUser, getActor: actorOf, currentPortal: webPortalRuntime.current });
app.get("/billing/portal/availability", portal.availability);
app.post("/billing/portal", portal.create);

// 8. Covers from the internet.
app.post("/image/fetch", createImageImportHandler({ getUser: sessionUser }));

// 9. Last: the answer to an unexpected error.
app.use(requestErrors);

// 001BeatGaler has no runtime connection here: it is only the manager credential of the managed bots
// (direct-transport-control.js).
console.log("[manager] 001BeatGaler manager-only: no polling, no commands, no vault membership, no data plane");

exports.listenCloudServer = () => listenWithRuntime(app, guards.entries.runtime, PORT, "0.0.0.0", () => {
  console.log(`BeatGaler Cloud API escuchando en http://0.0.0.0:${PORT}`);
  console.log(`Transport: Telegram Direct MTProto (MASTER + managed bot pool)`);
});
