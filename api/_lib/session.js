import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { db } from './db.js';

const COOKIE_NAME = 'omni_admin_session';
const DEFAULT_SESSION_HOURS = 8;
const CREDENTIAL_KEY_LEN = 32;

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

function makeCredentialHash(secret) {
  const salt = randomBytes(16);
  const key = scryptSync(String(secret ?? ''), salt, CREDENTIAL_KEY_LEN);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

/**
 * Verify that the password stored in the environment is still the one that
 * created this session. A password change therefore revokes existing sessions.
 */
export function verifyCredentialHash(stored, secret) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[1], 'hex');
    expected = Buffer.from(parts[2], 'hex');
  } catch {
    return false;
  }
  if (!salt.length || expected.length !== CREDENTIAL_KEY_LEN) return false;
  let actual;
  try {
    actual = scryptSync(String(secret ?? ''), salt, CREDENTIAL_KEY_LEN);
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sessionHours() {
  const hours = Number(process.env.ADMIN_SESSION_HOURS || DEFAULT_SESSION_HOURS);
  return Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_SESSION_HOURS;
}

const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';

export async function createSession(staffId, businessId, password) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + sessionHours() * 60 * 60 * 1000);
  // Opportunistic cleanup keeps expired sessions from piling up.
  await db`delete from admin_sessions where expires_at <= now()`;
  await db`insert into admin_sessions (token_hash, staff_id, business_id, credential_hash, expires_at)
    values (${hashToken(token)}, ${staffId}, ${businessId}, ${makeCredentialHash(password)}, ${expiresAt})`;
  return token;
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const key = part.slice(0, i).trim();
    if (key) out[key] = part.slice(i + 1).trim();
  }
  return out;
}

export function setSessionCookie(res, token) {
  const maxAge = Math.max(1, Math.round(sessionHours() * 60 * 60));
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
}

export async function getSession(req) {
  const token = parseCookies(req.headers?.cookie)?.[COOKIE_NAME];
  if (!token) return null;
  const rows = await db`
    select st.id as staff_id, st.email, st.username, st.role, st.status as staff_status, st.can_approve,
           b.id as business_id, b.name as business_name, b.slug as business_slug,
           b.logo_url, b.accent_color, b.stamp_target, b.reward_description,
           s.credential_hash
    from admin_sessions s
    join staff_users st on st.id = s.staff_id
    join businesses b on b.id = s.business_id
    where s.token_hash = ${hashToken(token)}
      and s.expires_at > now()
      and st.status = 'active'
    limit 1`;
  if (!rows[0]) return null;
  const row = rows[0];
  return {
    credential_hash: row.credential_hash,
    staff: {
      id: row.staff_id,
      email: row.email,
      username: row.username,
      role: row.role,
      can_approve: row.can_approve,
      status: row.staff_status,
    },
    business: {
      id: row.business_id,
      name: row.business_name,
      slug: row.business_slug,
      logo_url: row.logo_url,
      accent_color: row.accent_color,
      stamp_target: row.stamp_target,
      reward_description: row.reward_description,
    },
  };
}

export async function deleteSession(req) {
  const token = parseCookies(req.headers?.cookie)?.[COOKIE_NAME];
  if (!token) return;
  await db`delete from admin_sessions where token_hash = ${hashToken(token)}`;
}
