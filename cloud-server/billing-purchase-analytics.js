'use strict';

// A confirmed purchase is counted from the server, once per processed `order.paid` event of the durable
// webhook inbox. The event carries the account id, the plan and the billing reason, never an email, an amount or
// Polar customer data. Sending happens after the billing transaction, outside it, and never fails the caller.
const crypto = require('crypto');

// Public project key of the EU project, the same one the Web uses (src/features/analytics/analytics.ts).
const PROJECT_KEY = 'phc_oHHnSp8N5itWhuKhjEMK73dfR9b2Carw4ydFVWLghw8N';
const CAPTURE_URL = 'https://eu.i.posthog.com/i/v0/e/';
const DEFAULT_TIMEOUT_MS = 5_000;

// A fixed id derived from the order and its date, so a resend of the same purchase carries the same id.
function purchaseEventId(orderId, paidAt) {
  const hex = crypto.createHash('sha256').update(`beatgaler:purchase:${orderId}:${paidAt}`).digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The `purchase_completed` event of a processed inbox row, or null when the row is not a confirmed purchase. */
function purchaseEvent(row) {
  if (!row || row.eventType !== 'order.paid' || row.state !== 'PROCESSED' || !row.resolvedUserId || !row.subjectId) return null;
  const payload = row.validatedPayload || {};
  const data = payload.data || {};
  const paidAt = payload.timestamp || row.processedAt;
  if (!paidAt) return null;
  return {
    api_key: PROJECT_KEY,
    event: 'purchase_completed',
    distinct_id: String(row.resolvedUserId),
    timestamp: paidAt,
    uuid: purchaseEventId(row.subjectId, paidAt),
    properties: {
      plan: data.metadata?.beatgaler_plan_id ?? null,
      billing_reason: data.billing_reason ?? null,
      provider_environment: row.environment ?? null,
    },
  };
}

function createPurchaseReporter({ enabled, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, onError = () => {} } = {}) {
  /** Resolves when the attempt ends; it never rejects. */
  async function report(row) {
    const event = enabled ? purchaseEvent(row) : null;
    if (!event) return;
    try {
      const response = await fetchImpl(CAPTURE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) onError(`PURCHASE_ANALYTICS_HTTP_${response.status}`);
    } catch {
      onError('PURCHASE_ANALYTICS_UNREACHABLE');
    }
  }
  return Object.freeze({ report });
}

module.exports = { CAPTURE_URL, createPurchaseReporter, purchaseEvent };
