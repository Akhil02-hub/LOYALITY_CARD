/* GET /api/config — public Supabase config for the static pages.
 * Fallback for deployments where the generated /.env is not served.
 * Only public values (URL + anon/publishable key) are returned.
 */

import { readPublicConfig } from './_lib/supabase.js';

export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }));
  }

  const config = readPublicConfig(process.env);
  res.statusCode = config ? 200 : 500;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(req.method === 'HEAD'
    ? undefined
    : JSON.stringify(config || { error: 'NOT_CONFIGURED' }));
}
