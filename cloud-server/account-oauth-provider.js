'use strict';

// Google and X as sign-in providers: their configuration, the address where a flow continues, and the exchange of its code
// for an identity.

const { failure } = require('./identity-command');

const PROVIDER_TIMEOUT_MS = 8000;
const INVALID_ORIGIN = 'STOP: BEATGALER_OAUTH_PUBLIC_BASE must be an HTTPS origin; refusing to start.';

// The public Web origin of the OAuth callback (BEATGALER_OAUTH_PUBLIC_BASE). Production requires an HTTPS origin; any
// other environment without one gets an origin no request can match, so every OAuth route fails closed.
function oauthOrigin(env, production) {
  const base = String(env.BEATGALER_OAUTH_PUBLIC_BASE || env.BEATGALER_PUBLIC_BASE || '').replace(/\/$/, '');
  try {
    const url = new URL(base);
    if (url.protocol === 'https:') return { origin: url.origin, base };
  } catch { /* falls through */ }
  if (production) throw Object.assign(new Error(INVALID_ORIGIN), { code: 'ACCOUNT_COMPOSITION_INVALID' });
  return { origin: 'https://oauth.invalid', base: 'https://oauth.invalid' };
}

function providerConfigs(env, base) {
  return {
    google: { clientId: String(env.GOOGLE_CLIENT_ID || ''), clientSecret: String(env.GOOGLE_CLIENT_SECRET || ''),
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token',
      identityUrl: 'https://openidconnect.googleapis.com/v1/userinfo', callbackUrl: `${base}/auth/oauth/google/callback` },
    x: { clientId: String(env.X_CLIENT_ID || ''), clientSecret: String(env.X_CLIENT_SECRET || ''),
      authUrl: 'https://x.com/i/oauth2/authorize', tokenUrl: 'https://api.x.com/2/oauth2/token',
      identityUrl: 'https://api.x.com/2/users/me?user.fields=name,username', callbackUrl: `${base}/auth/oauth/x/callback` },
  };
}

// Exchange of the provider code (PKCE for both) and read of its identity. The client secret never leaves this adapter;
// a provider error becomes a fixed code without its text.
function createProviderExchange(configs, fetchImpl = fetch) {
  return async function exchangeProvider({ provider, code, callbackUrl, pkceVerifier }) {
    const cfg = configs[provider];
    if (!cfg?.clientId) throw failure('OAUTH_CONFIG_REQUIRED');
    const form = { grant_type: 'authorization_code', code, redirect_uri: callbackUrl, client_id: cfg.clientId,
      code_verifier: pkceVerifier };
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (provider === 'google') form.client_secret = cfg.clientSecret;
    else if (cfg.clientSecret) headers.Authorization = `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`;
    const tokenResponse = await fetchImpl(cfg.tokenUrl, { method: 'POST', headers, body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
    const token = await tokenResponse.json().catch(() => null);
    if (!tokenResponse.ok || typeof token?.access_token !== 'string' || !token.access_token) throw failure('OAUTH_EXCHANGE_FAILED');
    const identityResponse = await fetchImpl(cfg.identityUrl, { headers: { Authorization: `Bearer ${token.access_token}` },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
    const raw = await identityResponse.json().catch(() => null);
    if (!identityResponse.ok || !raw) throw failure('OAUTH_IDENTITY_FAILED');
    const seconds = Number(token.expires_in);
    return { raw, tokenExpiresAt: Number.isFinite(seconds) && seconds > 0 ? new Date(Date.now() + seconds * 1000) : null };
  };
}

// The configuration of one provider, checked against the only origin its callback may have.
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

function createOAuthProviders({ env, production, fetchImpl }) {
  const { origin, base } = oauthOrigin(env, production);
  const configs = providerConfigs(env, base);
  const getProviderConfig = provider => {
    const cfg = configs[provider];
    if (!cfg?.clientId) throw failure('OAUTH_CONFIG_REQUIRED');
    return { clientId: cfg.clientId, authUrl: cfg.authUrl, callbackUrl: cfg.callbackUrl };
  };
  // The Web hosts that start and collect flows (BEATGALER_ALLOWED_ORIGINS, HTTPS only); the callback returns to them.
  const webOrigins = [...new Set(String(env.BEATGALER_ALLOWED_ORIGINS || '').split(',').map(value => {
    try {
      const url = new URL(value.trim());
      return url.protocol === 'https:' ? url.origin : '';
    } catch { return ''; }
  }).filter(Boolean))];
  return { webOrigin: origin, webOrigins, getProviderConfig, exchangeProvider: createProviderExchange(configs, fetchImpl) };
}

module.exports = { authorizationUrl, createOAuthProviders, createProviderExchange, providerConfig };
