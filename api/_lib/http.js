const MAX_BODY_BYTES = 1024 * 1024;

export function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

export function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function parseJsonBody(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
}

function assertObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw httpError(400, 'INVALID_BODY', 'Request body must be a JSON object.');
  }
  return value;
}

/**
 * Read the request body as a JSON object. Vercel pre-parses JSON bodies into
 * req.body; when the raw stream is still unread we read it ourselves.
 */
export async function readBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
      if (Buffer.byteLength(req.body) > MAX_BODY_BYTES) {
        throw httpError(413, 'BODY_TOO_LARGE', 'Request body is too large.');
      }
      return assertObject(parseJsonBody(req.body));
    }
    return assertObject(req.body);
  }

  // Drain oversized bodies instead of aborting the stream mid-request: the
  // client gets a clean 413 JSON response and the connection stays reusable.
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    if (tooLarge) continue;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(buf);
  }
  if (tooLarge) throw httpError(413, 'BODY_TOO_LARGE', 'Request body is too large.');
  const raw = Buffer.concat(chunks).toString('utf8');
  return assertObject(parseJsonBody(raw));
}

// 5xx codes whose messages are safe to return to the client because they describe
// a deployment/configuration problem (no stack traces, no internals). Unexpected
// 5xx errors still fall back to the generic message so internals are never leaked.
const SAFE_5XX_CODES = new Set(['NOT_CONFIGURED', 'BUSINESS_NOT_FOUND', 'INVALID_TARGET']);

export function wrap(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (res.writableEnded) return;
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599
        ? err.status
        : 500;
      const code = err?.code || 'INTERNAL_ERROR';
      const message = status >= 500 && !SAFE_5XX_CODES.has(code)
        ? 'Something went wrong. Please try again.'
        : err.message;
      if (status >= 500) console.error('[api]', err);
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, status, { error: code, message });
    }
  };
}
