/**
 * Owner/staff accounts come from environment variables only. Passwords are
 * never stored in the database: /api/admin verifies the credentials against
 * these values and creates a server-side session row in admin_sessions.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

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

let fallbackWarned = false;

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
    add({
      email: ownerEmail,
      password: ownerPassword,
      name: ownerName || 'Owner',
      nameExplicit: Boolean(ownerName),
      role: 'owner',
      canApprove: true,
    });
  } else if (env.NODE_ENV !== 'production') {
    // Built-in fallback is for local development only; production must set
    // OWNER_EMAIL and OWNER_PASSWORD explicitly.
    add({
      email: DEFAULT_OWNER_EMAIL,
      password: DEFAULT_OWNER_PASSWORD,
      name: ownerName || 'Owner',
      nameExplicit: Boolean(ownerName),
      role: 'owner',
      canApprove: true,
    });
    if (!fallbackWarned) {
      fallbackWarned = true;
      console.warn(
        `[accounts] OWNER_EMAIL/OWNER_PASSWORD are unset — using the built-in dev fallback (${DEFAULT_OWNER_EMAIL}). ` +
        'Set OWNER_EMAIL and OWNER_PASSWORD before deploying.'
      );
    }
  }

  const slots = new Set();
  for (const key of Object.keys(env)) {
    const match = /^STAFF_([1-9]\d*)_EMAIL$/.exec(key);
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

export function passwordMatches(expected, supplied) {
  const a = createHash('sha256').update(String(expected ?? '')).digest();
  const b = createHash('sha256').update(String(supplied ?? '')).digest();
  return timingSafeEqual(a, b);
}
