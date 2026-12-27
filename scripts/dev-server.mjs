#!/usr/bin/env node
/* Zero-dependency local dev server for the static site + /api functions.
 *
 *   npm run dev            → http://127.0.0.1:3000
 *   PORT=5500 npm run dev  → custom port
 *
 * Replaces the need for `vercel dev` just to preview locally. It:
 *  • loads .env and .env.local into process.env (real env vars win),
 *  • serves config.json dynamically from those values,
 *  • runs api/*.js Vercel Functions with the same (req, res) signature,
 *  • blocks dotfiles so .env / .env.local secrets are never served.
 */

import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  loadEnvFiles,
  publicConfigJson,
  readPublicConfig,
  validatePublicConfig,
} from './env.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
loadEnvFiles(root, ['.env', '.env.local']);

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';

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
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        rejectBody(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });
}

async function handleApi(req, res, pathname) {
  const name = pathname.slice('/api/'.length);
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return sendJson(res, 404, { error: 'NOT_FOUND' });

  const file = join(root, 'api', `${name}.js`);
  if (!existsSync(file)) return sendJson(res, 404, { error: 'NOT_FOUND' });

  const raw = await readBody(req);
  if (raw.length) {
    const text = raw.toString('utf8');
    try { req.body = JSON.parse(text); } catch { req.body = text; }
  } else {
    req.body = undefined;
  }

  try {
    // Cache-bust so API edits show up without restarting the dev server.
    const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`);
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

function handleStatic(req, res, pathname, search) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  // Mirrors the /terms -> /terms.html redirect in vercel.json.
  if (pathname === '/terms') {
    res.writeHead(308, { Location: `/terms.html${search}`, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Moved Permanently');
    return;
  }

  const rel = pathname.replace(/^\/+/, '');

  // Never expose dotfiles / dot-directories (e.g. .env.local, .git). Check this
  // before resolving directories so /.git cannot trigger a redirect.
  if (rel.split('/').some(segment => segment.startsWith('.'))) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const filePath = resolve(root, rel);
  if (filePath !== root && !filePath.startsWith(root + sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let target = filePath;
  if (existsSync(filePath) && statSync(filePath).isDirectory()) {
    if (!pathname.endsWith('/')) {
      const encoded = pathname.split('/').map(encodeURIComponent).join('/');
      res.writeHead(302, { Location: `${encoded}/${search}` });
      res.end();
      return;
    }
    target = join(filePath, 'index.html');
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
    const requestUrl = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`);
    let pathname;
    try {
      pathname = decodeURIComponent(requestUrl.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    // Always current public config, even before running `npm run config`.
    if (pathname === '/config.json') {
      const config = readPublicConfig(process.env);
      const problem = validatePublicConfig(config);
      if (problem) return sendJson(res, 500, { error: 'NOT_CONFIGURED', message: problem });
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      }
      const body = JSON.stringify(publicConfigJson(config));
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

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
  console.log(`Omni Loyalty dev server: http://${host}:${port}/`);
  console.log(`Admin dashboard:         http://${host}:${port}/admin/`);
});
