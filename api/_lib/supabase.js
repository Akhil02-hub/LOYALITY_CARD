/* Server-side Supabase helpers shared by the Vercel Functions.
 * The service-role key is only ever used here (Node runtime), never sent to
 * the browser and never written into the generated .env.
 */

export class ApiError extends Error {
  constructor(message, status = 502, code = 'LOGIN_FAILED', publicMessage = '') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.publicMessage = publicMessage || 'Something went wrong. Please try again.';
  }
}

export function readSupabaseConfig(env = process.env) {
  return {
    url: String(env.VITE_SUPABASE_URL || env.SUPABASE_URL || '').trim().replace(/\/+$/, ''),
    anonKey: String(env.VITE_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY || '').trim(),
    serviceKey: String(env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_KEY || '').trim(),
  };
}

/** Public values that are safe to send to the browser. */
export function readPublicConfig(env = process.env) {
  const { url, anonKey } = readSupabaseConfig(env);
  return url && anonKey ? { VITE_SUPABASE_URL: url, VITE_SUPABASE_ANON_KEY: anonKey } : null;
}

export async function parseResponse(res) {
  const text = await res.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { /* non-JSON body (e.g. HTML error page) */ }
  }
  return { res, json, text };
}

/** Supabase Auth API call using the anon key (and optionally a user access token). */
export async function authRequest(config, path, { method = 'GET', body, token, apikey } = {}) {
  const key = apikey || config.anonKey;
  const headers = { apikey: key, Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${config.url}/auth/v1${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return parseResponse(res);
}

/** Supabase Auth Admin API call (service-role key). */
export async function adminAuth(config, path, opts = {}) {
  if (!config.serviceKey) {
    throw new ApiError('SUPABASE_SERVICE_ROLE_KEY is missing', 500, 'NOT_CONFIGURED',
      'Admin sign-in is not configured yet. Add SUPABASE_SERVICE_ROLE_KEY in Vercel environment variables.');
  }
  return authRequest(config, path, { ...opts, token: config.serviceKey, apikey: config.serviceKey });
}

/** PostgREST call using the service-role key. */
export async function restRequest(config, path, { method = 'GET', body, prefer } = {}) {
  if (!config.serviceKey) {
    throw new ApiError('SUPABASE_SERVICE_ROLE_KEY is missing', 500, 'NOT_CONFIGURED',
      'Admin sign-in is not configured yet. Add SUPABASE_SERVICE_ROLE_KEY in Vercel environment variables.');
  }
  const headers = {
    apikey: config.serviceKey,
    Authorization: `Bearer ${config.serviceKey}`,
    Accept: 'application/json',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${config.url}/rest/v1/${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return parseResponse(res);
}

/** Pull a readable message out of a Supabase/PostgREST error payload. */
export function describeError(json, fallback = '') {
  if (!json) return fallback;
  return String(json.message || json.msg || json.error_description || json.error || json.details || fallback);
}
