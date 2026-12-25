'use strict';

// /image/fetch: brings an image from the internet for a cover (a dragged URL, or the image a page announces) as a data
// URL. Only public http/https addresses; every redirect and every resolved image is checked again.

const https = require('node:https');
const http = require('node:http');
const net = require('node:net');
const dns = require('node:dns').promises;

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
    return value === "::1" || value === "::" || /^(?:fc|fd|fe[89ab])/.test(value);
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
        // An invalid location rejects this promise instead of throwing outside it.
        try {
          const next = new URL(response.headers.location, url).toString();
          fetchRemoteImageDataUrl(next, redirectsLeft - 1, pageResolveLeft).then(resolve, reject);
        }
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

const createImageImportHandler = ({ getUser }) => async (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: "Session expired. Sign in again." });
  const url = String(req.body?.url || "").trim();
  if (!url) return res.status(400).json({ error: "Image URL is required." });

  try {
    const dataUrl = await fetchRemoteImageDataUrl(url);
    res.json({ ok: true, data_url: dataUrl });
  } catch (error) {
    res.status(400).json({ error: `Could not import internet image: ${error?.message || error}` });
  }
};

module.exports = { createImageImportHandler };
