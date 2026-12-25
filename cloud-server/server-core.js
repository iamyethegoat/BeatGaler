// BeatGaler Cloud — backend/control plane.
//
// The long-lived bot/manager/MASTER secrets live only here. Clients never receive a bot token: the browser gets a
// temporary credential bound to the bot key, and file bytes travel browser <-> storage directly, never through here.
//
// Started only by server.js (cloud-boot): PostgreSQL is the only account authority. Accounts, sessions, installations
// and vaults are never kept here; every account route belongs to the modules of A and B that server.js composed
// (cloud-account-composition.js) and that are mounted below, before the app-wide session resolver and JSON parser.

const express = require("express");
const crypto = require("crypto");
const https = require("https");
const http = require("http");
const net = require("net");
const dns = require("dns").promises;

const directTransport = require("./direct-transport-control");

const { CODE_POLICY, publicPlanCatalog } = require("./plans");
const accessRuntime = require("./access-runtime");
const webBillingRuntime = require("./billing-web-runtime");
const webCheckoutRuntime = require("./billing-web-checkout-runtime");
const { createCheckoutHandlers } = require("./billing-web-checkout-route");
const webPortalRuntime = require("./billing-web-portal-runtime");
const { createPortalHandlers } = require("./billing-web-portal-route");
const { actorOf } = require("./identity-authority");
const webhookRuntime = require("./billing-webhook-runtime");
const { installPolarWebhookRoute } = require("./billing-webhook-route");
const { createPlanCatalogHandler } = require("./billing-plan-catalog-route");
const { createPlanMeHandler } = require("./access-consumer-handlers");
const { requestSession, sendSessionUnavailable, sessionVault } = require("./session-authority");
const { mountAccountModules } = require("./account-modules-mount");

const PORT = process.env.PORT || 4000;

const cloudBoot = require('./cloud-boot').takeCloudBoot(); const bootGuards = cloudBoot.guards; const app = express(); require('./account-route-guards').mountAccountRouteGuards(app, undefined, bootGuards);
const { account, identity } = cloudBoot;
const { sessions, security } = account;
// Before any CORS header is written: it adds the session/CSRF headers and credentials to the CORS answer.
app.use(security.cors);
const { operationsRuntime } = require('./operations-runtime');
const { recordError, withErrorContext } = require('./error-log');

// Diagnostic request IDs. Never logs bot tokens or file contents.
app.use((req, res, next) => {
  const requestId = crypto.randomBytes(4).toString("hex");
  req.beatgalerRequestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  const started = Date.now();
  res.on("finish", () => {
    operationsRuntime.recordHttp({ statusCode: res.statusCode, durationMs: Date.now() - started,
      authRoute: req.path.startsWith('/auth/'), path: req.path });
    if (res.statusCode >= 400) {
      console.log(
        `[http ${requestId}] ${req.method} ${req.path} -> ${res.statusCode} ` +
        `${Date.now() - started}ms`
      );
    }
  });
  withErrorContext({ requestId, req }, next);
});

const ALLOWED_ORIGINS = new Set(String(process.env.BEATGALER_ALLOWED_ORIGINS || "").split(",").map(value => value.trim()).filter(Boolean));
// The Web origins (outside production, also localhost): CORS and the share API below use the same rule.
const isAllowedOrigin = origin => ALLOWED_ORIGINS.has(origin) || (process.env.NODE_ENV !== "production" && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin));
app.use((req, res, next) => {
  const origin = String(req.headers.origin || "");
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Idempotency-Key, If-Match, If-None-Match, X-Catalog-Era, X-Catalog-Epoch, X-BeatGaler-Installation-Id, X-BeatGaler-CSRF, X-BeatGaler-Project-Operation, X-BeatGaler-Project-Session, X-BeatGaler-Project-Generation, X-BeatGaler-Project-Beat, X-BeatGaler-Project-Kind, X-BeatGaler-Project-Thread, X-BeatGaler-Share");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});
// Ola 3: the public share API (no session, no cookie, no CSRF) goes before the account modules and the session resolver.
require('./catalog-boot').mountShare(app, cloudBoot.catalog, { isAllowedOrigin });

installPolarWebhookRoute(app, express, { currentInbox: webhookRuntime.current });
// E5 · P10 (unión 2): the account modules of A and B, mounted ONCE, before the app-wide session resolver and parser:
// each route runs its own chain (IP quota → fields → session → CSRF → bounded parser → body → target quota → command).
mountAccountModules(app, { identity, modules: account.modules });
// The single session resolver for every other route (one authority read per request with a credential).
app.use(security.requestMiddleware);
// E75: el ticket del MAIN de prefijos lleva una entrada de metadatos por beat (sin bytes de audio): límite propio, acotado.
app.use('/catalog/v1/prefix-packs/main', express.json({ limit: '6mb' }));
app.use(express.json({ limit: "256kb" }));
// T06: API nativa /catalog/v1 (solo lectura + provision). Sin autoridad configurada responde 503 CATALOG_UNAVAILABLE.
// T16: rondas, medios, purge y transferencias montados; sin gateway real responden 503 TRANSFER_UNAVAILABLE / jobs en reintento (fail-closed).
require('./catalog-boot').mountCatalog(app, (req, res) => authenticatedUser(req, res), cloudBoot.catalog);

const eventStreams = require("./cloud-event-streams").createEventStreams({ sessions, authenticatedInstallation, safeRequestId });
app.post("/events/ticket", eventStreams.issueTicket);
app.get("/events", eventStreams.open);

// The user of the request: only the session the resolver accepted names it. Nothing else of the account is kept here.
function sessionUser(req) {
  const session = requestSession(req);
  return session ? { id: String(session.userId) } : null;
}

// The vault that PostgreSQL returned together with the request's session, or null.
function requestVault(req) {
  return sessionVault(requestSession(req)?.record);
}

// ── Security boundary v1 ────────────────────────────────────────────────────
// The browser/Desktop may REQUEST an operation, but only the backend decides
// whether the signed-in account owns the installation and may access its data.
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;

function safeRequestId(value, field = "id") {
  const text = String(value || "").trim();
  if (!SAFE_ID_RE.test(text)) throw Object.assign(new Error(`${field} is invalid.`), { status: 400 });
  return text;
}

function authenticatedUser(req, res) {
  const user = sessionUser(req);
  if (!user) {
    res.status(401).json({ error: "Session expired. Sign in again." });
    return null;
  }
  return user;
}

function authenticatedInstallation(req, res) {
  const user = authenticatedUser(req, res);
  if (!user) return null;
  let installationId;
  try {
    installationId = safeRequestId(
      req.body?.beatgalerUserId || req.query?.beatgalerUserId || req.headers["x-beatgaler-installation-id"],
      "installationId",
    );
  } catch (error) {
    res.status(400).json({ error: error.message });
    return null;
  }
  // The query that resolved the session also checked that its user owns its installation. No other one is authorized.
  const { installation_id: own, installation_linked_at: linkedAt } = requestSession(req).record;
  if (installationId !== own || !linkedAt) {
    res.status(403).json({ error: "This installation is not authorized for the signed-in account." });
    return null;
  }
  return { user, linkedAt, beatgalerUserId: installationId };
}

// ── BeatGaler account authentication ─────────────────────────────────────
// Ola 2: storage is the shared drawers, not a MASTER group per account, so the health has no storage mode.
app.get("/auth/health", (_req, res) => {
  res.json({ ok: true, account_auth: true });
});

function privateOrLocalIp(address) {
  const value = String(address || "").toLowerCase();
  if (net.isIPv4(value)) {
    const [a, b] = value.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224;
  }
  if (net.isIPv6(value)) {
    return value === "::1" || value === "::" || value.startsWith("fc") || value.startsWith("fd") || value.startsWith("fe8") || value.startsWith("fe9") || value.startsWith("fea") || value.startsWith("feb");
  }
  return true;
}

async function assertPublicImageUrl(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl || "")); }
  catch { throw new Error("Invalid image URL."); }
  if (!/^https?:$/.test(url.protocol)) throw new Error("Only http/https image URLs are supported.");
  if (!url.hostname || url.username || url.password) throw new Error("Invalid image URL.");
  if (/^(localhost|.*\.localhost)$/i.test(url.hostname)) throw new Error("Local image URLs are not allowed.");

  const records = await dns.lookup(url.hostname, { all: true, verbatim: true });
  if (!records.length || records.some(record => privateOrLocalIp(record.address))) {
    throw new Error("Private or local image URLs are not allowed.");
  }
  return url;
}

function decodeInternetImageHtml(value) {
  return String(value || "")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function resolveInternetImageFromHtml(html, baseUrl) {
  const patterns = [
    /<meta[^>]+property=["']og:image:secure_url["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image:secure_url["']/i,
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
    /<meta[^>]+name=["']twitter:image(?::src)?["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image(?::src)?["']/i,
    /<img[^>]+(?:src|data-src|data-original|data-lazy-src)=["']([^"']+)["']/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (!match?.[1]) continue;
    try {
      return new URL(decodeInternetImageHtml(match[1]), baseUrl).toString();
    } catch {}
  }
  return null;
}

async function fetchRemoteImageDataUrl(rawUrl, redirectsLeft = 3, pageResolveLeft = 1) {
  const url = await assertPublicImageUrl(rawUrl);
  const transport = url.protocol === "https:" ? https : http;
  const maxImageBytes = 15 * 1024 * 1024;
  const maxHtmlBytes = 2 * 1024 * 1024;

  return await new Promise((resolve, reject) => {
    const request = transport.get(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 BeatGaler/0.2",
        "Accept": "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.9,text/html;q=0.8,*/*;q=0.1",
      },
      timeout: 10000,
    }, response => {
      const status = Number(response.statusCode || 0);
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        if (redirectsLeft <= 0) return reject(new Error("Too many image redirects."));
        // X139: an invalid location rejects this promise instead of throwing outside it.
        try { fetchRemoteImageDataUrl(new URL(response.headers.location, url).toString(), redirectsLeft - 1, pageResolveLeft).then(resolve, reject); }
        catch (error) { reject(error); }
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        return reject(new Error(`Image server returned HTTP ${status}.`));
      }

      const contentType = String(response.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      const isImage = contentType.startsWith("image/");
      const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml");
      if (!isImage && !isHtml) {
        response.resume();
        return reject(new Error(`The dragged URL returned unsupported content (${contentType || "unknown"}).`));
      }

      const maxBytes = isImage ? maxImageBytes : maxHtmlBytes;
      const contentLength = Number(response.headers["content-length"] || 0);
      if (contentLength > maxBytes) {
        response.resume();
        return reject(new Error(isImage ? "Internet image is larger than 15 MB." : "Internet page is too large to inspect."));
      }

      const chunks = [];
      let total = 0;
      response.on("data", chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          response.destroy(new Error(isImage ? "Internet image is larger than 15 MB." : "Internet page is too large to inspect."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        const data = Buffer.concat(chunks);
        if (!data.length) return reject(new Error(isImage ? "Internet image was empty." : "Internet page was empty."));

        if (isImage) {
          resolve(`data:${contentType};base64,${data.toString("base64")}`);
          return;
        }

        if (pageResolveLeft <= 0) {
          reject(new Error("The dragged page did not resolve to an image."));
          return;
        }

        const imageUrl = resolveInternetImageFromHtml(data.toString("utf8"), url.toString());
        if (!imageUrl) {
          reject(new Error("No image was found on the dragged web page."));
          return;
        }

        // Re-enter the same guarded fetch path. assertPublicImageUrl() runs for
        // the resolved image too, so Pinterest/page resolution cannot bypass
        // BeatGaler's private/local-network URL protection.
        fetchRemoteImageDataUrl(imageUrl, 3, pageResolveLeft - 1).then(resolve, reject);
      });
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("Internet image download timed out.")));
    request.on("error", reject);
  });
}

app.get("/plans/catalog", createPlanCatalogHandler({
  usesPostgresAccess: accessRuntime.usesPostgresAccess,
  webPlanCatalog: () => webBillingRuntime.planCatalog().map(plan => ({
    ...plan, checkout_available: plan.checkout_available && webCheckoutRuntime.status().ready,
  })),
  legacyPlanCatalog: publicPlanCatalog,
  codePolicy: CODE_POLICY,
}));

// /billing/beta/*: redeeming a beta link, and the owner's links (the plan tells the Web who the owner is).
const betaRoutes = require("./beta-testers").mountBetaRoutes(app, { getUser: sessionUser, service: accessRuntime.beta });
app.get("/plans/me", createPlanMeHandler({ getUser: sessionUser, resolveUserPlan: betaRoutes.planOf(accessRuntime.resolveUserPlan) }));

const webCheckoutHandlers = createCheckoutHandlers({ getUser: sessionUser, getActor: actorOf, currentCheckout: webCheckoutRuntime.current });
app.post("/billing/checkout", webCheckoutHandlers.create);
app.get("/billing/checkout/:requestId", webCheckoutHandlers.get);
const webPortalHandlers = createPortalHandlers({ getUser: sessionUser, getActor: actorOf, currentPortal: webPortalRuntime.current });
app.get("/billing/portal/availability", webPortalHandlers.availability);
app.post("/billing/portal", webPortalHandlers.create);

app.post("/image/fetch", async (req, res) => {
  const user = sessionUser(req);
  if (!user) return res.status(401).json({ error: "Session expired. Sign in again." });
  const url = String(req.body?.url || "").trim();
  if (!url) return res.status(400).json({ error: "Image URL is required." });

  try {
    const dataUrl = await fetchRemoteImageDataUrl(url);
    res.json({ ok: true, data_url: dataUrl });
  } catch (error) {
    res.status(400).json({ error: `Could not import internet image: ${error?.message || error}` });
  }
});

// ── Fase 6/7: BeatGaler pide iniciar la conexión ──
app.post("/telegram/connect/start", (req, res) => {
  const auth = authenticatedInstallation(req, res);
  if (!auth) return;
  // Telegram identity linking is no longer part of the product architecture. The account's vault is its storage anchor.
  if (requestVault(req)) {
    return res.json({ connected: true, storage_ready: true, manager_only: true });
  }
  return res.status(409).json({ error: "Sign in to BeatGaler to prepare private cloud storage." });
});

// Runtime Telegram transport health. A LOCAL Bot API process can keep answering
// getChat/getMe from its own state after the PC loses Internet, so those calls
// are not enough to decide whether BeatGaler is truly online. Probe Telegram's
// public edge first, then (for linked accounts) verify the local Bot API too.
// Only an in-flight probe is shared; we deliberately do not cache a positive
// result across app restarts/Wi-Fi changes.
let telegramReachabilityProbe = { pending: null };

function telegramPublicEdgeReachable(timeoutMs = 1800) {
  if (telegramReachabilityProbe.pending) return telegramReachabilityProbe.pending;
  telegramReachabilityProbe.pending = new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      telegramReachabilityProbe.pending = null;
      resolve(value === true);
    };
    const req = https.request({
      hostname: "api.telegram.org",
      port: 443,
      path: "/",
      method: "HEAD",
      timeout: timeoutMs,
      headers: { "User-Agent": "BeatGaler-Connectivity-Probe/1" },
    }, response => {
      response.resume();
      // Any HTTP response proves DNS/TLS/route reachability to Telegram.
      finish(true);
    });
    req.on("timeout", () => { req.destroy(); finish(false); });
    req.on("error", () => finish(false));
    req.end();
  });
  return telegramReachabilityProbe.pending;
}

async function telegramTransportReachable() {
  // 001BeatGaler is manager-only and is intentionally not a vault member, so
  // reachability must not be tested through that bot. The Direct session start
  // performs the authoritative MASTER + transport-bot vault check.
  return telegramPublicEdgeReachable();
}

// ── Fase 9: BeatGaler pregunta cada pocos segundos si ya se conectó ──
app.get("/telegram/connect/status", async (req, res) => {
  const auth = authenticatedInstallation(req, res);
  if (!auth) return;
  const { linkedAt } = auth;
  let user;
  // The account's name comes from the authority (P9-B profile of the request's own session), never from a local copy.
  try { ({ user } = await sessions.accounts.profile(actorOf(req))); }
  catch (error) { return sendSessionUnavailable(res, error); }
  const vault = requestVault(req);
  const reachable = await telegramTransportReachable();
  return res.json({
    connected: true,
    reachable,
    telegram_username: user.username,
    beatgaler_account_id: user.id,
    beatgaler_username: user.username,
    connected_at: linkedAt.getTime(),
    storage_ready: !!vault,
    storage_chat_title: vault?.title || user.username,
  });
});

// ── Direct transport pool: operator diagnostic (admin key, or loopback outside production) ──
app.get("/transport/status", (req, res) => {
  const configuredKey = String(process.env.BEATGALER_ADMIN_KEY || "");
  const suppliedKey = String(req.headers["x-beatgaler-admin-key"] || "");
  const remote = String(req.socket?.remoteAddress || "");
  const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const adminMatch = configuredKey && suppliedKey && configuredKey.length === suppliedKey.length && crypto.timingSafeEqual(Buffer.from(configuredKey), Buffer.from(suppliedKey));
  if (!adminMatch && !(process.env.NODE_ENV !== "production" && loopback)) {
    return res.status(404).json({ error: "Not available." });
  }
  try {
    const pool = directTransport.poolStatus();
    res.json({ ok: true, direct: pool.configured, bots: pool.bots });
  } catch (_error) {
    res.status(503).json({ ok: false, direct: false, error: "Cloud transport status is unavailable." });
  }
});

exports.listenCloudServer = () => require("./runtime-operability").listenWithRuntime(app, bootGuards.entries.runtime, PORT, "0.0.0.0", () => {
  console.log(`BeatGaler Cloud API escuchando en http://0.0.0.0:${PORT}`);
  console.log(`Transport: Telegram Direct MTProto (MASTER + managed bot pool)`);
});

// 001BeatGaler has no runtime connection here. It is used only as the manager
// credential for Managed Bot token issuance/rotation in direct-transport-control.js.
console.log("[manager] 001BeatGaler manager-only: no polling, no commands, no vault membership, no data plane");

// Final diagnostic error handler. Keeps unexpected upload/middleware failures
// machine-readable so the desktop can show the real cause in its red ! panel.
app.use((err, req, res, next) => {
  const requestId = req.beatgalerRequestId || "unknown";
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return next(err);
  const message = err?.message || String(err || "Unknown server error");
  const status =
    err?.code === "LIMIT_FILE_SIZE" ? 413 :
    Number.isInteger(Number(err?.status || err?.statusCode)) && Number(err.status || err.statusCode) >= 400 && Number(err.status || err.statusCode) < 500 ? Number(err.status || err.statusCode) :
    500;
  if (status >= 500) recordError("http", err);
  else console.error(`[http ${requestId}] rejected:`, err?.code || err?.type || err?.name || "ERROR");

  res.status(status).json({
    error: status >= 500 ? `BeatGaler Cloud request failed [${requestId}].` : message,
    request_id: requestId,
  });
});
