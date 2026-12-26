'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolveBillingAccess } = require('../billing-access-resolver');

const plans = [
  {
    id: 'free',
    label: 'Free',
    capabilities: { upload_project: false, bulk_youtube_upload: 'none', early_access: false },
    quotas: { max_beats: 20, max_project_zip_bytes: 0, youtube_uploads_per_day: 3, youtube_uploads_per_month: 31, max_quick_packs: 3, max_quick_pack_beats: 20 },
  },
  {
    id: 'paid_entry',
    label: 'Producer',
    capabilities: { upload_project: true, bulk_youtube_upload: 'limited', early_access: false },
    quotas: { max_beats: 100, max_project_zip_bytes: 1_000_000_000, youtube_uploads_per_day: 10, youtube_uploads_per_month: 60, max_quick_packs: 20, max_quick_pack_beats: 100 },
  },
  {
    id: 'highest_paid',
    label: 'Studio',
    capabilities: { upload_project: true, bulk_youtube_upload: 'full', early_access: true },
    quotas: { max_beats: null, max_project_zip_bytes: 1_900_000_000, youtube_uploads_per_day: null, youtube_uploads_per_month: null, max_quick_packs: 50, max_quick_pack_beats: 500 },
  },
];

const now = 1000;
const paidThrough = 2000;

for (const { id, label, capabilities, quotas } of plans) {
  test(`producción: acceso completo de ${id}`, () => {
    const paid = id !== 'free';
    const subscription = paid ? { planId: id, status: 'active', paidThrough } : null;
    const accessSources = [{ type: 'baseline', mode: 'free', planId: 'free', validUntil: null }];
    if (paid) accessSources.push({ type: 'commercial', mode: 'paid', planId: id, validUntil: paidThrough });

    assert.deepStrictEqual(resolveBillingAccess({ subscription, now }), {
      commercialPlanId: id,
      commercialAccessPlanId: paid ? id : null,
      commercialAccessState: paid ? 'paid' : 'none',
      effectivePlanId: id,
      label,
      capabilities,
      quotas,
      accessSources,
      nextRecalculationAt: paid ? paidThrough : null,
      billing: {
        providerStatus: paid ? 'active' : 'inactive',
        paidThrough: paid ? paidThrough : null,
        pastDueAt: null,
        graceUntil: null,
        accessInvalidatedAt: null,
        invalidationReason: null,
        currentPeriodEnd: null,
        endedAt: null,
        cancelAtPeriodEnd: false,
        nextPlanId: null,
        interval: null,
        nextInterval: null,
        nextPlanEffectiveAt: null,
      },
    });
  });
}
