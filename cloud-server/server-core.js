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
const { requestSession } = require("./session-authority");
const { mountAccountModules } = require("./account-modules-mount");

const PORT = process.env.PORT || 4000;

const cloudBoot = require('./cloud-boot').takeCloudBoot(); const bootGuards = cloudBoot.guards; const app = express(); require('./account-route-guards').mountAccountRouteGuards(app, undefined, bootGuards);
const { account, identity } = cloudBoot;
const { sessions, security } = account;
// Before any CORS header is written: it adds the session/CSRF headers and credentials to the CORS answer.
app.use(security.cors);
const { operationsRuntime } = require('./operations-runtime');

// Diagnostic request IDs. Never logs bot tokens or file contents.
app.use((req, res, next) => {
  const requestId = crypto.randomBytes(4).toString("hex");
  req.beatgalerRequestId = requestId;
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
  next();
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
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Idempotency-Key, If-Match, If-None-Match, X-Catalog-Era, X-Catalog-Epoch, X-BeatGaler-Installation-Id, X-BeatGaler-CSRF, X-BeatGaler-Share");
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

// The user of the request: only the session the resolver accepted names it. Nothing else of the account is kept here.
function sessionUser(req) {
  const session = requestSession(req);
  return session ? { id: String(session.userId) } : null;
}

// The browser may REQUEST an operation, but only the backend decides whether the signed-in account may access its data.
function authenticatedUser(req, res) {
  const user = sessionUser(req);
  if (!user) {
    res.status(401).json({ error: "Session expired. Sign in again." });
    return null;
  }
  return user;
}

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
  console.error(`[http ${requestId}] unhandled middleware/server error:`, err?.code || err?.type || err?.name || "ERROR");

  const status =
    err?.code === "LIMIT_FILE_SIZE" ? 413 :
    Number.isInteger(Number(err?.status || err?.statusCode)) && Number(err.status || err.statusCode) >= 400 && Number(err.status || err.statusCode) < 500 ? Number(err.status || err.statusCode) :
    500;

  res.status(status).json({
    error: status >= 500 ? `BeatGaler Cloud request failed [${requestId}].` : message,
    request_id: requestId,
  });
});
