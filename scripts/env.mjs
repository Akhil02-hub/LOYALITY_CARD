/* Shared env-file helpers for build / config / local dev scripts.
 * No dependencies so they work on plain Node 20+.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Parse the small .env subset used by this project. */
export function parseEnvText(input) {
  const env = {};
  const text = String(input ?? '').replace(/^\uFEFF/, '');

  for (const line of text.split(/\r?\n/)) {
    let t = line.trim();
    if (!t || t.startsWith('#')) continue;
    if (t.startsWith('export ')) t = t.slice(7).trim();

    const i = t.indexOf('=');
    if (i < 1) continue;

    const key = t.slice(0, i).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = t.slice(i + 1).trim();

    // Unquoted value may carry an inline comment: KEY=value # note
    if (!/^["']/.test(value)) {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }

    // Strip matching surrounding quotes: KEY="value" / KEY='value'
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
      value = value.slice(1, -1);
    }

    env[key] = value;
  }

  return env;
}

/** Read one env file, returning {} if it does not exist. */
export function readEnvFile(file) {
  try {
    return parseEnvText(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Load .env / .env.local from `dir` into `target` (usually process.env).
 * Later files override earlier files, but variables already present in the
 * real process environment are never overwritten.
 */
export function loadEnvFiles(dir, files = ['.env', '.env.local'], target = process.env) {
  const merged = {};
  for (const name of files) {
    Object.assign(merged, readEnvFile(join(dir, name)));
  }
  for (const [key, value] of Object.entries(merged)) {
    if (target[key] === undefined) target[key] = value;
  }
  return merged;
}

/** The two public Supabase values (safe for browsers). */
export function readPublicConfig(env = process.env) {
  return {
    url: String(env.VITE_SUPABASE_URL || env.SUPABASE_URL || '').trim().replace(/\/+$/, ''),
    anonKey: String(env.VITE_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY || '').trim(),
  };
}

/** Returns a human-readable error for invalid public config, or null when valid. */
export function validatePublicConfig({ url, anonKey }) {
  if (!url || !anonKey) {
    return 'Missing VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY. Add them to .env (or Vercel environment variables).';
  }
  if (!/^https?:\/\//i.test(url)) {
    return 'VITE_SUPABASE_URL must start with http:// or https://.';
  }
  if (/\s/.test(url) || /\s/.test(anonKey) || /[\r\n]/.test(anonKey)) {
    return 'Public Supabase config contains whitespace — check the env values.';
  }
  return null;
}

/** Serializable public config object written to config.json / returned by API. */
export function publicConfigJson({ url, anonKey }) {
  return {
    VITE_SUPABASE_URL: url,
    VITE_SUPABASE_ANON_KEY: anonKey,
  };
}
