/* Regenerate the public config.json at the site root from .env / .env.local.
 *
 * Why: VS Code Live Server (and many static hosts) refuse to serve dotfiles
 * such as /.env, which made the browser see 404s and refuse to boot.
 * config.json contains only the public Supabase URL + anon/publishable key
 * (the same values already meant to be visible in the browser).
 */

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  publicConfigJson,
  readEnvFile,
  readPublicConfig,
  validatePublicConfig,
} from './env.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// .env.local may override .env (it is git-ignored, used for local secrets).
const fileEnv = {
  ...readEnvFile(join(root, '.env')),
  ...readEnvFile(join(root, '.env.local')),
};
// Real environment variables (e.g. set in the shell) win over local files.
const merged = { ...fileEnv };
for (const key of [
  'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY',
  'SUPABASE_URL', 'SUPABASE_ANON_KEY',
]) {
  if (process.env[key]) merged[key] = process.env[key];
}
const config = readPublicConfig(merged);
const problem = validatePublicConfig(config);
if (problem) {
  console.error(`[config] ${problem}`);
  process.exit(1);
}

const target = join(root, 'config.json');
writeFileSync(target, JSON.stringify(publicConfigJson(config), null, 2) + '\n', 'utf8');
console.log('[config] Wrote config.json (public Supabase URL + anon key only).');
