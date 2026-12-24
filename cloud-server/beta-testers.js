'use strict';

// Beta testers (owner, 2026-12-23). The owner creates personal links (beatgaler.com/beta/<code>), each good for one
// account. Redeeming one gives Studio free, without a card, until the beta ends: a grant in `entitlements` that Access
// resolves like any other (the higher of grant and subscription wins). After the beta, whoever held a place can buy with the
// beta discount of Polar during a short window (discountOpen, used by the checkout). Which products it covers is Polar's.
// Every date of the beta lives here; the Web receives them in /plans/me (betaDates).

const crypto = require('crypto');

const BETA = Object.freeze({
  /** The beta's last instant: no link is redeemed from here on, and every grant expires here. */
  endsAt: Date.parse('2027-03-31T23:59:59Z'),
  /** From here the app reminds a beta tester that the beta is ending. */
  noticeFrom: Date.parse('2027-03-18T00:00:00Z'),
  /** The discount window: [discountFrom, discountUntil). Its last day is April 14 (UTC). */
  discountFrom: Date.parse('2027-04-01T00:00:00Z'),
  discountUntil: Date.parse('2027-04-15T00:00:00Z'),
  /** The plan a place gives (not the ones the discount covers): Studio. */
  planId: 'highest_paid',
  source: 'beta_tester',
});
const CODE_RE = /^[a-z0-9]{10}$/;
// No look-alikes (0/o, 1/l/i): the owner may read a code aloud. 31^10 codes: not guessable.
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const newCode = () => Array.from({ length: 10 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
const refused = (code, status, message) => Object.assign(new Error(message), { code, status });

/** The beta discount can be used at this instant. */
const discountOpen = at => at >= BETA.discountFrom && at < BETA.discountUntil;

/** What /plans/me tells the Web about a beta tester (now or once): the dates its notices and prices follow. Null for anyone else. */
function betaDates(grants) {
  if (!Array.isArray(grants) || !grants.some(grant => grant?.source === BETA.source)) return null;
  return { ends_at: BETA.endsAt, notice_from: BETA.noticeFrom, discount_from: BETA.discountFrom, discount_until: BETA.discountUntil };
}

/** Whether the account holds or held a beta place (an expired grant still counts). `db`: a pool or a transaction client. */
async function isBetaTester(db, userId) {
  return (await db.query('SELECT 1 FROM entitlements WHERE user_id=$1 AND source=$2 LIMIT 1', [userId, BETA.source])).rowCount > 0;
}

async function inTransaction(pool, action) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Redeems a personal beta link for a full account. → { result: 'ok' | 'invalid' | 'ended', until }.
 * 'invalid': no such link, or another account used it. A link is used once: the UPDATE takes it only while it is free, so
 * of two accounts at the same time one gets it. An account that already is a beta tester hears 'ok' and uses no link.
 */
async function redeemBetaLink(pool, userId, rawCode, now = Date.now) {
  const id = String(userId || '').trim();
  if (!id) throw new Error('A beta place requires an authenticated user.');
  const code = String(rawCode || '').trim().toLowerCase();
  const until = BETA.endsAt;
  return inTransaction(pool, async client => {
    // One claim at a time per account (a double click, two tabs, two links).
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('beatgaler:beta-tester:' || $1, 0))", [id]);
    if (await isBetaTester(client, id)) return { result: 'ok', until };
    const at = now();
    if (at >= BETA.endsAt) return { result: 'ended', until };
    if (!CODE_RE.test(code)) return { result: 'invalid', until };
    // A provisional account (a sign-up not finished) is not an account yet: it uses no link.
    const account = await client.query('SELECT 1 FROM users WHERE id=$1 AND provisional_id IS NULL', [id]);
    if (account.rowCount !== 1) throw refused('BETA_ACCOUNT_INVALID', 409, 'This account cannot use a beta link.');
    const taken = await client.query(
      'UPDATE beta_links SET redeemed_by=$2, redeemed_at=$3 WHERE code=$1 AND redeemed_at IS NULL', [code, id, new Date(at)]);
    if (taken.rowCount !== 1) return { result: 'invalid', until };
    await client.query(`
      INSERT INTO entitlements(id,user_id,plan_id,source,source_key,starts_at,expires_at,issued_by_actor)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'beta_link')
    `, [`beta_${id}`, id, BETA.planId, BETA.source, code, new Date(at), new Date(until)]);
    return { result: 'ok', until };
  });
}

/** The owner's side: only the accounts listed in BEATGALER_ADMIN_USER_IDS (comma-separated; empty = nobody). */
function adminUserIds(env) {
  return new Set(String(env?.BEATGALER_ADMIN_USER_IDS || '').split(',').map(item => item.trim()).filter(Boolean));
}

async function createBetaLink(pool, adminId) {
  const code = newCode();
  await pool.query('INSERT INTO beta_links(code, created_by) VALUES ($1, $2)', [code, adminId]);
  return { code, created_at: Date.now(), used: false, used_by: null };
}

/** Every link, newest first, with who used it (their @, or their account name before they have one). */
async function listBetaLinks(pool) {
  const { rows } = await pool.query(`
    SELECT l.code, l.created_at, l.redeemed_at, coalesce('@' || p.handle, u.username) AS used_by
    FROM beta_links l
    LEFT JOIN users u ON u.id = l.redeemed_by AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)
    LEFT JOIN catalog_public_profiles p ON p.user_id = l.redeemed_by
    ORDER BY l.created_at DESC, l.code
    LIMIT 500
  `);
  return rows.map(row => ({ code: row.code, created_at: new Date(row.created_at).getTime(), used: row.redeemed_at !== null, used_by: row.used_by || null }));
}

/**
 * POST /billing/beta/claim {code} for any account; GET and POST /billing/beta/links for the owner (anyone else: 404, as if
 * the route did not exist). `service()`: { redeem, links, create, isAdmin } or null when accounts do not live in PostgreSQL.
 * `planOf`: /plans/me's plan with `beta_links: true` for the owner, which is how the Web knows to show the owner's row.
 */
function createBetaHandlers({ getUser, service }) {
  const handle = (admin, action) => async (req, res) => {
    const user = getUser(req);
    if (!user) return res.status(401).json({ error: 'Session expired. Sign in again.' });
    res.setHeader('Cache-Control', 'no-store');
    const beta = service();
    if (admin && !beta?.isAdmin(String(user.id))) return res.status(404).json({ error: 'Not found.', code: 'NOT_FOUND' });
    if (!beta) return res.status(503).json({ error: 'The beta is unavailable.', code: 'BETA_UNAVAILABLE' });
    try {
      return res.json({ ok: true, ...(await action(beta, String(user.id), req)) });
    } catch (error) {
      if (error?.code === 'BETA_ACCOUNT_INVALID') return res.status(409).json({ error: error.message, code: error.code });
      return res.status(500).json({ error: 'The beta request failed.', code: 'BETA_FAILED' });
    }
  };
  return Object.freeze({
    claim: handle(false, async (beta, userId, req) => ({ beta: await beta.redeem(userId, req.body?.code) })),
    links: handle(true, async beta => ({ links: await beta.links() })),
    create: handle(true, async (beta, userId) => ({ link: await beta.create(userId) })),
    planOf: resolveUserPlan => async user => {
      const plan = await resolveUserPlan(user);
      return service()?.isAdmin(String(user.id)) ? { ...plan, beta_links: true } : plan;
    },
  });
}

function createBetaService({ pool, env = {}, now = Date.now }) {
  const admins = adminUserIds(env);
  return Object.freeze({
    isAdmin: userId => admins.has(userId),
    redeem: (userId, code) => redeemBetaLink(pool, userId, code, now),
    links: () => listBetaLinks(pool),
    create: adminId => createBetaLink(pool, adminId),
  });
}

/** Mounts the beta routes on the Cloud's app. `service()`: the configured one (access-runtime). → the handlers (planOf wraps /plans/me). */
function mountBetaRoutes(app, { getUser, service }) {
  const handlers = createBetaHandlers({ getUser, service });
  app.post('/billing/beta/claim', handlers.claim);
  app.get('/billing/beta/links', handlers.links);
  app.post('/billing/beta/links', handlers.create);
  return handlers;
}

module.exports = {
  BETA,
  discountOpen,
  betaDates,
  isBetaTester,
  redeemBetaLink,
  createBetaLink,
  listBetaLinks,
  adminUserIds,
  createBetaHandlers,
  createBetaService,
  mountBetaRoutes,
};
