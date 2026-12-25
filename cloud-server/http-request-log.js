'use strict';

// The first and the last piece of every request: its ID, metrics and log line, and the answer to an unexpected error.

const crypto = require('node:crypto');
const { recordError, withErrorContext } = require('./error-log');
const { operationsRuntime } = require('./operations-runtime');

// Diagnostic request IDs. Never logs bot tokens or file contents.
function requestLog(req, res, next) {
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
}

// Final diagnostic error handler. Keeps unexpected upload/middleware failures
// machine-readable, with the request ID to find them in the log.
function requestErrors(err, req, res, next) {
  const requestId = req.beatgalerRequestId || "unknown";
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return next(err);
  const given = Number(err?.status || err?.statusCode);
  const status = err?.code === "LIMIT_FILE_SIZE" ? 413 : Number.isInteger(given) && given >= 400 && given < 500 ? given : 500;
  if (status >= 500) recordError("http", err);
  else console.error(`[http ${requestId}] rejected:`, err?.code || err?.type || err?.name || "ERROR");

  res.status(status).json({
    error: status >= 500 ? `BeatGaler Cloud request failed [${requestId}].` : err?.message || String(err || "Unknown server error"),
    request_id: requestId,
  });
}

module.exports = { requestErrors, requestLog };
