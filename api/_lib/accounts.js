/* Owner & staff accounts read from environment variables (server-side only).
 *
 *   OWNER_EMAIL, OWNER_PASSWORD, OWNER_NAME (optional)
 *   STAFF_1_EMAIL, STAFF_1_PASSWORD, STAFF_1_NAME (optional), STAFF_1_CAN_APPROVE (optional)
 *   STAFF_2_EMAIL, …
 *
 * Any number of numbered staff slots is supported. Slots are read in numeric
 * order (STAFF_1, STAFF_2, … STAFF_10), and the first account for a given email
 * wins (owner first).
 */

import { createHash, timingSafeEqual } from 'node:crypto';

/** Tag stored in Supabase Auth app_metadata so env-managed users can be told apart. */
export const MANAGED_TAG = 'loyal-env';

/**
 * Built-in default owner login, used only when neither OWNER_EMAIL nor
 * OWNER_PASSWORD is configured. Set real values in Vercel environment variables
 * before going live — these defaults are public and easy to guess.
 */
export const DEFAULT_OWNER_EMAIL = 'owner@gmail.com';
export const DEFAULT_OWNER_PASSWORD = 'owner123';

export function normalizeEmail(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function defaultName(email) {
  const local = normalizeEmail(email).split('@')[0] || 'Staff';
  return local
    .replace(/[._-]+/g, ' ')
    .replace(/\b\p{L}/gu, (ch) => ch.toUpperCase())
    .slice(0, 60);
}

/**
 * Parse all configured accounts from an env object. Incomplete entries
 * (missing email or password) are ignored so a half-filled slot never creates
 * an account with an empty password.
 */
export function readAccounts(env = process.env) {
  const accounts = [];
  const seen = new Set();

  const add = (raw) => {
    const email = normalizeEmail(raw.email);
    const password = String(raw.password ?? '');
    if (!email || !password || seen.has(email)) return;
    seen.add(email);
    const name = String(raw.name ?? '').trim();
    accounts.push({
      email,
      password,
      name: name || defaultName(email),
      nameExplicit: raw.nameExplicit !== undefined ? Boolean(raw.nameExplicit) : Boolean(name),
      role: raw.role,
      canApprove: Boolean(raw.canApprove),
    });
  };

  const ownerEmail = String(env.OWNER_EMAIL ?? '').trim();
  const ownerPassword = String(env.OWNER_PASSWORD ?? '');
  const ownerName = String(env.OWNER_NAME ?? '').trim();
  if (ownerEmail || ownerPassword) {
    // Env values are the source of truth; a half-filled pair is ignored by add().
    add({
      email: ownerEmail,
      password: ownerPassword,
      name: ownerName || 'Owner',
      nameExplicit: Boolean(ownerName),
      role: 'owner',
      canApprove: true,
    });
  } else {
    // Nothing configured: fall back to the built-in default owner so the
    // dashboard is usable out of the box. Override in production.
    add({
      email: DEFAULT_OWNER_EMAIL,
      password: DEFAULT_OWNER_PASSWORD,
      name: ownerName || 'Owner',
      nameExplicit: Boolean(ownerName),
      role: 'owner',
      canApprove: true,
    });
  }

  const slots = new Set();
  for (const key of Object.keys(env)) {
    const match = /^STAFF_(\d+)_EMAIL$/.exec(key);
    if (match) slots.add(Number(match[1]));
  }

  [...slots]
    .filter((n) => Number.isSafeInteger(n) && n > 0)
    .sort((a, b) => a - b)
    .forEach((n) => {
      const canApproveRaw = String(env[`STAFF_${n}_CAN_APPROVE`] ?? '').trim().toLowerCase();
      add({
        email: env[`STAFF_${n}_EMAIL`],
        password: env[`STAFF_${n}_PASSWORD`],
        name: env[`STAFF_${n}_NAME`],
        role: 'staff',
        // Default true; only an explicit false/0/no disables stamp approval.
        canApprove: !['false', '0', 'no', 'off'].includes(canApproveRaw),
      });
    });

  return accounts;
}

export function findAccount(accounts, email) {
  const target = normalizeEmail(email);
  if (!target) return null;
  return accounts.find((account) => account.email === target) || null;
}

/** Constant-time password comparison (hashing first equalises input lengths). */
export function passwordMatches(expected, supplied) {
  const a = createHash('sha256').update(String(expected ?? '')).digest();
  const b = createHash('sha256').update(String(supplied ?? '')).digest();
  return timingSafeEqual(a, b);
}
