/* POST /api/admin-session — verify an existing Supabase session is still allowed.
 *
 * The admin page calls this whenever it restores a session (page reload).
 * If the person's email has been removed from OWNER_EMAIL / STAFF_N_EMAIL,
 * access is denied and (for env-managed accounts) the Supabase user is banned
 * so the old token cannot be used directly against Supabase either.
 */

import { MANAGED_TAG, findAccount, readAccounts } from './_lib/accounts.js';
import {
  ApiError,
  adminAuth,
  authRequest,
  readSupabaseConfig,
} from './_lib/supabase.js';

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    res.setHeader('Allow', 'POST, GET');
    return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  }

  const header = req.headers?.authorization || req.headers?.Authorization || '';
  const token = String(Array.isArray(header) ? header[0] : header).replace(/^Bearer\s+/i, '').trim();
  if (!token) return send(res, 401, { error: 'NO_SESSION' });

  const config = readSupabaseConfig(process.env);
  if (!config.url || !config.anonKey || !config.serviceKey) {
    return send(res, 500, { error: 'NOT_CONFIGURED', message: 'Admin service is not configured.' });
  }

  try {
    const { res: userRes, json: user } = await authRequest(config, '/user', { token });
    if (!userRes.ok || !user?.id || !user?.email) {
      return send(res, 401, { error: 'INVALID_SESSION' });
    }

    const accounts = readAccounts(process.env);
    const account = findAccount(accounts, user.email);
    if (!account) {
      if (user.app_metadata?.managed_by === MANAGED_TAG) {
        await adminAuth(config, `/admin/users/${encodeURIComponent(user.id)}`, {
          method: 'PUT',
          body: { ban_duration: '876000h' },
        }).catch((err) => console.error('[admin-session] revoke failed:', err?.message || err));
      }
      return send(res, 403, { error: 'ACCESS_REVOKED', message: 'Your access has been removed. Ask the owner to add you again.' });
    }

    return send(res, 200, {
      ok: true,
      account: {
        email: account.email,
        role: account.role,
        name: account.name,
        can_approve: account.canApprove,
      },
    });
  } catch (err) {
    if (err instanceof ApiError) {
      console.error(`[admin-session] ${err.code}: ${err.message}`);
      return send(res, err.status, { error: err.code, message: err.publicMessage });
    }
    console.error('[admin-session] unexpected error:', err);
    return send(res, 502, { error: 'SESSION_CHECK_FAILED', message: 'Could not verify your session. Please try again.' });
  }
}
