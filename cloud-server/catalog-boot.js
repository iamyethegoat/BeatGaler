'use strict';

const { createCatalogRouter } = require('./catalog/routes');
const { createShareRouter } = require('./catalog/share-routes');
const { actorOf } = require('./identity-authority');

// `catalog` ({ services }) comes from the boot context (cloud-boot); absent => empty router (503).
// The actor is the session that session-security resolved (identity-authority.actorOf); no other source is accepted.
function mountCatalog(app, authenticate, catalog) {
  app.use(createCatalogRouter({ ...catalog?.services, authenticate, getActor: req => actorOf(req), log: console.warn }));
}

// Ola 3: /share/v1 for visitors without an account (packs and links). Mounted BEFORE the session resolver: it reads no cookie, so an
// expired session cookie never turns a shared link into a 401, and it brings its own 16 KiB parser. Without the public share service
// (doors flag off or no Direct B) every /share/v1 request answers the same 404.
function mountShare(app, catalog, { isAllowedOrigin }) {
  app.use(createShareRouter({ sharePublic: catalog?.services?.doors?.sharePublic ?? null, isAllowedOrigin, log: console.warn }));
}

module.exports = { mountCatalog, mountShare };
