'use strict';
// Ola 5 · S4 — HTTP of friends and the Inbox: /social/v1 (ADR-0008, §2.5; contract in social/api-manifest.json).
// Glue only: the session the resolver accepted (cookie + CSRF, like every catalog route), delegation to graph/inbox and stable errors.
//  - BEATGALER_SOCIAL_ENABLED off (it also needs the doors and PostgreSQL) → every route answers 404 NOT_FOUND.
//  - Cache-Control: no-store; every error is {error, code, detail}; 429 RATE_LIMITED carries Retry-After (seconds).
//  - The commands whose retry could repeat a visible effect (a request and its answers) need Idempotency-Key (without it, 428); the
//    others are idempotent by nature.
//  - GET /inbox/summary is the poll (§2.8): its ETag covers everything it shows, so If-None-Match answers 304 while nothing changed.
//  - Actor ids become public cards [interfaz Ola 4] here; notices whose actor the viewer may not see (a block either way, an account
//    that is gone) are left out, and grouped actors are filtered the same way.

const express = require('express');
const { CatalogAuthorityError } = require('../catalog/authority');
const { CatalogQueryError, inputInvalid } = require('../catalog/cursor');
const { createSocialGraph, lockUsers, areFriends } = require('./graph');
const { createInbox } = require('./inbox');
const { createSocialLimits, SOCIAL_LIMITS } = require('./limits');
const { noticeActions } = require('./notification-kinds');
const { recordError } = require('../error-log');

const SOCIAL_PREFIX = '/social/v1';

// The services behind /social/v1. profiles: [interfaz Ola 4] loadUserCards/searchDiscoverable; null = username without a photo.
function buildSocial({ pool, doorStore = null, profiles = null }) {
  const inbox = createInbox({ pool });
  const limits = createSocialLimits({ pool });
  const send = doorStore && require('../catalog/inbox-send').createInboxSend({ doorStore, inbox, limits, areFriends, lockUsers, recipientsPerSend: SOCIAL_LIMITS.recipientsPerSend });
  return Object.freeze({ inbox, send, graph: createSocialGraph({ pool, inbox, limits, profiles }) });
}

function respondError(res, error) {
  if (!(error instanceof CatalogAuthorityError)) return res.status(500).json({ error: 'social request failed', code: 'SOCIAL_INTERNAL_ERROR', detail: {} });
  const retryMs = Number(error.detail?.retryAfterMs);
  if (error.status === 429 && retryMs > 0) res.setHeader('Retry-After', String(Math.ceil(retryMs / 1000)));
  return res.status(error.status).json({ error: error.message, code: error.code, detail: error.detail || {} });
}

// One optional query value: absent → undefined (the service default applies); repeated → 400.
function query(req, name) {
  const value = req.query[name];
  if (value !== undefined && typeof value !== 'string') throw inputInvalid(name.toUpperCase());
  return value;
}
function queryLimit(req) {
  const value = query(req, 'limit');
  return value === undefined ? undefined : /^[0-9]{1,4}$/.test(value) ? Number(value) : NaN; // NaN → the service answers 400
}
function idempotencyKey(req) {
  const key = req.get('idempotency-key');
  if (!key) throw new CatalogQueryError('PRECONDITION_REQUIRED', 428, 'Idempotency-Key header is required', { missing: ['Idempotency-Key'] });
  return key;
}
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const noContent = { status: 204 };

// Notification = {seq, kind, actor, count, unread, createdAt, updatedAt, subject, actions}; null when its actor is not visible.
function presentNotice({ actorUserId, subject, ...notice }, cards) {
  if (actorUserId !== null && !cards.has(actorUserId)) return null;
  // Old received notices can contain retired fields. Only expose the current subject.
  const { actorIds, ...fields } = subject;
  const { ownerId, doorId, beats, beatCount } = fields;
  const shown = notice.kind === 'BEAT_RECEIVED' ? { ownerId, doorId, beats, beatCount } : fields;
  if (Array.isArray(actorIds)) shown.actors = actorIds.filter((id) => cards.has(id)).map((id) => cards.get(id));
  return { ...notice, actor: actorUserId === null ? null : cards.get(actorUserId), subject: shown, actions: noticeActions(notice.kind) };
}

// [method, path under /social/v1, (req, res, userId) → {status?, body?}]. The manifest lists exactly these.
function socialRoutes({ graph, inbox }) {
  return [
    ['get', '/inbox/summary', async (req, res, userId) => {
      const s = await inbox.summary(userId);
      const etag = `W/"v${s.version}.${s.unread}.${s.pendingRequests}"`;
      res.setHeader('ETag', etag);
      return req.get('if-none-match') === etag ? { status: 304 } : { body: s };
    }],
    ['get', '/inbox', async (req, _res, userId) => {
      const page = await inbox.list(userId, { before: query(req, 'before'), limit: queryLimit(req) });
      const actors = page.items.flatMap((n) => [n.actorUserId, ...(Array.isArray(n.subject.actorIds) ? n.subject.actorIds : [])]).filter(Boolean);
      const cards = await graph.visibleCards(userId, actors);
      return { body: { items: page.items.map((n) => presentNotice(n, cards)).filter(Boolean), next: page.next } };
    }],
    ['post', '/inbox/read', async (req, _res, userId) => ({ body: await inbox.markRead(userId, { throughSeq: body(req).throughSeq }) })],
    ['delete', '/inbox/:seq', async (req, _res, userId) => { await inbox.dismiss(userId, req.params.seq); return noContent; }],

    ['get', '/friends', async (req, _res, userId) => ({ body: await graph.listFriends({ userId, after: query(req, 'after'), limit: queryLimit(req), q: query(req, 'q') }) })],
    ['get', '/friends/requests', async (req, _res, userId) => ({
      body: await graph.listRequests({ userId, direction: query(req, 'direction'), after: query(req, 'after'), limit: queryLimit(req) }),
    })],
    ['post', '/friends/requests', async (req, _res, userId) => {
      const r = await graph.requestFriend({ userId, idempotencyKey: idempotencyKey(req), toUserId: body(req).userId });
      return { status: r.state === 'PENDING' ? 201 : 200, body: r };
    }],
    ['post', '/friends/requests/:id/accept', async (req, _res, userId) => ({ body: await graph.acceptRequest({ userId, idempotencyKey: idempotencyKey(req), requestId: req.params.id }) })],
    ['post', '/friends/requests/:id/decline', async (req, _res, userId) => ({ body: await graph.declineRequest({ userId, idempotencyKey: idempotencyKey(req), requestId: req.params.id }) })],
    ['post', '/friends/requests/:id/cancel', async (req, _res, userId) => ({ body: await graph.cancelRequest({ userId, idempotencyKey: idempotencyKey(req), requestId: req.params.id }) })],
    ['delete', '/friends/:userId', async (req, _res, userId) => { await graph.unfriend({ userId, otherId: req.params.userId }); return noContent; }],
    ['get', '/relationship/:userId', async (req, _res, userId) => ({ body: await graph.relationship(userId, req.params.userId) })],

    ['get', '/blocks', async (_req, _res, userId) => ({ body: await graph.listBlocks({ userId }) })],
    ['post', '/blocks', async (req, _res, userId) => { await graph.block({ userId, otherId: body(req).userId }); return { body: { blocked: true } }; }],
    ['delete', '/blocks/:userId', async (req, _res, userId) => { await graph.unblock({ userId, otherId: req.params.userId }); return noContent; }],

    ['get', '/people', async (req, _res, userId) => ({
      body: await graph.people({ userId, filter: query(req, 'filter'), q: query(req, 'q'), after: query(req, 'after'), limit: queryLimit(req) }),
    })],
    ['put', '/me/status', async (req, _res, userId) => {
      const { text } = body(req);
      return { body: await graph.setStatus({ userId, text: text === undefined ? '' : text }) };
    }],
  ];
}

// social: buildSocial(...) or null (flag off). authenticate(req, res) → user | null (401 already answered); getActor(req, user) → the
// actor of the live session ({ userId, sessionHash }), as in the catalog router.
function createSocialRouter({ social = null, authenticate, getActor } = {}) {
  if (typeof authenticate !== 'function' || typeof getActor !== 'function') throw new Error('createSocialRouter requires authenticate and getActor');
  const router = express.Router();
  router.use(SOCIAL_PREFIX, (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  if (!social) {
    router.use(SOCIAL_PREFIX, (_req, res) => res.status(404).json({ error: 'not found', code: 'NOT_FOUND', detail: {} }));
    return router;
  }
  const handle = (fn) => async (req, res) => {
    const user = authenticate(req, res);
    if (!user) return;
    const actor = getActor(req, user);
    if (!actor || actor.userId !== String(user.id) || !/^[0-9a-f]{64}$/.test(String(actor.sessionHash))) {
      return res.status(401).json({ error: 'Session expired. Sign in again.', code: 'UNAUTHENTICATED' });
    }
    try {
      const { status = 200, body: payload } = await fn(req, res, actor.userId);
      if (payload === undefined) res.status(status).end();
      else res.status(status).json(payload);
    } catch (error) {
      if (!(error instanceof CatalogAuthorityError) || error.status >= 500) recordError('social', error);
      if (!res.headersSent) respondError(res, error);
    }
  };
  for (const [method, path, fn] of socialRoutes(social)) router[method](`${SOCIAL_PREFIX}${path}`, handle(fn));
  return router;
}

module.exports = { buildSocial, createSocialRouter, socialRoutes };
