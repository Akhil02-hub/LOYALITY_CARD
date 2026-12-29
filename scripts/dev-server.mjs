#!/usr/bin/env node
/* Zero-dependency local dev server for the static site + /api functions.
 *
 *   npm run dev            → http://127.0.0.1:3000
 *   PORT=5500 npm run dev  → custom port
 *
 * Replaces the need for `vercel dev` just to preview locally. It:
 *  • loads .env and .env.local into process.env (real env vars win),
 *  • serves only the public static files (see PUBLIC_FILES),
 *  • runs api/*.js Vercel Functions with the same (req, res) signature,
 *  • never serves dotfiles, source, schema, scripts or config secrets.
 */

import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEnvFiles } from './env.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
loadEnvFiles(root, ['.env', '.env.local']);

const port = Number(process.env.PORT || 3000);
// Bind to all interfaces by default so the dev server is reachable from the
// live preview / tunneled host. Set HOST=127.0.0.1 to restrict to localhost.
const host = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return; // keep draining so the client gets a clean 413
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) rejectBody(new Error('BODY_TOO_LARGE'));
      else resolveBody(Buffer.concat(chunks));
    });
    req.on('error', rejectBody);
  });
}

async function handleApi(req, res, pathname) {
  const name = pathname.slice('/api/'.length);
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return sendJson(res, 404, { error: 'NOT_FOUND' });

  const file = join(root, 'api', `${name}.js`);
  if (!existsSync(file)) return sendJson(res, 404, { error: 'NOT_FOUND' });

  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    if (err?.message === 'BODY_TOO_LARGE') {
      return sendJson(res, 413, { error: 'BODY_TOO_LARGE', message: 'Request body is too large.' });
    }
    throw err;
  }
  if (raw.length) {
    const text = raw.toString('utf8');
    try {
      const parsed = JSON.parse(text);
      // Objects/arrays are passed as parsed JSON (like Vercel). Primitives
      // keep their raw text so the handler's body reader can report
      // INVALID_BODY instead of re-parsing "%s" as invalid JSON.
      req.body = parsed !== null && typeof parsed === 'object' ? parsed : text;
    } catch {
      req.body = text;
    }
  } else {
    req.body = undefined;
  }

  try {
    const mod = await loadApiModule(file, name);
    if (typeof mod.default !== 'function') {
      return sendJson(res, 500, { error: 'INVALID_FUNCTION' });
    }
    await mod.default(req, res);
    if (!res.writableEnded) res.end();
  } catch (err) {
    console.error(`[dev] /api/${name} failed:`, err);
    if (!res.headersSent) sendJson(res, 500, { error: 'INTERNAL_ERROR' });
    else if (!res.writableEnded) res.end();
  }
}

// Keep one module instance per endpoint while the file is unchanged so
// in-memory state (login rate limits, DB pools) behaves like Vercel. Editing
// the endpoint file reloads it on the next request without a server restart.
const apiModules = new Map();

async function loadApiModule(file, name) {
  const mtime = statSync(file).mtimeMs;
  const cached = apiModules.get(file);
  if (cached && cached.mtime === mtime) return cached.mod;

  const mod = await import(`${pathToFileURL(file).href}?t=${mtime}`);
  apiModules.set(file, { mtime, mod });
  console.log(`[dev] loaded /api/${name}`);
  return mod;
}

// Only the files that make up the public site are served. Everything else in the
// repository (source scripts, SQL schema, package files, docs, .env, .git, …) is
// private and must return 404 even if someone guesses or encodes its path.
const PUBLIC_FILES = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/style.css', 'style.css'],
  ['/app.js', 'app.js'],
  ['/terms.html', 'terms.html'],
  ['/admin/', 'admin/index.html'],
  ['/admin/index.html', 'admin/index.html'],
  ['/admin/admin.css', 'admin/admin.css'],
  ['/admin/admin.js', 'admin/admin.js'],
  ['/vendor/qrcode.min.js', 'vendor/qrcode.min.js'],
]);

function handleStatic(req, res, pathname, search) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  // Mirrors the /terms -> /terms.html redirect in vercel.json (permanent: true → 301).
  if (pathname === '/terms') {
    res.writeHead(301, { Location: `/terms.html${search}`, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Moved Permanently');
    return;
  }

  // Mirrors the /admin -> /admin/ redirect in vercel.json.
  if (pathname === '/admin') {
    res.writeHead(302, { Location: `/admin/${search}`, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Found');
    return;
  }

  const rel = PUBLIC_FILES.get(pathname);
  if (!rel) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const target = resolve(root, rel);
  if (target !== root && !target.startsWith(root + sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (!existsSync(target) || !statSync(target).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const stat = statSync(target);
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME[extname(target).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(target);
  stream.on('error', err => {
    console.error('[dev] read failed:', err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
}

const server = createServer(async (req, res) => {
  try {
    // Prefix the raw request target instead of letting `new URL()` treat
    // `//foo` as a protocol-relative host. This keeps path routing unambiguous.
    const rawTarget = req.url || '/';
    const requestUrl = new URL(`http://localhost${rawTarget.startsWith('/') ? rawTarget : `/${rawTarget}`}`);
    let pathname;
    try {
      pathname = decodeURIComponent(requestUrl.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    // Vercel Functions receive the parsed query string on req.query; the API
    // handlers rely on it for ?action=... and ?slug=... on GET requests.
    req.query = Object.fromEntries(requestUrl.searchParams);

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
      return;
    }

    handleStatic(req, res, pathname, requestUrl.search);
  } catch (err) {
    console.error('[dev] request failed:', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'INTERNAL_ERROR' });
    else if (!res.writableEnded) res.end();
  }
});

server.listen(port, host, () => {
  console.log(`Omni Loyalty dev server listening on ${host}:${port}`);
  console.log(`Customer card:         http://127.0.0.1:${port}/`);
  console.log(`Admin dashboard:       http://127.0.0.1:${port}/admin/`);
});
