'use strict';

// Buying a plan: one attempt per request, kept in `billing_checkout_requests` before Polar is asked for anything. An attempt that
// may still be paid never lets another be opened, unless it is replaced knowingly.

const { createExternalWaitLock } = require('./postgres-external-wait');
const { admitSession } = require('./identity-admission');
const { saveCustomer } = require('./billing-subscription-store');
const { discountOpen, isBetaTester } = require('./beta-testers');
const {
  PersistentCheckoutError,
  requiredText,
  normalizeCallbackUrl,
  normalizeProviderCheckoutUrl,
  checkoutRequestHash,
  safeProviderErrorCode,
  providerRejection,
  providerFailureCouldHaveCreatedCheckout,
  publicRow,
} = require('./billing-checkout-request');

const PROVIDER = 'polar';
const SUPPORTED_ENVIRONMENTS = new Set(['sandbox', 'production']);
const UNRESOLVED_STATES = Object.freeze(['CREATING', 'OPEN', 'AMBIGUOUS']);
// Polar keeps a checkout payable for 24 hours and offers no way to cancel it or move it to another product. An attempt whose
// answer never arrived has no link that anybody received, so it cannot be paid; it is closed once Polar's own has expired.
const LOST_CHECKOUT_MS = 25 * 60 * 60_000;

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
      await saveCustomer(client, { provider: PROVIDER, environment: providerEnvironment, userId, providerCustomerId });
    } catch (_) {
      // Checkout recovery must not depend on this cache/projection. The checkout
      // itself is already identity-bound by external_customer_id=userId.
    }
  }

  // The actor (userId + session hash) is admitted on the external client BEFORE anything is created in Polar,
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

  const priceChanged = () => new PersistentCheckoutError('The price changed. Check it and try again.', 'BILLING_OFFER_PRICE_CHANGED');

  /** What the buyer asks for, checked before anything is locked or created. */
  function readRequest({ actor, request, successUrl, returnUrl }) {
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
    // Inside the beta discount window an offer may have a second price, for beta testers alone (decided under the user's lock).
    const betaPrice = discountOpen(new Date(now()).getTime()) && typeof adapter.betaPrice === 'function' ? adapter.betaPrice(offer.id) : null;
    if (seen !== null && seen !== offer.amountMinor && seen !== betaPrice?.amountMinor) throw priceChanged();

    const requestHash = checkoutRequestHash({
      offerId: offer.id,
      amountMinor: seen,
      successUrl: normalizedSuccessUrl,
      returnUrl: normalizedReturnUrl,
    });
    return {
      userId, sessionHash: actor.sessionHash, requestId, requestHash, offer, seen, betaPrice,
      successUrl: normalizedSuccessUrl, returnUrl: normalizedReturnUrl,
    };
  }

  /** This request, if it was made before, and the attempt of the user that may still be paid (it can be the same one). */
  async function findAttempts(client, { userId, requestId, requestHash }) {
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
    if (existing && !UNRESOLVED_STATES.includes(existing.state)) throw closedRequest(requestId, existing.state);
    return { existing, unresolved: rows.find(row => UNRESOLVED_STATES.includes(row.state)) };
  }

  const closedRequest = (requestId, state) => new PersistentCheckoutError(
    `Checkout request is already ${state.toLowerCase()}. Use a new requestId for a new logical attempt.`,
    `BILLING_CHECKOUT_${state}`,
    { requestId, state },
  );

  /** Writes the attempt down, asks Polar for its page and stores the answer. `replaced`: the open attempt it takes the place of. */
  async function openAttempt(client, wanted, { email, betaTester, replaced }) {
    const { userId, requestId } = wanted;
    if (replaced) await closeAttempt(client, replaced, 'BILLING_CHECKOUT_REPLACED');
    await client.query(`
      INSERT INTO billing_checkout_requests(
        user_id,request_id,offer_id,request_hash_sha256,provider,provider_environment,state,created_at,updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,'CREATING',now(),now())
    `, [userId, requestId, wanted.offer.id, wanted.requestHash, PROVIDER, providerEnvironment]);

    let checkout;
    try {
      checkout = await raceProvider(adapter.createCheckout({
        offerId: wanted.offer.id,
        userId,
        email,
        betaTester,
        successUrl: wanted.successUrl,
        returnUrl: wanted.returnUrl,
      }));
    } catch (error) {
      throw await creationFailed(client, wanted, replaced, error);
    }

    const checkoutId = requiredText(checkout?.id, 'provider checkout id');
    const checkoutUrl = normalizeProviderCheckoutUrl(checkout?.url);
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
      return publicRow(saved.rows[0]);
    } catch (error) {
      throw new PersistentCheckoutError(
        'Checkout was created externally but its local persistence is uncertain.',
        'BILLING_CHECKOUT_PERSISTENCE_UNCERTAIN',
        { requestId, state: 'CREATING' },
        error,
      );
    }
  }

  // Polar did not answer with a page. When it may have created one anyway the attempt stays AMBIGUOUS and is reconciled.
  async function creationFailed(client, { userId, requestId }, replaced, error) {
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
    return new PersistentCheckoutError(
      ambiguous
        ? 'Checkout provider result is uncertain and must be reconciled.'
        : 'Checkout could not be created.',
      ambiguous ? 'BILLING_CHECKOUT_AMBIGUOUS'
        : errorCode === 'BILLING_OFFER_PRICE_CHANGED' ? errorCode : providerRejection(error) ?? 'BILLING_CHECKOUT_PROVIDER_REJECTED',
      { requestId, state: nextState },
      error,
    );
  }

  async function createSession(input) {
    const wanted = readRequest(input);
    const { userId, requestId, offer, seen, betaPrice } = wanted;
    const actor = { userId, sessionHash: wanted.sessionHash };

    return withUserLock(userId, async client => {
      const first = await admit(client, actor);
      const email = first.email == null ? null : requiredText(first.email, 'authenticated user email');
      await loadCustomerOwnership(client, userId);

      const { existing, unresolved } = await findAttempts(client, wanted);
      let replaced = null;
      if (unresolved) {
        const open = await settleUnresolved(client, unresolved);
        if (!open && unresolved === existing) throw closedRequest(requestId, 'EXPIRED');
        // The same purchase (offer, price, addresses) goes back to its open checkout, also from another tab or browser.
        if (open && unresolved.request_hash_sha256 === wanted.requestHash) {
          return deliver(client, actor, first, publicRow(unresolved, { recovered: true }));
        }
        // Another plan or price replaces it. Its page can still be paid, and that payment is applied like any other; Polar refuses
        // a second subscription of the same customer (the setting this needs is in BILLING-RECONCILIATION.md).
        if (open) replaced = unresolved;
      }

      // Whoever held a beta place pays the beta price inside the window; nobody else can be charged it, whatever the page sent.
      const betaTester = Boolean(betaPrice) && await isBetaTester(client, userId);
      if (seen !== null && seen !== (betaTester ? betaPrice.amountMinor : offer.amountMinor)) throw priceChanged();

      return deliver(client, actor, first, await openAttempt(client, wanted, { email, betaTester, replaced }));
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
  createPersistentCheckoutService,
};
