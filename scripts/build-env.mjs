/* Build step for Vercel (and `npm run build` locally).
 *
 * 1. Copies the static site into dist/ (only the files meant to be public).
 * 2. Generates dist/config.json (and dist/.env) from environment variables so
 *    the static pages can read the PUBLIC Supabase config (URL + anon key).
 *
 * Locally, .env and .env.local at the site root are read automatically.
 * On Vercel, the project's Environment Variables are used (real process env
 * vars always win over local files).
 *
 * Secrets such as SUPABASE_SERVICE_ROLE_KEY and OWNER_PASSWORD /
 * STAFF_N_PASSWORD are never written here — only the Vercel Functions read
 * them server-side.
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadEnvFiles,
  publicConfigJson,
  readPublicConfig,
  validatePublicConfig,
} from './env.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

// Fill process.env from .env / .env.local for local builds without overriding
// anything already set by the shell or by Vercel.
loadEnvFiles(root, ['.env', '.env.local']);

let config = readPublicConfig(process.env);

// Fall back to the committed public config.json (URL + anon key only) when
// Vercel environment variables have not been set yet. Real env vars always win.
if (validatePublicConfig(config)) {
  try {
    const fileConfig = readPublicConfig(
      JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'))
    );
    config = {
      url: config.url || fileConfig.url,
      anonKey: config.anonKey || fileConfig.anonKey,
    };
  } catch {
    // No readable root config.json — validated below.
  }
}

const problem = validatePublicConfig(config);
if (problem) {
  console.error(
    '[build] ' + problem + '\n' +
    '        Locally: put them in .env (or .env.local) at the site root.\n' +
    '        On Vercel: set them in Project → Settings → Environment Variables, then redeploy.'
  );
  process.exit(1);
}

const { url: supabaseUrl, anonKey: supabaseAnonKey } = config;

const staticFiles = ['index.html', 'style.css', 'app.js', 'terms.html'];
for (const file of staticFiles) {
  if (!existsSync(join(root, file))) {
    console.error(`[build] Required file missing: ${file}`);
    process.exit(1);
  }
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

for (const file of staticFiles) {
  cpSync(join(root, file), join(dist, file));
}

const adminDir = join(root, 'admin');
if (!existsSync(adminDir)) {
  console.error('[build] Required folder missing: admin/');
  process.exit(1);
}
cpSync(adminDir, join(dist, 'admin'), { recursive: true });

const vendorDir = join(root, 'vendor');
if (!existsSync(vendorDir)) {
  console.error('[build] Required folder missing: vendor/ (run "npm run vendor")');
  process.exit(1);
}
cpSync(vendorDir, join(dist, 'vendor'), { recursive: true });

// Primary static config (served by every host, including dotfile-blocking ones).
const configJson = JSON.stringify(publicConfigJson(config), null, 2) + '\n';
writeFileSync(join(dist, 'config.json'), configJson, 'utf8');

// Legacy fallback kept for older cached app.js builds that still fetch /.env.
const envFile = [
  '# Generated at build time from Vercel environment variables.',
  '# Public values only — never put passwords or service keys in this file.',
  `VITE_SUPABASE_URL=${supabaseUrl}`,
  `VITE_SUPABASE_ANON_KEY=${supabaseAnonKey}`,
  '',
].join('\n');
writeFileSync(join(dist, '.env'), envFile, 'utf8');

const copied = [...staticFiles, 'admin/', 'vendor/', 'config.json', '.env (generated)'];
console.log(`[build] dist/ ready (${copied.join(', ')}).`);
console.log(`[build] Output: ${relative(root, dist)}`);
