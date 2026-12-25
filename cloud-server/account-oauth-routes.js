'use strict';

const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { addRoute, actorWithPermit, authorityUnavailable, failure, permitBody, permitHeader,
  sendError, textInput, unavailableCodes,
} = require('./account-sensitive-http');
const { decodeProviderIdentity, pgText } = require('./identity-input');
const { sameHash, secretHash } = require('./oauth-flow-primitives');
const { recordError } = require('./error-log');

const COOKIE_PREFIX = '__Host-beatgaler_oauth_';
const FLOW_ID = /^[A-Za-z0-9_-]{43}$/;
// The page where the provider's window or tab ends, with the look of the Web's entry and nothing to load. The headers every
// answer carries allow nothing; this one also allows its own style, by hash.
const RESULT_STYLE = `:root{color-scheme:dark}
body{box-sizing:border-box;min-height:100vh;min-height:100svh;margin:0;padding:24px;display:grid;place-content:center;justify-items:center;text-align:center;background:#0b0b0b;color:rgba(255,255,255,.72);font:14px/1.5 "SF Pro Text","Segoe UI Variable Text","Segoe UI","Helvetica Neue",system-ui,sans-serif}
h2{margin:0;font-size:28px;font-weight:600;letter-spacing:-.02em;line-height:1.2;color:rgba(255,255,255,.96)}
p{max-width:300px;margin:10px 0 0}
a{margin-top:26px;padding:0 26px;border-radius:999px;background:#ececec;color:#101010;font-weight:600;line-height:48px;text-decoration:none}
a:hover{background:#fff}
a:focus-visible{outline:2px solid #fff;outline-offset:3px}`;
const RESULT_POLICY = `default-src 'none'; style-src 'sha256-${createHash('sha256').update(RESULT_STYLE).digest('base64')}'; frame-ancestors 'none'; base-uri 'none'`;
function sendResult(res, status, title, text, link) {
  res.set('Content-Security-Policy', RESULT_POLICY);
  return res.status(status).type('html').send(`<!DOCTYPE html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>${title}</title><style>${RESULT_STYLE}</style></head><body><h2>${title}</h2><p>${text}</p>${link ? `<a rel="noreferrer" href="${link}">Continue to BeatGaler</a>` : ''}</body></html>`);
}
const sendExpired = (res, link) => sendResult(res, 400, 'This sign-in expired', 'Return to BeatGaler and try again.', link);
// Which attempt the Web asks about when the link is opened, in this tab or in another one. The id opens nothing without the
// flow's HttpOnly cookie, and what follows # is never sent. The secret half of the state stays out.
const loginLink = flowId => (FLOW_ID.test(flowId) ? `/login#signin=${flowId}` : '/login');
const restart = [400, null, 'OAuth sign-in request expired. Start again.'];
const startInvalid = [400, 'OAUTH_START_INVALID', 'OAuth sign-in request is invalid.'];
const browserRequired = [403, 'OAUTH_BROWSER_REQUIRED', 'Authentication service is temporarily unavailable. Please try again.'];
const pending = { ok: true, pending: true };
const sessionExpired = [401, 'SESSION_INVALID', 'Session expired. Sign in again.'];
// The Web starts and collects through its own host (https://beatgaler.com/beatgaler-api), but the provider returns to
// BEATGALER_OAUTH_PUBLIC_BASE (https://api.beatgaler.com), which never receives a `__Host-` cookie of the Web host. A
// callback without the cookie on the public host is therefore sent once to the Web host that started the flow, before the
// code is exchanged (as in 79cc584). Only the Host header counts; X-Forwarded-Host never does.
const WEB_API_PATH = '/beatgaler-api';
const RETURN_MARK = 'beatgaler_return';
// Longer than the flow and its result, which last ten minutes each.
const FLOW_TTL_MS = 25 * 60 * 1000;
// N1: the client collects every 0.9 s for up to ten minutes (667 times). A poll that proves its flow cookie counts here, per
// flow and in memory, instead of in the durable quotas (which would stop it after about 18 s): this many plus one per
// second. Polls without a valid flow keep the strict durable quotas.
const POLL_BURST = 200;
const MAX_TRACKED_FLOWS = 30_000;

function proveAccountOAuthCookie({ expectedHash, proof }) {
  return typeof proof === 'string' && FLOW_ID.test(proof) && sameHash(secretHash(proof), expectedHash);
}

function flowCookies(header) {
  const cookies = new Map();
  for (const part of (header ?? '').split(';')) {
    const pair = part.trim();
    if (!pair.startsWith(COOKIE_PREFIX)) continue;
    const [id, value, suffix] = pair.slice(COOKIE_PREFIX.length).split('=');
    if (FLOW_ID.test(id)) cookies.set(id, !cookies.has(id) && suffix === undefined &&
      typeof value === 'string' && FLOW_ID.test(value) ? value : undefined);
  }
  return cookies;
}

function setFlowCookie(res, id, value, ttl) {
  res.append('Set-Cookie', `${COOKIE_PREFIX}${id}=${value}; Path=/; Max-Age=${ttl}; HttpOnly; Secure; SameSite=Lax`);
}

function oauthHeaders(res) {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
}

function provider(value) {
  const normalized = value.toLowerCase();
  if (!['google', 'x'].includes(normalized)) throw failure('IDENTITY_INPUT_INVALID');
  return normalized;
}

function providerConfig(getProviderConfig, providerName, origin) {
  const cfg = getProviderConfig(providerName);
  const callback = new URL(cfg.callbackUrl);
  const auth = new URL(cfg.authUrl);
  if (callback.origin !== origin || callback.username || callback.password || callback.search || callback.hash ||
      !callback.pathname.endsWith(`/auth/oauth/${providerName}/callback`) || auth.protocol !== 'https:' || !cfg.clientId) {
    throw failure('OAUTH_CONFIG_REQUIRED');
  }
  return cfg;
}

function authorizationUrl(cfg, flow, purpose, providerName) {
  const url = new URL(cfg.authUrl);
  for (const [key, value] of Object.entries({
    client_id: cfg.clientId, redirect_uri: cfg.callbackUrl, response_type: 'code', state: flow.state,
    scope: providerName === 'google' ? 'openid email profile' : 'tweet.read users.read',
    code_challenge: flow.pkceChallenge, code_challenge_method: 'S256',
  })) url.searchParams.set(key, value);
  if (providerName === 'google') url.searchParams.set('prompt', purpose === 'reauth' ? 'login' : 'select_account');
  return url.toString();
}

function decodeCallbackQuery(req) {
  try {
    if (req.query.error !== undefined) return null;
    return pgText(req.query.code, { field: 'code', max: 4096 }) || null;
  } catch (error) {
    if (error?.code !== 'IDENTITY_INPUT_INVALID') throw error;
    return null;
  }
}

function createAccountOAuthRoutes(deps) {
  const { express, accounts, oauthFlows, webOrigin, requestHost, epoch, getProviderConfig, exchangeProvider,
    reserveProviderInstallation, releaseProviderInstallation = async () => {}, ensureProviderVault, verifyProviderReauth,
    completeProviderReauth, prepareSessionDelivery, notifyRevoked, webOrigins = [], now = () => performance.now(),
  } = deps;
  const origin = new URL(webOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== webOrigin) throw new TypeError('OAuth requires an HTTPS Web origin');
  // The Web hosts that serve this Cloud under WEB_API_PATH (BEATGALER_ALLOWED_ORIGINS), besides the callback host.
  const webHosts = new Map();
  for (const value of webOrigins) {
    const web = new URL(value);
    if (web.protocol !== 'https:' || web.origin !== value) throw new TypeError('OAuth requires HTTPS Web origins');
    if (web.host !== origin.host) webHosts.set(web.host, web.origin);
  }
  const allowedHost = host => host === origin.host || webHosts.has(host);
  // Flow ID → the Web origin its callback returns to (only for flows started on a Web host). Oldest first.
  const returns = new Map();
  // Flow ID → its owned polls. Oldest first.
  const ownedPolls = new Map();
  const forgetExpired = map => {
    for (const [id, entry] of map) {
      if (entry.until > now() && map.size < MAX_TRACKED_FLOWS) break;
      map.delete(id);
    }
  };
  const router = express.Router();
  const route = (path, spec, handler) => addRoute(router, deps, { path, ...spec }, handler);
  const providerField = read => textInput(read, 'provider', 16, { normalize: provider });
  const install = textInput(req => req.body?.beatgalerUserId, 'beatgalerUserId', 256, {
    optional: true,
    normalize(value) {
      const id = value.trim();
      if (!id || Buffer.byteLength(id) > 256) throw failure('IDENTITY_INPUT_INVALID');
      return id;
    },
  });
  const webFields = {
    host: textInput(requestHost, 'host', 255, { normalize: value => value.toLowerCase() }),
    client: textInput(req => req.get('x-beatgaler-client'), 'client', 32, { optional: true,
      normalize: value => value.trim().toLowerCase() }),
  };
  const oauthCookies = { read: req => req.get('cookie'), decode: flowCookies };
  const requireWeb = (req, res, next) => {
    oauthHeaders(res);
    if (req.accountInput.client !== 'web' || !allowedHost(req.accountInput.host)) return sendError(res, browserRequired);
    return next();
  };
  const reauthScope = [401, 'REAUTH_SCOPE_DENIED', 'Recent reauthentication belongs to a different session.'];

  route('/auth/oauth/start', {
    session: 'optional', early: { ...webFields, permitHeader }, earlyGuards: [requireWeb], invalid: startInvalid,
    clearOnSessionInvalid: true,
    body: {
      provider: providerField(req => req.body?.provider), installationId: install,
      purpose: textInput(req => req.body?.purpose, 'purpose', 16, { optional: true }),
      type: textInput(req => req.body?.type, 'type', 16, { optional: true }),
      alternateChannel: { read: req => req.body, decode: body => ['loopback', 'desktop', 'clientKind', 'returnUrl',
        'redirectUri', 'callbackUrl'].some(key => Object.hasOwn(body ?? {}, key)) },
      reauthToken: permitBody,
    },
    errors: {
      REAUTH_REQUIRED: [401, 'REAUTH_REQUIRED', 'Recent reauthentication is required before connecting a sign-in provider.'],
      REAUTH_SCOPE_DENIED: reauthScope, OAUTH_START_INVALID: startInvalid,
      PROVIDER_REPLACEMENT_REAUTH_REQUIRED: [409, 'PROVIDER_REPLACEMENT_REAUTH_REQUIRED',
        'That provider is already connected. Replacing a provider identity is not implicit.'],
      PROVIDER_REAUTH_UNAVAILABLE: [409, 'PROVIDER_REAUTH_UNAVAILABLE', 'The requested provider is not connected to this account.'],
    },
  }, async (req, res) => {
    const { provider: name, installationId: suppliedInstallation, alternateChannel, type } = req.accountInput;
    const actor = req.accountActor;
    const purpose = req.accountInput.purpose || (actor ? 'link' : 'login');
    if (alternateChannel || (type !== undefined && type !== 'web') || !['login', 'link', 'reauth'].includes(purpose)) {
      return sendError(res, startInvalid);
    }
    const cfg = providerConfig(getProviderConfig, name, origin.origin);
    if (purpose !== 'login' && !actor) throw failure('SESSION_INVALID');
    // The existing reauth client sends no installation. Use the live session's association.
    const installationId = purpose === 'reauth' ? actor.installationId : suppliedInstallation;
    if (!installationId || (purpose === 'reauth' && suppliedInstallation && suppliedInstallation !== installationId)) {
      return sendError(res, startInvalid);
    }
    const input = { provider: name, purpose, installationId };
    if (purpose === 'link') {
      const { user: { providers } } = await accounts.profile(actor);
      if (providers?.[name]?.id) throw failure('PROVIDER_REPLACEMENT_REAUTH_REQUIRED');
      actorWithPermit(req);
      const { generation: g } = await accounts.inspectMfa(actor);
      Object.assign(input, { userId: actor.userId, sessionHash: actor.sessionHash, g });
    } else if (purpose === 'reauth') {
      const { user: { providers } } = await accounts.profile(actor);
      const providerSubject = providers?.[name]?.id;
      if (!providerSubject) throw failure('PROVIDER_REAUTH_UNAVAILABLE');
      const { generation: g } = await accounts.inspectMfa(actor);
      Object.assign(input, { userId: actor.userId, sessionHash: actor.sessionHash, g, providerSubject });
    }
    let flow = await oauthFlows.start(input);
    if (purpose === 'link') {
      // The flow is reserved first: a start that fails (capacity, authority) leaves the recent permit unspent. A permit
      // that fails ends the flow it would have served.
      let link;
      try { link = await accounts.permitProviderLink({ actor: actorWithPermit(req), epoch, provider: name }); }
      catch (error) {
        oauthFlows.cancel(flow.flowId);
        throw error;
      }
      if (link.generation !== input.g) {
        oauthFlows.cancel(flow.flowId);
        flow = await oauthFlows.start({ ...input, g: link.generation });
      }
    }
    const payload = { ok: true, ...(purpose === 'reauth' ? { purpose } : {}), flow_id: flow.flowId,
      authorization_url: authorizationUrl(cfg, flow, purpose, name) };
    const startOrigin = webHosts.get(req.accountInput.host);
    if (startOrigin) {
      forgetExpired(returns);
      returns.set(flow.flowId, { origin: startOrigin, until: now() + FLOW_TTL_MS });
    }
    setFlowCookie(res, flow.flowId, flow.cookie, 600);
    return res.json(payload);
  });

  route('/auth/oauth/:provider/callback', {
    method: 'get', earlyGuards: [(_req, res, next) => { oauthHeaders(res); return next(); }],
    rejectInput(_req, res) {
      oauthHeaders(res);
      return sendExpired(res);
    },
    early: {
      host: webFields.host, provider: providerField(req => req.params.provider),
      state: textInput(req => req.query.state, 'state', 87, { optional: true }),
      code: { read: req => req, decode: decodeCallbackQuery },
      oauthCookies,
    },
  }, async (req, res) => {
    const { host, provider: name, state, oauthCookies: cookies, code } = req.accountInput;
    const flowId = state?.slice(0, 43);
    const proof = cookies.get(flowId);
    const returnTo = flowId ? returns.get(flowId) : undefined;
    if (!proof && host === origin.host && returnTo && returnTo.until > now() && req.query[RETURN_MARK] === undefined) {
      // Once, before anything is exchanged: the Web host keeps this browser's cookie.
      returns.delete(flowId);
      const query = new URLSearchParams(String(req.originalUrl ?? req.url).split('?')[1] ?? '');
      query.set(RETURN_MARK, '1');
      return res.redirect(303, `${returnTo.origin}${WEB_API_PATH}/auth/oauth/${name}/callback?${query}`);
    }
    const claim = allowedHost(host) ? oauthFlows.claimCallback({ provider: name, state, proof }) : null;
    if (!claim) return sendExpired(res, webHosts.has(host) && loginLink(flowId)); // the callback host has no /login
    returns.delete(claim.flowId);
    let changedUser;
    let reservation;
    try {
      if (!code) throw failure('OAUTH_FLOW_INVALID');
      const cfg = providerConfig(getProviderConfig, name, origin.origin);
      const { raw, tokenExpiresAt = null } = await exchangeProvider({
        provider: name, code, callbackUrl: cfg.callbackUrl, pkceVerifier: claim.pkceVerifier,
      });
      const identity = decodeProviderIdentity(name, raw);
      if (name === 'google' && !identity.email_verified) throw failure('GOOGLE_EMAIL_NOT_VERIFIED');
      if (claim.purpose === 'reauth') {
        await verifyProviderReauth({ claim, identity });
      } else {
        // The port decodes its input too. Pass only the allowed profile fields across its boundary.
        const profile = name === 'google' ? { sub: identity.id, email: identity.email,
          email_verified: identity.email_verified, name: identity.name } : { data: identity };
        let candidate = await accounts.providerCandidate({ claim, raw: profile });
        reservation = await reserveProviderInstallation({ claim, candidate });
        let { provisional } = reservation;
        if (candidate.userId === null || provisional) {
          candidate = await accounts.prepareProvider({ claim, candidate });
          provisional = true;
        }
        await ensureProviderVault({ claim, candidate, provisional });
        changedUser = candidate.userId;
        await accounts.completeProvider({ claim, candidate, tokenExpiresAt });
      }
    } catch (error) {
      oauthFlows.finish(claim, { ok: false });
      // A reservation this flow made is released when nothing was linked, so the same browser can sign in at once. An
      // indeterminate COMMIT may have linked it: that one keeps it until it expires. A failed release changes nothing here.
      if (reservation?.reserved && error?.code !== 'IDENTITY_COMMIT_INDETERMINATE') {
        try { await releaseProviderInstallation({ claim }); } catch { /* the reservation expires on its own */ }
      }
      if (changedUser && error?.code === 'IDENTITY_COMMIT_INDETERMINATE') notifyRevoked(changedUser);
      const status = unavailableCodes.has(error?.code) ? 503 : error?.code === 'IDENTITY_CONFLICT' ? 409 : 400;
      if (status !== 409) recordError('oauth-callback', error, { provider: name });
      return sendResult(res, status, 'BeatGaler sign-in failed', 'Please try again from BeatGaler.', loginLink(claim.flowId));
    }
    if (changedUser) notifyRevoked(changedUser);
    return sendResult(res, 200, 'Connected to BeatGaler', 'You can close this window or go on here.', loginLink(claim.flowId));
  });

  // H2: the owned poll. Before the IP quota (and so before the parser) only the cookies can say which flow this browser
  // owns; the body's flowId is checked against it once parsed, and a poll for another flow pays the strict quotas then.
  function ownedFlow(req) {
    for (const [id, proof] of flowCookies(req.get('cookie'))) {
      if (proof && oauthFlows.owns({ flowId: id, proof })) return id;
    }
    return null;
  }
  function pollWait(id) {
    let entry = ownedPolls.get(id);
    if (!entry) {
      forgetExpired(ownedPolls);
      entry = { startedAt: now(), polls: 0, until: now() + FLOW_TTL_MS };
      ownedPolls.set(id, entry);
    }
    const wait = entry.startedAt + (entry.polls - POLL_BURST + 1) * 1000 - now();
    if (wait > 0) return wait;
    entry.polls += 1;
    return 0;
  }
  const pollDeps = {
    ...deps,
    ipQuota: path => {
      const strict = deps.ipQuota(path);
      return (req, res, next) => {
        const id = ownedFlow(req);
        if (!id) return strict(req, res, next);
        const wait = pollWait(id);
        if (wait) {
          res.set('Retry-After', String(Math.max(1, Math.ceil(wait / 1000))));
          return res.status(429).json({ error: 'Too many authentication attempts. Please retry later.', code: 'AUTH_RATE_LIMITED' });
        }
        req.accountOwnedPoll = id;
        return next();
      };
    },
    bodyGuards: path => {
      const strictIp = deps.ipQuota(path);
      const strict = deps.bodyGuards(path);
      return (req, res, next) => {
        if (!req.accountOwnedPoll) return strict(req, res, next);
        if (req.body?.flowId === req.accountOwnedPoll) return next();
        return strictIp(req, res, error => (error ? next(error) : strict(req, res, next)));
      };
    },
  };

  addRoute(router, pollDeps, { path: '/auth/oauth/poll',
    session: 'optional', early: { ...webFields, oauthCookies }, earlyGuards: [requireWeb], invalid: restart,
    body: { flowId: textInput(req => req.body?.flowId, 'flowId', 43, { optional: true }), installationId: install },
  }, async (req, res) => {
    const { flowId, installationId: suppliedInstallation, oauthCookies: cookies } = req.accountInput;
    const actor = req.accountActor;
    const proof = cookies.get(flowId);
    const installationId = suppliedInstallation ?? actor?.installationId;
    if (!proof || !installationId || res.destroyed) return res.json(pending);
    const pollProof = { flowId, installationId, sessionHash: actor?.sessionHash, proof };
    const reservation = oauthFlows.reservePoll(pollProof);
    let { ticket } = reservation;
    if (!ticket) return res.json(pending);
    let result;
    let render;
    const release = () => { if (ticket) oauthFlows.releasePoll(ticket); };
    res.once('close', release);
    try {
      if (reservation.status === 'ready') {
        await completeProviderReauth({ ticket, actor });
        if (res.destroyed) return;
        ({ ticket } = oauthFlows.reservePoll(pollProof));
        if (!ticket) return res.json(pending);
      }
      if (ticket.userId && ticket.purpose !== 'reauth') {
        try { render = await prepareSessionDelivery({ req, ticket, actor }); }
        catch (error) {
          if (error?.code !== 'SESSION_INVALID') throw error;
          // Nothing to deliver to: the flow stays unconsumed (its ticket goes back below) and the browser learns why.
          return sendError(res, sessionExpired);
        }
      }
      if (res.destroyed) return;
      result = await accounts.confirmProviderDelivery({ ticket });
    } finally {
      res.off('close', release);
      release();
    }
    if (result.status === 'pending') return res.json(pending);
    if (!result.ok) return sendError(res, restart);
    if (!result.permission && !render) return sendError(res, authorityUnavailable);
    const payload = result.permission ? { ok: true, purpose: 'reauth', provider: result.provider,
      reauth_token: result.permission, expires_in_ms: result.expiresInMs } : render(res, result);
    setFlowCookie(res, flowId, '', 0);
    ownedPolls.delete(flowId);
    return res.json(payload);
  });

  route('/auth/oauth/disconnect', { session: 'required', early: { permitHeader },
    body: { provider: providerField(req => req.body?.provider), reauthToken: permitBody },
    errors: {
      REAUTH_REQUIRED: [401, 'REAUTH_REQUIRED', 'Recent reauthentication is required before disconnecting a sign-in provider.'],
      REAUTH_SCOPE_DENIED: reauthScope,
      LAST_SIGNIN_METHOD_REQUIRED: [409, 'LAST_SIGNIN_METHOD_REQUIRED', 'Add another usable sign-in method before disconnecting this provider.'],
    },
  }, async (req, res) => {
    const actor = actorWithPermit(req);
    try {
      await accounts.disconnectProvider({ actor, provider: req.accountInput.provider });
      notifyRevoked(actor.userId);
      // Contrato público de main: `{ ok: true }`, haya habido o no vínculo (`connected` del puerto es interno).
      return res.json({ ok: true });
    } catch (error) {
      if (error?.code === 'IDENTITY_COMMIT_INDETERMINATE') notifyRevoked(actor.userId);
      throw error;
    }
  });
  return router;
}

module.exports = { createAccountOAuthRoutes, proveAccountOAuthCookie };
