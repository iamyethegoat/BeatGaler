'use strict';

// Route-registration wrappers that still guard the core (non-account) routes. The account routes of A and B are no
// longer wrapped here: they are mounted explicitly, with their own guard chains, by cloud-account-composition.js
// (E5 · P10, unión 2). The session resolver is mounted explicitly too (server-core), after those routers.
const { wrapRuntimeUse } = require('./runtime-operability');
const { wrapSecurityHeadersUse } = require('./security-headers');
const { wrapLegacyMediaUploadPost } = require('./legacy-media-upload-disable');
const { wrapHttpContainmentPost, wrapHttpContainmentGet } = require('./http-containment');
const { createAccountRouteGuards } = require('./account-request-adapter');

// Each guard delegates to the entries installed before it, ending at the original Express method.
const ROUTE_GUARD_TABLE = Object.freeze([
  { id: 'runtime-operability', method: 'use', wrap: wrapRuntimeUse },
  { id: 'security-headers', method: 'use', wrap: wrapSecurityHeadersUse },
  { id: 'legacy-media-upload-disable', method: 'post', wrap: wrapLegacyMediaUploadPost },
  { id: 'http-containment', method: 'post', wrap: wrapHttpContainmentPost },
  { id: 'http-containment', method: 'get', wrap: wrapHttpContainmentGet },
]);

// Per-instance guard state: install* write entries, wraps read them lazily at registration time.
function createGuardContext() {
  return { entries: {}, state: new WeakMap() };
}

function mountAccountRouteGuards(app, table = ROUTE_GUARD_TABLE, ctx) {
  const methods = new Map();
  for (const { method, wrap } of table) {
    const previous = methods.get(method) || app[method];
    methods.set(method, function guardedRouteRegistration(routePathOrHandlers, ...handlers) {
      return wrap.call({ app: this, next: previous.bind(this), ctx }, routePathOrHandlers, handlers);
    });
  }
  for (const [method, register] of methods) app[method] = register;
}

module.exports = { ROUTE_GUARD_TABLE, createAccountRouteGuards, createGuardContext, mountAccountRouteGuards };
