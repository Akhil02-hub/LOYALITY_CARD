import { wrap, sendJson, readBody, httpError } from './_lib/http.js';
import { getCardPayload, registerCustomer, loginCustomer, requestStamp, findBusiness } from './_lib/customer.js';

async function handle(req, res) {
  const method = req.method || 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    req.body = await readBody(req);
  }
  const action = String(req.query?.action || req.body?.action || '');

  if (action === 'programme') {
    if (method !== 'GET') throw httpError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
    const slug = String(req.query?.slug || 'default').trim() || 'default';
    const business = await findBusiness(slug);
    if (!business) throw httpError(404, 'PROGRAMME_NOT_FOUND', `No active programme found for "${slug}".`);
    sendJson(res, 200, business);
    return;
  }

  if (action === 'register') {
    if (method !== 'POST') throw httpError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
    const body = req.body;
    const result = await registerCustomer({
      slug: body.slug || 'default',
      name: body.name,
      phone: body.phone,
      referralCode: body.referral_code ?? body.referralCode,
      marketingConsent: body.marketing_consent ?? body.marketingConsent ?? body.marketing,
    });
    sendJson(res, 200, result);
    return;
  }

  if (action === 'login') {
    if (method !== 'POST') throw httpError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
    const body = req.body;
    sendJson(res, 200, await loginCustomer({ token: body.token, phone: body.phone, name: body.name }));
    return;
  }

  if (action === 'card') {
    if (method !== 'POST') throw httpError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
    sendJson(res, 200, await getCardPayload(req.body.token));
    return;
  }

  if (action === 'request') {
    if (method !== 'POST') throw httpError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
    sendJson(res, 200, await requestStamp(req.body.token));
    return;
  }

  throw httpError(404, 'NOT_FOUND', 'Unknown customer action.');
}

export default wrap(handle);
