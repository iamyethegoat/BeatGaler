'use strict';

const { createExternalWaitLock } = require('./postgres-external-wait');
const { admitSession } = require('./identity-admission');
const { textRequirer } = require('./billing-safe-log');
const { discountOpen, isBetaTester } = require('./beta-testers');

const crypto = require('crypto');

const PROVIDER = 'polar';
const SUPPORTED_ENVIRONMENTS = new Set(['sandbox', 'production']);
const UNRESOLVED_STATES = Object.freeze(['CREATING', 'OPEN', 'AMBIGUOUS']);
// Polar keeps a checkout payable for 24 hours and offers no way to cancel it or move it to another product. An attempt whose
// answer never arrived has no link that anybody received, so it cannot be paid; it is closed once Polar's own has expired.
const LOST_CHECKOUT_MS = 25 * 60 * 60_000;

class PersistentCheckoutError extends Error {
  constructor(message, code = 'BILLING_CHECKOUT_FAILED', details = null, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PersistentCheckoutError';
    this.code = code;
    this.details = details;
    if (cause && this.cause == null) this.cause = cause;
  }
}

const requiredText = textRequirer(message => new PersistentCheckoutError(message, 'BILLING_CHECKOUT_INVALID_REQUEST'));

function normalizeCallbackUrl(value, label, allowedOrigins) {
  let url;
  try {
    url = new URL(requiredText(value, label));
  } catch (error) {
    if (error instanceof PersistentCheckoutError) throw error;
    throw new PersistentCheckoutError(`${label} must be an absolute URL.`, 'BILLING_CHECKOUT_CALLBACK_INVALID');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new PersistentCheckoutError(`${label} is not allowed.`, 'BILLING_CHECKOUT_CALLBACK_INVALID');
  }
  if (!allowedOrigins.has(url.origin)) {
    throw new PersistentCheckoutError(`${label} origin is not allowed.`, 'BILLING_CHECKOUT_CALLBACK_NOT_ALLOWED');
  }
  url.hash = '';
  return url.toString();
}

function normalizeProviderCheckoutUrl(value) {
  let url;
  try {
    url = new URL(requiredText(value, 'provider checkout url'));
  } catch (error) {
    if (error instanceof PersistentCheckoutError) throw error;
    throw new PersistentCheckoutError(
      'Provider checkout URL is invalid.',
      'BILLING_CHECKOUT_PROVIDER_RESPONSE_INVALID',
    );
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new PersistentCheckoutError(
      'Provider checkout URL is invalid.',
      'BILLING_CHECKOUT_PROVIDER_RESPONSE_INVALID',
    );
  }
  url.hash = '';
  return url.toString();
}

// `amountMinor` is the price the buyer saw: a request reused after the price changed is a different request.
function checkoutRequestHash({ offerId, amountMinor = null, successUrl, returnUrl }) {
  const payload = JSON.stringify({
    offerId: requiredText(offerId, 'offerId', /^[a-z0-9_]+$/),
    ...(amountMinor == null ? {} : { amountMinor }),
    successUrl: requiredText(successUrl, 'successUrl'),
    returnUrl: requiredText(returnUrl, 'returnUrl'),
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function safeProviderErrorCode(error) {
  const code = String(error?.code || 'BILLING_CHECKOUT_PROVIDER_FAILED').trim();
  return /^[A-Z0-9_:-]{1,128}$/.test(code) ? code : 'BILLING_CHECKOUT_PROVIDER_FAILED';
}

// What to tell the buyer when Polar answered with a refusal (4xx): nothing was created. Null for anything else (an outage, a
// timeout or a 5xx never says whether it was).
function providerRejection(error) {
  const { statusCode, error: body } = error?.cause ?? {};
  if (!(statusCode >= 400 && statusCode < 500)) return null;
  if (statusCode === 429) return 'BILLING_CHECKOUT_RATE_LIMITED';
  const fields = Array.isArray(body?.detail) ? body.detail : [];
  return fields.some(item => item?.loc?.includes?.('customer_email')) ? 'BILLING_CHECKOUT_EMAIL_REJECTED' : 'BILLING_CHECKOUT_PROVIDER_REJECTED';
}

function providerFailureCouldHaveCreatedCheckout(error) {
  if (providerRejection(error)) return false;
  const code = safeProviderErrorCode(error);
  if (code === 'POLAR_SANDBOX_PRODUCT_GET_FAILED') return false;
  if (code === 'POLAR_SANDBOX_PROVIDER_MAPPING_MISMATCH') return false;
  if (code === 'BILLING_OFFER_UNKNOWN') return false;
  if (code === 'BILLING_OFFER_DISABLED') return false;
  if (code === 'BILLING_OFFER_PROVIDER_UNCONFIGURED') return false;
  if (code === 'BILLING_OFFER_PRICE_CHANGED') return false;
  if (code === 'BILLING_OFFER_PRICE_UNKNOWN') return false;
  if (code === 'POLAR_SANDBOX_CONFIG_INVALID') return false;
  return true;
}

function publicRow(row, { recovered = false } = {}) {
  return Object.freeze({
    requestId: row.request_id,
    state: row.state,
    offerId: row.offer_id,
    checkoutId: row.provider_checkout_id || null,
    url: row.checkout_url || null,
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    recovered,
    entitlementGranted: false,
  });
}

function createPersistentCheckoutService({
  pool,
  externalWaitPool,
  adapter,
  allowedCallbackOrigins,
  providerCallTimeoutMs = 20_000,
  // Asking about an earlier checkout holds one of the few connections kept for provider waits, and can simply be repeated.
  providerReadTimeoutMs = 5_000,
  now = () => new Date(),
} = {}) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') {
    throw new PersistentCheckoutError('PostgreSQL pool is required.', 'BILLING_CHECKOUT_CONFIG_INVALID');
  }
  if (typeof externalWaitPool?.connect !== 'function') {
    throw new PersistentCheckoutError('External wait pool is required.', 'BILLING_CHECKOUT_CONFIG_INVALID');
  }
  if (!adapter || typeof adapter.createCheckout !== 'function' || typeof adapter.getCheckoutOffer !== 'function') {
    throw new PersistentCheckoutError('Billing provider adapter is required.', 'BILLING_CHECKOUT_CONFIG_INVALID');
  }
  if (adapter.provider !== PROVIDER || !SUPPORTED_ENVIRONMENTS.has(adapter.environment) ||
      (adapter.catalog && adapter.catalog.providerEnvironment !== adapter.environment)) {
    throw new PersistentCheckoutError(
      'Billing provider environment is invalid.',
      'BILLING_CHECKOUT_CONFIG_INVALID',
    );
  }
  const providerEnvironment = adapter.environment;
  const allowedOrigins = new Set(Array.from(allowedCallbackOrigins || [], value => {
    const url = new URL(String(value));
    return url.origin;
  }));
  if (allowedOrigins.size === 0) {
    throw new PersistentCheckoutError(
      'At least one allowed callback origin is required.',
      'BILLING_CHECKOUT_CONFIG_INVALID',
    );
  }
  if ([providerCallTimeoutMs, providerReadTimeoutMs].some(ms => !Number.isInteger(ms) || ms < 1)) {
    throw new PersistentCheckoutError('Provider timeouts are invalid.', 'BILLING_CHECKOUT_CONFIG_INVALID');
  }

  const withLock = createExternalWaitLock(externalWaitPool, 'hashtextextended($1, 0)');
  const withUserLock = (userId, action) => withLock(`beatgaler:billing-checkout:${userId}`, action);

  async function raceProvider(promise, timeoutMs = providerCallTimeoutMs) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new PersistentCheckoutError(
        'Checkout provider result is uncertain.',
        'BILLING_CHECKOUT_PROVIDER_TIMEOUT',
      )), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function loadCustomerOwnership(client, userId) {
    const result = await client.query(`
      SELECT user_id, provider_customer_id, external_id
      FROM billing_customers
      WHERE user_id=$1 AND provider=$2 AND provider_environment=$3
      LIMIT 1
    `, [userId, PROVIDER, providerEnvironment]);
    const row = result.rows[0] || null;
    if (row && row.external_id !== userId) {
      throw new PersistentCheckoutError(
        'Billing customer ownership mismatch.',
        'BILLING_CHECKOUT_CUSTOMER_OWNERSHIP_MISMATCH',
      );
    }
    return row;
  }

  async function assertNoLiveSubscription(client, userId) {
    const result = await client.query(`
      SELECT provider_subscription_id, ended_at
      FROM billing_subscription_state
      WHERE user_id=$1
      LIMIT 1
    `, [userId]);
    const row = result.rows[0] || null;
    if (row?.provider_subscription_id && (!row.ended_at || new Date(row.ended_at) > now())) {
      throw new PersistentCheckoutError(
        'Existing subscribers must manage plan changes through the billing portal.',
        'BILLING_CHECKOUT_SUBSCRIBER_PORTAL_REQUIRED',
      );
    }
  }

  async function persistCustomerBestEffort(client, userId) {
    if (typeof adapter.getCustomerByExternalId !== 'function') return;
    try {
      const customer = await adapter.getCustomerByExternalId(userId);
      const providerCustomerId = String(customer?.id || '').trim();
      if (!providerCustomerId) return;
      await client.query(`
        INSERT INTO billing_customers(
          id,user_id,provider,provider_environment,provider_customer_id,external_id,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,now(),now())
        ON CONFLICT (user_id,provider,provider_environment)
        DO UPDATE SET
          provider_customer_id=EXCLUDED.provider_customer_id,
          external_id=EXCLUDED.external_id,
          updated_at=now()
        WHERE billing_customers.external_id=EXCLUDED.external_id
      `, [crypto.randomUUID(), userId, PROVIDER, providerEnvironment, providerCustomerId, userId]);
    } catch (_) {
      // Checkout recovery must not depend on this cache/projection. The checkout
      // itself is already identity-bound by external_customer_id=userId.
    }
  }

  // E5 §8: the actor (userId + session hash) is admitted on the external client BEFORE anything is created in Polar,
  // and again before any URL is delivered. The provider receives the email of the first admission; a second admission
  // that fails, or that sees another email, delivers nothing (the row stays as it is and is reconciled).
  async function admit(client, actor) {
    try {
      return await admitSession((sql, values) => client.query(sql, values), actor);
    } catch (error) {
      if (error?.code === 'SESSION_INVALID') {
        throw new PersistentCheckoutError('Session expired. Sign in again.', 'SESSION_INVALID');
      }
      throw error;
    }
  }

  async function deliver(client, actor, first, row) {
    const second = await admit(client, actor);
    if ((second.email ?? null) !== (first.email ?? null)) {
      throw new PersistentCheckoutError('The account email changed during checkout. Start again.',
        'BILLING_CHECKOUT_REQUEST_CONFLICT');
    }
    return row;
  }

  function paymentProcessing(row) {
    return new PersistentCheckoutError('The payment was already sent and the plan is being activated.',
      'BILLING_CHECKOUT_PAYMENT_PROCESSING', { requestId: row.request_id, state: row.state });
  }

  // Closes an attempt so another can be created. If its state moved meanwhile, a payment arrived: nothing else is opened.
  async function closeAttempt(client, row, reason) {
    const closed = await client.query(`
      UPDATE billing_checkout_requests
      SET state='EXPIRED', last_error_code=$3, updated_at=now()
      WHERE user_id=$1 AND request_id=$2 AND state = ANY($4::text[])
    `, [row.user_id, row.request_id, reason, UNRESOLVED_STATES]);
    if (closed.rowCount !== 1) throw paymentProcessing(row);
  }

  // Whether Polar still holds the user's unresolved attempt open. One that ended without a payment is closed here.
  // Paid, being paid or unknown never lets another checkout be created. Like the creation, it waits outside any transaction.
  async function settleUnresolved(client, row) {
    if (!row.provider_checkout_id) {
      if (now() - new Date(row.created_at) > LOST_CHECKOUT_MS) {
        await closeAttempt(client, row, 'BILLING_CHECKOUT_LOST');
        return false;
      }
      await client.query(`
        UPDATE billing_checkout_requests
        SET state='AMBIGUOUS', last_error_code='BILLING_CHECKOUT_RECOVERED_CREATING', updated_at=now()
        WHERE user_id=$1 AND request_id=$2 AND state='CREATING'
      `, [row.user_id, row.request_id]);
      throw new PersistentCheckoutError(
        'The result of the previous checkout is uncertain; another one cannot be created yet.',
        'BILLING_CHECKOUT_AMBIGUOUS',
        { requestId: row.request_id, state: 'AMBIGUOUS' },
      );
    }
    let checkout = null;
    let cause = null;
    try { checkout = await raceProvider(adapter.getCheckout(row.provider_checkout_id), providerReadTimeoutMs); }
    catch (error) { cause = error; }
    // Polar marks its expired checkouts every few minutes; until then one past its time still says "open".
    const status = checkout?.status === 'open' && checkout.expires_at && new Date(checkout.expires_at) <= now() ? 'expired' : checkout?.status;
    switch (status) {
      case 'open': return true;
      case 'confirmed':
      case 'succeeded': throw paymentProcessing(row);
      case 'expired':
      case 'failed':
        await closeAttempt(client, row, `POLAR_CHECKOUT_${status.toUpperCase()}`);
        return false;
      default: throw new PersistentCheckoutError('The previous checkout could not be checked. Try again.',
        'BILLING_CHECKOUT_UNVERIFIED', { requestId: row.request_id, state: row.state }, cause);
    }
  }

  async function createSession({ actor, request, successUrl, returnUrl }) {
    const userId = requiredText(actor?.userId, 'authenticated user id');
    requiredText(actor?.sessionHash, 'authenticated session', /^[0-9a-f]{64}$/);
    const requestId = requiredText(
      request?.requestId ?? request?.checkoutRequestId,
      'requestId',
      /^[A-Za-z0-9_-]{8,128}$/,
    );
    const offerId = requiredText(request?.offerId, 'offerId', /^[a-z0-9_]+$/);
    const normalizedSuccessUrl = normalizeCallbackUrl(successUrl, 'successUrl', allowedOrigins);
    const normalizedReturnUrl = normalizeCallbackUrl(returnUrl, 'returnUrl', allowedOrigins);

    let offer;
    try {
      offer = adapter.getCheckoutOffer(offerId);
    } catch (error) {
      throw new PersistentCheckoutError(
        'Billing offer is unavailable.',
        error?.code || 'BILLING_CHECKOUT_OFFER_UNAVAILABLE',
        null,
        error,
      );
    }

    // The price the buyer saw (sent by the Web) must be the one charged now. A yearly price lives in Polar and can change at
    // any time, so for it the Web must say what it showed; a monthly one is fixed in code, so older pages may leave it out.
    const seen = request?.amountMinor ?? null;
    if ((seen !== null && !Number.isSafeInteger(seen)) || (seen === null && offer.priceFromProvider)) {
      throw new PersistentCheckoutError('The price shown is required.', 'BILLING_CHECKOUT_INVALID_REQUEST');
    }
    // Inside the beta discount window an offer may have a second price, for beta testers alone (decided under the lock below).
    const betaPrice = discountOpen(new Date(now()).getTime()) && typeof adapter.betaPrice === 'function' ? adapter.betaPrice(offer.id) : null;
    const priceChanged = () => new PersistentCheckoutError('The price changed. Check it and try again.', 'BILLING_OFFER_PRICE_CHANGED');
    if (seen !== null && seen !== offer.amountMinor && seen !== betaPrice?.amountMinor) throw priceChanged();

    const requestHash = checkoutRequestHash({
      offerId: offer.id,
      amountMinor: seen,
      successUrl: normalizedSuccessUrl,
      returnUrl: normalizedReturnUrl,
    });

    return withUserLock(userId, async client => {
      const first = await admit(client, { userId, sessionHash: actor.sessionHash });
      const email = first.email == null ? null : requiredText(first.email, 'authenticated user email');
      await loadCustomerOwnership(client, userId);

      const { rows } = await client.query(`
        SELECT *
        FROM billing_checkout_requests
        WHERE user_id=$1 AND (request_id=$2 OR state = ANY($3::text[]))
      `, [userId, requestId, UNRESOLVED_STATES]);
      // Read after the requests: a payment applied meanwhile completes its request and adds the subscription together.
      await assertNoLiveSubscription(client, userId);

      if (rows.some(row => row.provider !== PROVIDER || row.provider_environment !== providerEnvironment)) {
        throw new PersistentCheckoutError(
          'Checkout request belongs to another provider environment.',
          'BILLING_CHECKOUT_ENVIRONMENT_MISMATCH',
        );
      }
      const existing = rows.find(row => row.request_id === requestId);
      if (existing && existing.request_hash_sha256 !== requestHash) {
        throw new PersistentCheckoutError(
          'requestId was already used with different checkout parameters.',
          'BILLING_CHECKOUT_REQUEST_CONFLICT',
        );
      }
      const closedRequest = state => new PersistentCheckoutError(
        `Checkout request is already ${state.toLowerCase()}. Use a new requestId for a new logical attempt.`,
        `BILLING_CHECKOUT_${state}`,
        { requestId, state },
      );
      if (existing && !UNRESOLVED_STATES.includes(existing.state)) throw closedRequest(existing.state);

      let replaced = null;
      const unresolved = rows.find(row => UNRESOLVED_STATES.includes(row.state));
      if (unresolved) {
        const open = await settleUnresolved(client, unresolved);
        if (!open && unresolved === existing) throw closedRequest('EXPIRED');
        // The same purchase (offer, price, addresses) goes back to its open checkout, also from another tab or browser.
        if (open && unresolved.request_hash_sha256 === requestHash) {
          return deliver(client, actor, first, publicRow(unresolved, { recovered: true }));
        }
        // Another plan or price replaces it. Its page can still be paid, and that payment is applied like any other; Polar refuses
        // a second subscription of the same customer (the setting this needs is in BILLING-RECONCILIATION.md).
        if (open) replaced = unresolved;
      }

      // Whoever held a beta place pays the beta price inside the window; nobody else can be charged it, whatever the page sent.
      const betaTester = Boolean(betaPrice) && await isBetaTester(client, userId);
      if (seen !== null && seen !== (betaTester ? betaPrice.amountMinor : offer.amountMinor)) throw priceChanged();

      if (replaced) await closeAttempt(client, replaced, 'BILLING_CHECKOUT_REPLACED');
      await client.query(`
        INSERT INTO billing_checkout_requests(
          user_id,request_id,offer_id,request_hash_sha256,provider,provider_environment,state,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,'CREATING',now(),now())
      `, [userId, requestId, offer.id, requestHash, PROVIDER, providerEnvironment]);

      let checkout;
      try {
        checkout = await raceProvider(adapter.createCheckout({
          offerId: offer.id,
          userId,
          email,
          betaTester,
          successUrl: normalizedSuccessUrl,
          returnUrl: normalizedReturnUrl,
        }));
      } catch (error) {
        const ambiguous = providerFailureCouldHaveCreatedCheckout(error);
        const nextState = ambiguous ? 'AMBIGUOUS' : 'FAILED';
        const errorCode = safeProviderErrorCode(error);
        await client.query(`
          UPDATE billing_checkout_requests
          SET state=$3, last_error_code=$4, updated_at=now()
          WHERE user_id=$1 AND request_id=$2 AND state='CREATING'
        `, [userId, requestId, nextState, errorCode]).catch(() => {});
        // Nothing took its place: the checkout that was open can be used again.
        if (replaced && !ambiguous) {
          await client.query(`
            UPDATE billing_checkout_requests SET state='OPEN', last_error_code=NULL, updated_at=now()
            WHERE user_id=$1 AND request_id=$2 AND state='EXPIRED'
          `, [userId, replaced.request_id]).catch(() => {});
        }
        throw new PersistentCheckoutError(
          ambiguous
            ? 'Checkout provider result is uncertain and must be reconciled.'
            : 'Checkout could not be created.',
          ambiguous ? 'BILLING_CHECKOUT_AMBIGUOUS'
            : errorCode === 'BILLING_OFFER_PRICE_CHANGED' ? errorCode : providerRejection(error) ?? 'BILLING_CHECKOUT_PROVIDER_REJECTED',
          { requestId, state: nextState },
          error,
        );
      }

      const checkoutId = requiredText(checkout?.id, 'provider checkout id');
      const checkoutUrl = normalizeProviderCheckoutUrl(checkout?.url);
      let opened;
      try {
        const saved = await client.query(`
          UPDATE billing_checkout_requests
          SET state='OPEN',
              provider_checkout_id=$3,
              checkout_url=$4,
              expires_at=$5,
              last_error_code=NULL,
              updated_at=now()
          WHERE user_id=$1 AND request_id=$2 AND state='CREATING'
          RETURNING *
        `, [
          userId,
          requestId,
          checkoutId,
          checkoutUrl,
          checkout?.expiresAt ? new Date(checkout.expiresAt) : null,
        ]);
        if (saved.rowCount !== 1) {
          throw new Error('checkout request state changed before provider result could be persisted');
        }
        await persistCustomerBestEffort(client, userId);
        opened = publicRow(saved.rows[0]);
      } catch (error) {
        throw new PersistentCheckoutError(
          'Checkout was created externally but its local persistence is uncertain.',
          'BILLING_CHECKOUT_PERSISTENCE_UNCERTAIN',
          { requestId, state: 'CREATING' },
          error,
        );
      }
      return deliver(client, actor, first, opened);
    });
  }

  async function getRequest({ userId, requestId }) {
    const normalizedUserId = requiredText(userId, 'userId');
    const normalizedRequestId = requiredText(requestId, 'requestId', /^[A-Za-z0-9_-]{8,128}$/);
    await assertNoLiveSubscription(pool, normalizedUserId);
    const result = await pool.query(`
      SELECT *
      FROM billing_checkout_requests
      WHERE user_id=$1 AND request_id=$2
      LIMIT 1
    `, [normalizedUserId, normalizedRequestId]);
    const row = result.rows[0] || null;
    if (row && (row.provider !== PROVIDER || row.provider_environment !== providerEnvironment)) {
      throw new PersistentCheckoutError(
        'Checkout request belongs to another provider environment.',
        'BILLING_CHECKOUT_ENVIRONMENT_MISMATCH',
      );
    }
    return row ? publicRow(row, { recovered: true }) : null;
  }

  return Object.freeze({
    createSession,
    getRequest,
  });
}

module.exports = {
  PROVIDER,
  PersistentCheckoutError,
  checkoutRequestHash,
  createPersistentCheckoutService,
};
