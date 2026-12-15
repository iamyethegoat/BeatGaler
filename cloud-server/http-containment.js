"use strict";

const { requestSession } = require("./session-authority");

// X80-C U2: Direct containment of the core routes that act for an installation. The session resolved by P9-B (`resolve`
// excludes tombstones and provisionals) and its installation link decide, and that installation replaces the one in the
// body. Sign-in, session, logout, disconnect and OAuth routes own their installation checks (A/B routers on P9-B). The
// legacy upload, library and topic routes are not registered any more (T25): Express answers them as unknown routes.
const INSTALLATION_ROUTES = {
  post: new Set(["/events/ticket", "/telegram/connect/start"]),
  get: new Set(["/telegram/connect/status"]),
};

function sendJson(res, status, error) {
  return res.status(status).json({ error });
}

function installationOwner(req, res, next) {
  const session = requestSession(req);
  if (!session) return sendJson(res, 401, "Session expired. Sign in again.");
  const { installation_id: installationId, installation_linked_at: linkedAt } = session.record;
  if (!installationId) return sendJson(res, 403, "This session is not bound to an authorized BeatGaler installation. Sign in again.");
  if (!linkedAt) return sendJson(res, 403, "This installation is not authorized for the signed-in account.");
  req.body = req.body || {};
  req.body.beatgalerUserId = installationId;
  next();
}

function installHttpContainment(ctx) {
  if (ctx?.entries) ctx.entries.httpContainment ||= { installed: true };
}

function wrapFor(method) {
  return function wrapHttpContainment(routePath, handlers) {
    const { next, ctx } = this;
    if (ctx?.entries.httpContainment && INSTALLATION_ROUTES[method].has(routePath)) {
      return next(routePath, installationOwner, ...handlers);
    }
    return next(routePath, ...handlers);
  };
}

const wrapHttpContainmentPost = wrapFor("post");
const wrapHttpContainmentGet = wrapFor("get");

module.exports = { installationOwner, installHttpContainment, wrapHttpContainmentPost, wrapHttpContainmentGet };
