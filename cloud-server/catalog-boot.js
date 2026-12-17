'use strict';

const { createCatalogRouter } = require('./catalog/routes');
const { createSocialRouter } = require('./social/routes');
const { actorOf } = require('./identity-authority');

// `catalog` ({ services }) comes from the boot context (cloud-boot); absent => empty router (503).
// The actor is the session that session-security resolved (identity-authority.actorOf); no other source is accepted.
// Ola 5: /social/v1 uses the same services and session; without `services.social` it answers 404.
function mountCatalog(app, authenticate, catalog) {
  const getActor = req => actorOf(req);
  app.use(createCatalogRouter({ ...catalog?.services, authenticate, getActor, log: console.warn }));
  app.use(createSocialRouter({ social: catalog?.services?.social ?? null, authenticate, getActor, log: console.warn }));
}

module.exports = { mountCatalog };
