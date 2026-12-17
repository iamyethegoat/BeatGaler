'use strict';

function definePlan({ capabilities, quotas, jsonQuotas, ...plan }) {
  return Object.freeze({
    ...plan,
    capabilities: Object.freeze(capabilities),
    quotas: Object.freeze(quotas),
    jsonQuotas: Object.freeze(jsonQuotas),
  });
}

const PLAN_DEFINITIONS = Object.freeze({
  free: definePlan({
    id: 'free',
    label: 'Free',
    rank: 0,
    capabilities: {
      upload_project: false,
      bulk_youtube_upload: 'none',
      early_access: false,
    },
    quotas: {
      max_beats: 20,
      // Free: cero es el techo fail-closed de PROJECT. Los llamadores deben respetar upload_project: false.
      max_project_zip_bytes: 0,
      youtube_uploads_per_day: 3,
      youtube_uploads_per_month: 31,
      // Quick Packs (Ola 3): packs vivos (ON u OFF) y beats por pack.
      max_quick_packs: 3,
      max_quick_pack_beats: 20,
    },
    // Legacy JSON response fields. The runtime does not enforce these limits.
    jsonQuotas: { max_active_devices: 2, max_simultaneous_sessions: 1 },
  }),
  paid_entry: definePlan({
    id: 'paid_entry',
    label: 'Producer',
    rank: 1,
    capabilities: {
      upload_project: true,
      bulk_youtube_upload: 'limited',
      early_access: false,
    },
    quotas: {
      max_beats: 100,
      max_project_zip_bytes: 1_000_000_000,
      youtube_uploads_per_day: 10,
      youtube_uploads_per_month: 60,
      max_quick_packs: 20,
      max_quick_pack_beats: 100,
    },
    jsonQuotas: { max_active_devices: 3, max_simultaneous_sessions: 2 },
  }),
  highest_paid: definePlan({
    id: 'highest_paid',
    label: 'Studio',
    rank: 2,
    capabilities: {
      upload_project: true,
      bulk_youtube_upload: 'full',
      early_access: true,
    },
    quotas: {
      // null significa sin límite comercial (la Web lo anuncia como ilimitado). El tope contra abusos es FAIR_USE_MAX_BEATS.
      max_beats: null,
      max_project_zip_bytes: 1_900_000_000,
      youtube_uploads_per_day: null,
      youtube_uploads_per_month: null,
      max_quick_packs: 50,
      max_quick_pack_beats: 500,
    },
    jsonQuotas: { max_active_devices: null, max_simultaneous_sessions: 2 },
  }),
});

const BILLING_V1_ACCESS_CATALOG = Object.freeze(Object.fromEntries(
  Object.entries(PLAN_DEFINITIONS).map(([id, { jsonQuotas, ...plan }]) => [id, Object.freeze(plan)]),
));

// Tope de uso razonable para una cuota comercial sin límite: ningún productor real lo alcanza y evita usar una cuenta como almacén masivo.
const FAIR_USE_MAX_BEATS = 5000;
// Lo mismo para los vídeos del plan sin límite comercial (D11).
const FAIR_USE_YOUTUBE_PER_DAY = 30;
const FAIR_USE_YOUTUBE_PER_MONTH = 300;
// Quick Packs sin cuota (un acceso sin plan): los de Studio. 500 es también el techo SQL de beats por puerta (0060).
const FAIR_USE_QUICK_PACKS = 50;
const FAIR_USE_QUICK_PACK_BEATS = 500;

module.exports = {
  PLAN_DEFINITIONS, BILLING_V1_ACCESS_CATALOG, FAIR_USE_MAX_BEATS, FAIR_USE_YOUTUBE_PER_DAY, FAIR_USE_YOUTUBE_PER_MONTH, FAIR_USE_QUICK_PACKS, FAIR_USE_QUICK_PACK_BEATS,
};
