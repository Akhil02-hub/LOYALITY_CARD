/* POST /api/admin-login — owner & staff sign-in driven by environment variables.
 *
 * Security model
 *  • Credentials are validated server-side against OWNER_EMAIL/OWNER_PASSWORD
 *    and STAFF_N_EMAIL/STAFF_N_PASSWORD. They are never shipped to the browser.
 *  • Each configured person is synced to a real Supabase Auth user (service-role
 *    Admin API) and to a matching staff_users row so the existing row-level
 *    security, RPCs and audit trail keep working unchanged.
 *  • On success the browser receives a real Supabase session (setSession).
 *
 * Required env (Vercel → Settings → Environment Variables):
 *   VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
 *   OWNER_EMAIL, OWNER_PASSWORD [, OWNER_NAME]
 *   STAFF_1_EMAIL, STAFF_1_PASSWORD [, STAFF_1_NAME, STAFF_1_CAN_APPROVE] …
 *   BUSINESS_SLUG (optional, defaults to "default")
 */

import {
  MANAGED_TAG,
  findAccount,
  normalizeEmail,
  passwordMatches,
  readAccounts,
} from './_lib/accounts.js';
import {
  ApiError,
  adminAuth,
  authRequest,
  describeError,
  readSupabaseConfig,
  restRequest,
} from './_lib/supabase.js';

const FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILURES = 12;
const failures = new Map();

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

function clientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (raw) return String(raw).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const entry = failures.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.first > FAIL_WINDOW_MS) {
    failures.delete(ip);
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

function recordFailure(ip) {
  const now = Date.now();
  if (failures.size > 5000) {
    for (const [key, entry] of failures) {
      if (now - entry.first > FAIL_WINDOW_MS) failures.delete(key);
    }
  }
  const entry = failures.get(ip);
  if (!entry || now - entry.first > FAIL_WINDOW_MS) failures.set(ip, { count: 1, first: now });
  else entry.count += 1;
}

async function readJsonBody(req) {
  let raw = req.body;
  if (raw === undefined || raw === null) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 8192) return null;
      chunks.push(chunk);
    }
    raw = Buffer.concat(chunks).toString('utf8');
  }
  if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
  if (typeof raw === 'string') {
    if (!raw) return null;
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw;
}

// ───────────────────────────── Supabase Auth (password grant) ─────────────────────────────

async function passwordSignIn(config, email, password) {
  const { res, json } = await authRequest(config, '/token?grant_type=password', {
    method: 'POST',
    body: { email, password },
  });
  if (!res.ok || !json?.access_token || !json?.refresh_token) {
    const err = new Error(`Password grant failed (${res.status}): ${describeError(json)}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

async function listAuthUsers(config) {
  const users = [];
  const perPage = 200;
  for (let page = 1; page <= 25; page++) {
    const { res, json } = await adminAuth(config, `/admin/users?page=${page}&per_page=${perPage}`);
    if (!res.ok) {
      throw new ApiError(
        `Auth admin list failed (${res.status}): ${describeError(json)}`,
        502,
        'AUTH_SYNC_FAILED',
        'Could not reach the authentication service. Check SUPABASE_SERVICE_ROLE_KEY in your Vercel environment variables.'
      );
    }
    const batch = Array.isArray(json) ? json : Array.isArray(json?.users) ? json.users : [];
    users.push(...batch);
    if (typeof json?.nextPage === 'number' && json.nextPage <= page) break;
    if (batch.length < perPage) break;
  }
  return users;
}

/**
 * Make sure a Supabase Auth user exists for this env account, with the env
 * password as the source of truth, email confirmed and not banned. Also bans
 * previously env-managed accounts that have since been removed from the env.
 */
async function ensureAuthUser(config, account, allowlist) {
  const users = await listAuthUsers(config);

  for (const user of users) {
    const managed = user?.app_metadata?.managed_by === MANAGED_TAG;
    const email = normalizeEmail(user?.email);
    if (managed && email && !allowlist.has(email) && user?.id) {
      await adminAuth(config, `/admin/users/${encodeURIComponent(user.id)}`, {
        method: 'PUT',
        body: { ban_duration: '876000h' },
      }).catch(() => { /* best-effort revocation */ });
    }
  }

  const existing = users.find((user) => normalizeEmail(user.email) === account.email);
  if (existing) {
    const { res, json } = await adminAuth(config, `/admin/users/${encodeURIComponent(existing.id)}`, {
      method: 'PUT',
      body: {
        password: account.password,
        email_confirm: true,
        ban_duration: 'none',
        app_metadata: { ...(existing.app_metadata || {}), managed_by: MANAGED_TAG },
        user_metadata: { ...(existing.user_metadata || {}), name: account.name, managed_by: MANAGED_TAG },
      },
    });
    if (!res.ok) {
      throw new ApiError(
        `Auth admin update failed (${res.status}): ${describeError(json)}`,
        502,
        'AUTH_SYNC_FAILED',
        'Could not update your login in the authentication service. Please try again.'
      );
    }
    return { id: json?.id || existing.id, email: account.email };
  }

  const { res, json } = await adminAuth(config, '/admin/users', {
    method: 'POST',
    body: {
      email: account.email,
      password: account.password,
      email_confirm: true,
      app_metadata: { managed_by: MANAGED_TAG },
      user_metadata: { name: account.name, managed_by: MANAGED_TAG },
    },
  });
  if (!res.ok) {
    throw new ApiError(
      `Auth admin create failed (${res.status}): ${describeError(json)}`,
      502,
      'AUTH_SYNC_FAILED',
      'Could not create your login in the authentication service. Please try again.'
    );
  }
  return { id: json?.id || json?.user?.id, email: account.email };
}

// ───────────────────────────── staff_users sync ─────────────────────────────

const LINK_CANDIDATES = ['auth_user_id', 'user_id', 'auth_id', 'uid', 'auth_uid', 'supabase_user_id', 'account_id'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function detectLinkColumn(columns, rows) {
  for (const name of LINK_CANDIDATES) if (columns.has(name)) return name;
  const ignore = new Set(['id', 'business_id']);
  for (const row of rows) {
    for (const [key, value] of Object.entries(row || {})) {
      if (ignore.has(key)) continue;
      if (!/auth|user|uid|account|member|profile/i.test(key)) continue;
      if (typeof value === 'string' && UUID_RE.test(value)) return key;
    }
  }
  return null;
}

async function selectRows(config, path) {
  const { res, json } = await restRequest(config, path);
  if (!res.ok) {
    throw new ApiError(
      `PostgREST ${path.split('?')[0]} failed (${res.status}): ${describeError(json)}`,
      502,
      'STAFF_SYNC_FAILED',
      'Could not read the staff directory. Check SUPABASE_SERVICE_ROLE_KEY and the staff_users table.'
    );
  }
  return Array.isArray(json) ? json : [];
}

async function writeRow(config, path, method, body) {
  return restRequest(config, path, { method, body, prefer: 'return=representation' });
}

async function resolveBusiness(config) {
  const slug = String(process.env.BUSINESS_SLUG || 'default').trim() || 'default';
  let rows = await selectRows(config, `businesses?select=id,name,slug&slug=eq.${encodeURIComponent(slug)}&limit=1`);
  if (!rows.length && slug === 'default') {
    // Single-tenant projects may have renamed the default slug — accept the only business if unambiguous.
    const all = await selectRows(config, 'businesses?select=id,name,slug&limit=2');
    if (all.length === 1) rows = all;
  }
  if (!rows.length) {
    throw new ApiError(
      `No business found for slug "${slug}"`,
      500,
      'BUSINESS_NOT_FOUND',
      `No business found with slug "${slug}". Set BUSINESS_SLUG in your Vercel environment variables.`
    );
  }
  return rows[0];
}

async function syncStaffAccount(config, account, authUser) {
  const business = await resolveBusiness(config);

  const rows = await selectRows(
    config,
    `staff_users?select=*&business_id=eq.${encodeURIComponent(business.id)}&limit=1000`
  );
  const columns = new Set();
  rows.forEach((row) => Object.keys(row || {}).forEach((key) => columns.add(key)));
  // An empty table returns no keys, so probe the columns we write to learn the
  // real schema instead of blindly inserting every field (including user_id).
  const writable = ['email', 'business_id', 'username', 'role', 'status', 'can_approve'];
  if (!columns.size) {
    const sample = await selectRows(config, 'staff_users?select=*&limit=3');
    sample.forEach((row) => Object.keys(row || {}).forEach((key) => columns.add(key)));
    if (!columns.size) {
      for (const column of writable) {
        const { res } = await restRequest(
          config,
          `staff_users?select=${encodeURIComponent(column)}&limit=0`
        );
        if (res.ok) columns.add(column);
      }
    }
  }

  let linkColumn = detectLinkColumn(columns, rows);
  if (!linkColumn) {
    // Fresh table: find the auth-link column (e.g. user_id) by probing it.
    for (const candidate of LINK_CANDIDATES) {
      const { res } = await restRequest(
        config,
        `staff_users?select=${encodeURIComponent(candidate)}&limit=0`
      );
      if (res.ok) {
        linkColumn = candidate;
        columns.add(candidate);
        break;
      }
    }
  }
  const userId = authUser?.id || null;
  const has = (key) => columns.size === 0 || columns.has(key);

  let row = rows.find((r) => normalizeEmail(r.email) === account.email) || null;
  if (!row) {
    const alt = await selectRows(
      config,
      `staff_users?select=*&email=eq.${encodeURIComponent(account.email)}&limit=1`
    );
    row = alt[0] || null;
  }

  const identity = {};
  if (has('role')) identity.role = account.role;
  if (has('status')) identity.status = 'active';
  if (has('can_approve')) identity.can_approve = account.canApprove;
  if (account.nameExplicit && has('username')) identity.username = account.name;
  if (linkColumn && userId) identity[linkColumn] = userId;

  if (row) {
    // Only write fields that actually changed, so routine sign-ins stay read-mostly.
    const patch = {};
    for (const [key, value] of Object.entries(identity)) {
      if (row[key] !== value) patch[key] = value;
    }
    if (has('business_id') && row.business_id !== business.id) patch.business_id = business.id;
    if (!Object.keys(patch).length) return;
    const { res, json } = await writeRow(
      config,
      `staff_users?id=eq.${encodeURIComponent(row.id)}`,
      'PATCH',
      patch
    );
    if (!res.ok) {
      throw new ApiError(
        `staff_users update failed (${res.status}): ${describeError(json)}`,
        502,
        'STAFF_SYNC_FAILED',
        'Your sign-in worked, but your staff profile could not be updated. Check the staff_users table.'
      );
    }
    return;
  }

  const insert = {
    email: account.email,
    business_id: business.id,
    username: account.name,
    role: account.role,
    status: 'active',
    can_approve: account.canApprove,
  };
  if (linkColumn && userId) insert[linkColumn] = userId;

  const payload = columns.size
    ? Object.fromEntries(Object.entries(insert).filter(([key]) => columns.has(key)))
    : insert;

  let result = await writeRow(config, 'staff_users', 'POST', payload);
  if (!result.res.ok && result.res.status === 409 && has('username')) {
    // Most likely a username collision (e.g. two staff with the same display name).
    result = await writeRow(config, 'staff_users', 'POST', { ...payload, username: account.email });
  }
  if (!result.res.ok) {
    const detail = describeError(result.json);
    if (/does not exist/i.test(detail) && /column/i.test(detail)) {
      throw new ApiError(
        `staff_users insert failed (${result.res.status}): ${detail}`,
        502,
        'STAFF_SYNC_FAILED',
        'Your sign-in worked, but the staff_users table is missing an expected column. Check the table schema.'
      );
    }
    throw new ApiError(
      `staff_users insert failed (${result.res.status}): ${detail}`,
      502,
      'STAFF_SYNC_FAILED',
      'Your sign-in worked, but your staff profile could not be linked. Check the staff_users table.'
    );
  }
}

// ───────────────────────────── Handler ─────────────────────────────

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  }

  const ip = clientIp(req);
  if (isRateLimited(ip)) {
    return send(res, 429, { error: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Please wait a few minutes and try again.' });
  }

  const body = await readJsonBody(req);
  const email = normalizeEmail(body?.email);
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!email || !password) {
    recordFailure(ip);
    return send(res, 401, { error: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' });
  }

  const config = readSupabaseConfig(process.env);
  if (!config.url || !config.anonKey || !config.serviceKey) {
    return send(res, 500, {
      error: 'NOT_CONFIGURED',
      message: 'Admin sign-in is not configured. Set VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY in Vercel environment variables, then redeploy.',
    });
  }

  const accounts = readAccounts(process.env);
  if (!accounts.length) {
    return send(res, 500, {
      error: 'NOT_CONFIGURED',
      message: 'No owner or staff logins are configured. Add OWNER_EMAIL/OWNER_PASSWORD and STAFF_1_EMAIL/STAFF_1_PASSWORD in Vercel environment variables, then redeploy.',
    });
  }

  const account = findAccount(accounts, email);
  // Always hash once, even for unknown emails, to keep timing similar.
  const matched = passwordMatches(account ? account.password : 'unknown-account-placeholder', password);
  if (!account || !matched) {
    recordFailure(ip);
    return send(res, 401, { error: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' });
  }

  try {
    // Fast path: the Supabase Auth password already matches the env value.
    let session = null;
    try {
      session = await passwordSignIn(config, account.email, account.password);
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      // New user, changed env password, banned or unconfirmed — sync then retry.
    }

    if (!session) {
      const allowlist = new Set(accounts.map((a) => a.email));
      const syncedUser = await ensureAuthUser(config, account, allowlist);
      try {
        session = await passwordSignIn(config, account.email, account.password);
      } catch (err) {
        throw new ApiError(
          `Sign-in after sync failed: ${err?.message || err}`,
          502,
          'LOGIN_FAILED',
          'Sign-in failed after syncing your account. Make sure Email sign-in is enabled in Supabase Auth settings.'
        );
      }
      if (!session.user) session.user = syncedUser;
    }

    await syncStaffAccount(config, account, session.user);

    failures.delete(ip);
    return send(res, 200, {
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      expires_in: session.expires_in,
      token_type: session.token_type || 'bearer',
      account: {
        email: account.email,
        role: account.role,
        name: account.name,
        can_approve: account.canApprove,
      },
    });
  } catch (err) {
    if (err instanceof ApiError) {
      console.error(`[admin-login] ${err.code}: ${err.message}`);
      return send(res, err.status, { error: err.code, message: err.publicMessage });
    }
    console.error('[admin-login] unexpected error:', err);
    return send(res, 502, { error: 'LOGIN_FAILED', message: 'Could not complete sign-in. Please try again.' });
  }
}
