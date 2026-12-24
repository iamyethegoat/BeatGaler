'use strict';

// P5 · Plan access: the one place that answers what a user's plan allows (Account, /plans, catalog quotas, PROJECT).
// PostgreSQL (subscription projection + grants) is the authority; without a pool only the legacy JSON projection answers.

const { resolveBillingAccess } = require('./billing-access-resolver');
const {
  FAIR_USE_MAX_BEATS, FAIR_USE_YOUTUBE_PER_DAY, FAIR_USE_YOUTUBE_PER_MONTH, FAIR_USE_QUICK_PACKS, FAIR_USE_QUICK_PACK_BEATS,
} = require('./plan-definitions');
const { publicPlanState } = require('./plans');
const { betaDates, createBetaService } = require('./beta-testers');
const { getRuntimeEnv } = require('./runtime-env');

function publicPlanFromAccess(access, initialCheckoutAllowed = false) {
  const source = access.accessSources
    .filter(item => item.planId === access.effectivePlanId)
    .reduce((longest, item) => item.validUntil > longest.validUntil ? item : longest, access.accessSources[0]);
  const publicAccess = {
    commercialPlanId: access.commercialPlanId,
    commercialAccessPlanId: access.commercialAccessPlanId,
    commercialAccessState: access.commercialAccessState,
    effectivePlanId: access.effectivePlanId,
    label: access.label,
    capabilities: access.capabilities,
    quotas: access.quotas,
    // Access keeps grant IDs and source keys internally. Account only needs
    // the applied source and its access window.
    accessSources: access.accessSources.map(item => ({
      type: item.type, mode: item.mode, planId: item.planId,
      source: item.source || null, validUntil: item.validUntil,
    })),
    nextRecalculationAt: access.nextRecalculationAt,
    billing: {
      providerStatus: access.billing.providerStatus,
      paidThrough: access.billing.paidThrough,
      pastDueAt: access.billing.pastDueAt,
      graceUntil: access.billing.graceUntil,
      currentPeriodEnd: access.billing.currentPeriodEnd,
      endedAt: access.billing.endedAt,
      cancelAtPeriodEnd: access.billing.cancelAtPeriodEnd,
      nextPlanId: access.billing.nextPlanId,
      interval: access.billing.interval,
      nextInterval: access.billing.nextInterval,
      nextPlanEffectiveAt: access.billing.nextPlanEffectiveAt,
    },
  };
  return {
    // These aliases preserve the existing Account and Settings response shape.
    // The commercial plan comes from the subscription projection, never Auth planState.
    base_plan_id: access.commercialPlanId,
    effective_plan_id: access.effectivePlanId,
    label: access.label,
    effective_until: source.validUntil,
    initial_checkout_allowed: initialCheckoutAllowed,
    access_source: source.source || source.mode,
    entitlements: access.capabilities,
    quotas: access.quotas,
    access: publicAccess,
  };
}

// One user's subscription projection and grants, read on a pool or on a transaction client (billing reconciliation;
// hence one query after the other), resolved at the instant `clock()` gives once the rows are read.
async function readUserAccess(db, userId, clock) {
  const subscription = (await db.query('SELECT * FROM billing_subscription_state WHERE user_id=$1', [userId])).rows[0] || null;
  const grants = (await db.query('SELECT * FROM entitlements WHERE user_id=$1 ORDER BY starts_at,id', [userId])).rows;
  return { subscription, grants, access: resolveBillingAccess({ subscription, grants, now: clock() }) };
}

// What anyone may see of an account's plan on its public profile: the name of a paid plan (null on Free: it is not said) and whether
// it is a beta tester today. Nothing about payments, dates or sources.
async function publicPlanTag(db, userId, clock = Date.now) {
  const { grants, access } = await readUserAccess(db, userId, clock);
  const beta = betaDates(grants);
  return { label: access.effectivePlanId === 'free' ? null : access.label, betaTester: Boolean(beta && clock() <= beta.ends_at) };
}

// Catalog quotas. A commercial quota without limit (null) is admitted up to the fair-use cap: the catalog never runs without a ceiling.
function catalogLimits(access) {
  return {
    maxBeats: access?.quotas?.max_beats ?? FAIR_USE_MAX_BEATS,
    youtubePerDay: access?.quotas?.youtube_uploads_per_day ?? FAIR_USE_YOUTUBE_PER_DAY,
    youtubePerMonth: access?.quotas?.youtube_uploads_per_month ?? FAIR_USE_YOUTUBE_PER_MONTH,
    maxPacks: access?.quotas?.max_quick_packs ?? FAIR_USE_QUICK_PACKS,
    maxPackBeats: access?.quotas?.max_quick_pack_beats ?? FAIR_USE_QUICK_PACK_BEATS,
  };
}

// PROJECT: the plan must allow upload_project with a positive byte ceiling (the former project-access.js retired in E2-D5).
function projectAllowance(access) {
  const maxBytes = access && access.quotas ? access.quotas.max_project_zip_bytes : null;
  if (!access || !access.capabilities || !access.capabilities.upload_project || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw Object.assign(new Error('PROJECT upload is not available on this plan.'), { code: 'PROJECT_UPLOAD_DENIED', status: 403 });
  }
  return { maxBytes };
}

function createAccessRuntime({ pool = null, now = Date.now, env = {} } = {}) {
  const db = typeof pool?.query === 'function' ? pool : null;
  function load(user) {
    const userId = String(user?.id || '').trim();
    if (!userId) throw new Error('Access requires an authenticated user.');
    return readUserAccess(db, userId, now);
  }
  async function resolveUserAccess(user) {
    return db ? (await load(user)).access : null;
  }
  async function resolveUserPlan(user) {
    if (!db) return publicPlanState(user); // JSON-only legacy development mode.
    const { subscription, grants, access } = await load(user);
    const initialCheckoutAllowed = !subscription?.provider_subscription_id ||
      (subscription.ended_at && new Date(subscription.ended_at).getTime() <= now());
    const beta = betaDates(grants);
    // `beta`: only for a beta tester (now or once), with the dates the Web's beta notices and prices follow.
    return { ...publicPlanFromAccess(access, Boolean(initialCheckoutAllowed)), ...(beta ? { beta } : {}) };
  }
  return Object.freeze({
    usesPostgres: Boolean(db),
    // Beta links and their redemption (beta-testers.js) live with the plan grants they create; null without PostgreSQL.
    beta: db && typeof db.connect === 'function' ? createBetaService({ pool: db, env, now }) : null,
    resolveUserAccess,
    resolveUserPlan,
    catalogAccess: async userId => catalogLimits(await resolveUserAccess({ id: userId })),
    projectAccess: async userId => projectAllowance(await resolveUserAccess({ id: userId })),
  });
}

let runtime = createAccessRuntime();

module.exports = {
  readUserAccess,
  publicPlanTag,
  catalogLimits,
  projectAllowance,
  createAccessRuntime,
  configure: ({ pool = null } = {}) => { runtime = createAccessRuntime({ pool, env: getRuntimeEnv() }); },
  beta: () => runtime.beta,
  usesPostgresAccess: () => runtime.usesPostgres,
  resolveUserAccess: user => runtime.resolveUserAccess(user),
  resolveUserPlan: user => runtime.resolveUserPlan(user),
  catalogAccess: userId => runtime.catalogAccess(userId),
  projectAccess: userId => runtime.projectAccess(userId),
};
