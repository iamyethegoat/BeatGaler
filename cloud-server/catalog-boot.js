'use strict';

const { createCatalogRouter } = require('./catalog/routes');
const { createShareRouter } = require('./catalog/share-routes');
const { createSocialRouter } = require('./social/routes');
const { createLooksRouter } = require('./looks/routes');
const { createStoreRouter, createStorePublicRouter } = require('./store/routes');
const { actorOf } = require('./identity-authority');

// `catalog` ({ services }) comes from the boot context (cloud-boot); absent => empty router (503).
// The actor is the session that session-security resolved (identity-authority.actorOf); no other source is accepted.
// Ola 5: /social/v1 uses the same services and session; without `services.social` it answers 404. Ola 8: /looks/v1 the same.
function mountCatalog(app, authenticate, catalog) {
  const getActor = req => actorOf(req);
  app.use(createCatalogRouter({ ...catalog?.services, authenticate, getActor, log: console.warn }));
  app.use(createSocialRouter({ social: catalog?.services?.social ?? null, authenticate, getActor, log: console.warn }));
  app.use(createLooksRouter({ looks: catalog?.services?.looks ?? null, authenticate, getActor, log: console.warn }));
  app.use(createStoreRouter({ services: catalog?.services?.store ?? null, authenticate, getActor, log: console.warn }));
}

// Ola 3: /share/v1 for visitors without an account (packs and links). Mounted BEFORE the session resolver: it reads no cookie, so an
// expired session cookie never turns a shared link into a 401, and it brings its own 16 KiB parser. Without the public share service
// (doors flag off or no Direct B) every /share/v1 request answers the same 404.
function mountShare(app, catalog, { isAllowedOrigin }) {
  app.use(createShareRouter({ sharePublic: catalog?.services?.doors?.sharePublic ?? null, isAllowedOrigin, log: console.warn }));
  // Ola 7: the public side of the store (offers, checkout without an account, the order link) and the Stripe Connect webhook.
  app.use(createStorePublicRouter({ services: catalog?.services?.store ?? null, isAllowedOrigin, log: console.warn }));
}

module.exports = { mountCatalog, mountShare };
