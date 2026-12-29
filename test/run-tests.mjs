/* End-to-end API test harness.
 *
 * Copies the live api/ directory to test/.build/api, swaps _lib/db.js for a
 * PGlite-backed implementation (real Postgres WASM), then drives the real API
 * handlers with mock req/res objects. Every business rule is exercised.
 *
 *   node test/run-tests.mjs
 */
import { readFileSync, rmSync, mkdirSync, cpSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = join(root, 'test', '.build');

rmSync(buildDir, { recursive: true, force: true });
mkdirSync(buildDir, { recursive: true });
cpSync(join(root, 'api'), join(buildDir, 'api'), { recursive: true });
writeFileSync(
  join(buildDir, 'api', '_lib', 'db.js'),
  readFileSync(join(root, 'test', 'db-pglite.js'), 'utf8'),
);

// Configure env for the API (owner + staff).
process.env.NODE_ENV = 'test';
process.env.OWNER_EMAIL = 'owner@example.com';
process.env.OWNER_PASSWORD = 'ownerpass';
process.env.OWNER_NAME = 'Owner';
process.env.STAFF_1_EMAIL = 'staff@example.com';
process.env.STAFF_1_PASSWORD = 'staffpass';
process.env.STAFF_1_NAME = 'Staff One';
process.env.STAFF_2_EMAIL = 'reader@example.com';
process.env.STAFF_2_PASSWORD = 'readerpass';
process.env.STAFF_2_NAME = 'Reader';
process.env.STAFF_2_CAN_APPROVE = 'false';
process.env.BUSINESS_SLUG = 'default';

const { initDb } = await import(join(buildDir, 'api', '_lib', 'db.js'));
const schema = readFileSync(join(root, 'schema', 'neon.sql'), 'utf8');
const pg = await initDb(schema);

const adminMod = await import(join(buildDir, 'api', 'admin.js'));
const customerMod = await import(join(buildDir, 'api', 'customer.js'));
const admin = adminMod.default;
const customer = customerMod.default;

// ── tiny mock request/response ─────────────────────────────────────────────
function mockRes() {
  const headers = {};
  let statusCode = 200;
  let body = null;
  let ended = false;
  return {
    headers,
    get statusCode() { return statusCode; },
    set statusCode(v) { statusCode = v; },
    get writableEnded() { return ended; },
    get headersSent() { return ended; },
    setHeader(k, v) {
      if (k.toLowerCase() === 'set-cookie') {
        headers.setCookie = (headers.setCookie || []).concat(Array.isArray(v) ? v : [v]);
      } else {
        headers[k.toLowerCase()] = v;
      }
    },
    end(data) { ended = true; if (data != null) body = data; },
    _body: () => body,
  };
}

function mockReq({ method = 'GET', url = '/', query = {}, body = undefined, cookie = '', headers = {} }) {
  const u = new URL(url, 'http://localhost');
  return {
    method,
    url,
    query,
    body,
    headers: { cookie, ...headers },
    socket: { remoteAddress: '127.0.0.1' },
    _path: u.pathname,
    // Mimic an empty request stream for handlers that drain it (e.g. POST logout).
    async *[Symbol.asyncIterator]() {},
  };
}

function call(handler, req) {
  return new Promise((resolve) => {
    const res = mockRes();
    handler(req, res).then(() => {
      let parsed = res._body();
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch { /* leave raw */ }
      }
      resolve({ status: res.statusCode, body: parsed, headers: res.headers });
    });
  });
}

// ── test harness ──────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) { passed++; }
  else { failed++; failures.push(`${name} ${detail}`); console.log(`  ✗ ${name} ${detail}`); }
}
function eq(name, actual, expected) {
  check(name, actual === expected, `(expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}

async function section(title, fn) {
  console.log(`\n▶ ${title}`);
  await fn();
}

// helper to set the session cookie on a req
function withCookie(req, cookie) {
  req.headers.cookie = cookie;
  return req;
}

// ── run tests ─────────────────────────────────────────────────────────────
await section('Customer: programme lookup', async () => {
  const r = await call(customer, mockReq({ query: { action: 'programme', slug: 'default' } }));
  eq('programme status', r.status, 200);
  eq('programme slug', r.body.slug, 'default');
  eq('programme target', r.body.stamp_target, 6);
  const r2 = await call(customer, mockReq({ query: { action: 'programme', slug: 'nope' } }));
  eq('unknown programme 404', r2.status, 404);
});

await section('Customer: registration', async () => {
  const r = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Aarav Sharma', phone: '9876543210', marketing_consent: true },
  }));
  eq('register status', r.status, 200);
  check('register token', typeof r.body.card_token === 'string' && r.body.card_token.length >= 32);
  check('register referral code', typeof r.body.referral_code === 'string');
  globalThis.__token = r.body.card_token;
  globalThis.__refCode = r.body.referral_code;

  // duplicate phone, same name → same card
  const r2 = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Aarav Sharma', phone: '9876543210' },
  }));
  eq('duplicate same-name status', r2.status, 200);
  eq('duplicate same-name token', r2.body.card_token, globalThis.__token);

  // duplicate phone, different name → 409
  const r3 = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Someone Else', phone: '9876543210' },
  }));
  eq('duplicate diff-name 409', r3.status, 409);

  // invalid name
  const r4 = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'x', phone: '9876543211' },
  }));
  eq('invalid name 400', r4.status, 400);

  // invalid phone (too short)
  const r5 = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Valid Name', phone: '123' },
  }));
  eq('invalid phone 400', r5.status, 400);

  // phone with country code 91 prefix → normalized
  const r6 = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Priya Reddy', phone: '+919876500001' },
  }));
  eq('intl phone register', r6.status, 200);
});

await section('Customer: referral', async () => {
  // referrer registers
  const ref = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Referrer Person', phone: '9876500002' },
  }));
  const refCode = ref.body.referral_code;
  // referred registers with the code
  const r = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Referred Person', phone: '9876500003', referral_code: refCode },
  }));
  eq('referred register', r.status, 200);
  globalThis.__referredToken = r.body.card_token;
  globalThis.__referrerCode = refCode;
  // invalid referral code
  const bad = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Bad Referral', phone: '9876500004', referral_code: 'ZZZZZZ' },
  }));
  eq('invalid referral 400', bad.status, 400);
});

await section('Customer: card payload & login', async () => {
  const r = await call(customer, mockReq({
    method: 'POST', query: { action: 'card' }, body: { token: globalThis.__token },
  }));
  eq('card status', r.status, 200);
  eq('card balance 0', r.body.balance, 0);
  eq('card reward null', r.body.reward, null);
  check('card history empty', r.body.history.length === 0);

  // login mismatch (wrong phone)
  const l1 = await call(customer, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { token: globalThis.__token, phone: '9876543210', name: 'Aarav Sharma' },
  }));
  eq('login ok', l1.status, 200);

  const l2 = await call(customer, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { token: globalThis.__token, phone: '9876500000', name: 'Aarav Sharma' },
  }));
  eq('login wrong phone 400', l2.status, 400);

  const l3 = await call(customer, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { token: globalThis.__token, phone: '9876543210', name: 'Wrong Name' },
  }));
  eq('login wrong name 400', l3.status, 400);

  const l4 = await call(customer, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { token: 'no-such-token', phone: '9876543210', name: 'Aarav' },
  }));
  eq('login bad token 404', l4.status, 404);
});

await section('Customer: request stamp', async () => {
  // first request ok
  const r1 = await call(customer, mockReq({
    method: 'POST', query: { action: 'request' }, body: { token: globalThis.__token },
  }));
  eq('request 1', r1.status, 200);
  eq('request 1 status', r1.body.status, 'pending');
  // second request while pending → 409
  const r2 = await call(customer, mockReq({
    method: 'POST', query: { action: 'request' }, body: { token: globalThis.__token },
  }));
  eq('request pending 409', r2.status, 409);
  // unknown token
  const r3 = await call(customer, mockReq({
    method: 'POST', query: { action: 'request' }, body: { token: 'bogus' },
  }));
  eq('request bad token 404', r3.status, 404);
});

let ownerCookie = '';
let staffCookie = '';
let readerCookie = '';

await section('Admin: login & session', async () => {
  const bad = await call(admin, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { email: 'owner@example.com', password: 'wrong' },
  }));
  eq('login wrong pw 401', bad.status, 401);

  const ok = await call(admin, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { email: 'owner@example.com', password: 'ownerpass' },
  }));
  eq('owner login 200', ok.status, 200);
  check('owner session cookie set', !!ok.headers.setCookie && ok.headers.setCookie[0].includes('omni_admin_session='));
  ownerCookie = ok.headers.setCookie[0].split(';')[0];

  const s = await call(admin, mockReq({ query: { action: 'session' }, cookie: ownerCookie }));
  eq('owner session', s.status, 200);
  eq('owner role', s.body.staff.role, 'owner');

  const staffLogin = await call(admin, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { email: 'staff@example.com', password: 'staffpass' },
  }));
  eq('staff login 200', staffLogin.status, 200);
  eq('staff role', staffLogin.body.staff.role, 'staff');
  staffCookie = staffLogin.headers.setCookie[0].split(';')[0];

  const readerLogin = await call(admin, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { email: 'reader@example.com', password: 'readerpass' },
  }));
  readerCookie = readerLogin.headers.setCookie[0].split(';')[0];

  const unauth = await call(admin, mockReq({ query: { action: 'session' } }));
  eq('no session 401', unauth.status, 401);
});

await section('Admin: overview & lists', async () => {
  const ov = await call(admin, mockReq({ query: { action: 'overview' }, cookie: ownerCookie }));
  eq('overview 200', ov.status, 200);
  check('overview has customers', ov.body.customers >= 3);

  const p = await call(admin, mockReq({ query: { action: 'pending' }, cookie: ownerCookie }));
  eq('pending 200', p.status, 200);
  check('pending has the request', p.body.requests.some((x) => x.customer.name === 'Aarav Sharma'));

  const c = await call(admin, mockReq({ query: { action: 'customers' }, cookie: ownerCookie }));
  eq('customers 200', c.status, 200);
  check('customers non-empty', c.body.customers.length > 0);

  const h = await call(admin, mockReq({ query: { action: 'history' }, cookie: ownerCookie }));
  eq('history 200', h.status, 200);

  const a = await call(admin, mockReq({ query: { action: 'audit' }, cookie: ownerCookie }));
  eq('audit owner 200', a.status, 200);
  const aStaff = await call(admin, mockReq({ query: { action: 'audit' }, cookie: staffCookie }));
  eq('audit staff 403', aStaff.status, 403);

  const st = await call(admin, mockReq({ query: { action: 'staff' }, cookie: ownerCookie }));
  eq('staff list owner 200', st.status, 200);
  const stStaff = await call(admin, mockReq({ query: { action: 'staff' }, cookie: staffCookie }));
  eq('staff list staff 403', stStaff.status, 403);
});

await section('Admin: approve stamp request', async () => {
  const pending = await call(admin, mockReq({ query: { action: 'pending' }, cookie: ownerCookie }));
  const reqId = pending.body.requests[0].id;
  const approve = await call(admin, mockReq({
    method: 'POST', query: { action: 'approve' }, cookie: ownerCookie, body: { requestId: reqId },
  }));
  eq('approve 200', approve.status, 200);
  eq('approve stamp_number 1', approve.body.stamp_number, 1);
  eq('approve balance 1', approve.body.balance, 1);
  eq('approve no reward yet', approve.body.reward_unlocked, false);

  // approval already handled → 409
  const again = await call(admin, mockReq({
    method: 'POST', query: { action: 'approve' }, cookie: ownerCookie, body: { requestId: reqId },
  }));
  eq('approve twice 409', again.status, 409);

  // non-approver cannot approve
  const reader = await call(admin, mockReq({
    method: 'POST', query: { action: 'approve' }, cookie: readerCookie, body: { requestId: reqId },
  }));
  eq('non-approver 403', reader.status, 403);
});

await section('Admin: create-request + reward unlock at target', async () => {
  // Aarav needs 5 more stamps to reach target 6. Create requests via admin and approve.
  const token = globalThis.__token;
  const card = await call(customer, mockReq({ method: 'POST', query: { action: 'card' }, body: { token } }));
  const cardId = card.body.business ? null : null; // card payload has no id; get from customers list
  const cust = await call(admin, mockReq({ query: { action: 'customers' }, cookie: ownerCookie }));
  const aarav = cust.body.customers.find((c) => c.name === 'Aarav Sharma');
  eq('found aarav card', aarav.card_id != null, true);

  let balance = 1;
  for (let i = 0; i < 4; i++) {
    const cr = await call(admin, mockReq({
      method: 'POST', query: { action: 'create-request' }, cookie: ownerCookie, body: { cardId: aarav.card_id },
    }));
    eq(`create-request ${i + 2}`, cr.status, 200);
    const p = await call(admin, mockReq({ query: { action: 'pending' }, cookie: ownerCookie }));
    const req = p.body.requests.find((x) => x.customer.name === 'Aarav Sharma');
    const ap = await call(admin, mockReq({
      method: 'POST', query: { action: 'approve' }, cookie: ownerCookie, body: { requestId: req.id },
    }));
    eq(`approve ${i + 2}`, ap.status, 200);
    balance++;
  }
  // balance should now be 5, no reward yet
  const card2 = await call(customer, mockReq({ method: 'POST', query: { action: 'card' }, body: { token } }));
  eq('balance 5', card2.body.balance, 5);
  eq('reward still null', card2.body.reward, null);

  // one more → reaches target 6, reward unlocks
  const cr = await call(admin, mockReq({
    method: 'POST', query: { action: 'create-request' }, cookie: ownerCookie, body: { cardId: aarav.card_id },
  }));
  eq('create-request final', cr.status, 200);
  const p = await call(admin, mockReq({ query: { action: 'pending' }, cookie: ownerCookie }));
  const req = p.body.requests.find((x) => x.customer.name === 'Aarav Sharma');
  const ap = await call(admin, mockReq({
    method: 'POST', query: { action: 'approve' }, cookie: ownerCookie, body: { requestId: req.id },
  }));
  eq('approve final', ap.status, 200);
  eq('reward unlocked', ap.body.reward_unlocked, true);
  eq('balance 6', ap.body.balance, 6);

  const card3 = await call(customer, mockReq({ method: 'POST', query: { action: 'card' }, body: { token } }));
  eq('card reward available', card3.body.reward?.status, 'available');

  // customer cannot request more when cycle complete
  const reqMore = await call(customer, mockReq({ method: 'POST', query: { action: 'request' }, body: { token } }));
  eq('request when complete 409', reqMore.status, 409);

  // admin cannot create-request when cycle complete
  const cr2 = await call(admin, mockReq({
    method: 'POST', query: { action: 'create-request' }, cookie: ownerCookie, body: { cardId: aarav.card_id },
  }));
  eq('create-request when complete 409', cr2.status, 409);
});

await section('Admin: reverse stamp revokes reward', async () => {
  const hist = await call(admin, mockReq({ query: { action: 'history' }, cookie: ownerCookie }));
  const aaravEntries = hist.body.entries.filter((e) => e.customer.name === 'Aarav Sharma' && e.type === 'award');
  const last = aaravEntries[0];
  eq('found last award', last != null, true);

  // reverse without reason → 400
  const noReason = await call(admin, mockReq({
    method: 'POST', query: { action: 'reverse' }, cookie: ownerCookie, body: { ledgerId: last.id },
  }));
  eq('reverse no reason 400', noReason.status, 400);

  const rev = await call(admin, mockReq({
    method: 'POST', query: { action: 'reverse' }, cookie: ownerCookie, body: { ledgerId: last.id, reason: 'Mistake' },
  }));
  eq('reverse 200', rev.status, 200);
  eq('reverse revoked reward', rev.body.reward_revoked, true);

  // reverse again → 409
  const rev2 = await call(admin, mockReq({
    method: 'POST', query: { action: 'reverse' }, cookie: ownerCookie, body: { ledgerId: last.id, reason: 'Again' },
  }));
  eq('reverse twice 409', rev2.status, 409);

  // staff cannot reverse (owner only)
  const staffRev = await call(admin, mockReq({
    method: 'POST', query: { action: 'reverse' }, cookie: staffCookie, body: { ledgerId: last.id, reason: 'Nope' },
  }));
  eq('staff reverse 403', staffRev.status, 403);

  // card reward should be gone now
  const card = await call(customer, mockReq({ method: 'POST', query: { action: 'card' }, body: { token: globalThis.__token } }));
  eq('reward gone after reverse', card.body.reward, null);
  eq('balance back to 5', card.body.balance, 5);
});

await section('Admin: re-approve to re-unlock + redeem', async () => {
  const cust = await call(admin, mockReq({ query: { action: 'customers' }, cookie: ownerCookie }));
  const aarav = cust.body.customers.find((c) => c.name === 'Aarav Sharma');
  // create + approve the 6th stamp again to re-unlock
  const cr = await call(admin, mockReq({
    method: 'POST', query: { action: 'create-request' }, cookie: ownerCookie, body: { cardId: aarav.card_id },
  }));
  eq('re-create-request', cr.status, 200);
  const p = await call(admin, mockReq({ query: { action: 'pending' }, cookie: ownerCookie }));
  const req = p.body.requests.find((x) => x.customer.name === 'Aarav Sharma');
  const ap = await call(admin, mockReq({
    method: 'POST', query: { action: 'approve' }, cookie: ownerCookie, body: { requestId: req.id },
  }));
  eq('re-approve', ap.status, 200);
  eq('re-unlock reward', ap.body.reward_unlocked, true);

  // customer can now request? No — cycle complete. Redeem the reward.
  const rew = await call(admin, mockReq({ query: { action: 'rewards' }, cookie: ownerCookie }));
  const reward = rew.body.rewards.find((r) => r.customer_name === 'Aarav Sharma' && r.status === 'available');
  eq('found reward', reward != null, true);

  const red = await call(admin, mockReq({
    method: 'POST', query: { action: 'redeem' }, cookie: ownerCookie, body: { rewardId: reward.id },
  }));
  eq('redeem 200', red.status, 200);

  // redeem again → 409
  const red2 = await call(admin, mockReq({
    method: 'POST', query: { action: 'redeem' }, cookie: ownerCookie, body: { rewardId: reward.id },
  }));
  eq('redeem twice 409', red2.status, 409);

  // after redeem, cycle incremented and customer can request again
  const reqAgain = await call(customer, mockReq({ method: 'POST', query: { action: 'request' }, body: { token: globalThis.__token } }));
  eq('request after redeem 200', reqAgain.status, 200);
  const card = await call(customer, mockReq({ method: 'POST', query: { action: 'card' }, body: { token: globalThis.__token } }));
  eq('cycle reset balance 0', card.body.balance, 0);
  eq('reward null after redeem', card.body.reward, null);
});

await section('Admin: reject request', async () => {
  const p = await call(admin, mockReq({ query: { action: 'pending' }, cookie: ownerCookie }));
  const req = p.body.requests.find((x) => x.customer.name === 'Aarav Sharma');
  const rej = await call(admin, mockReq({
    method: 'POST', query: { action: 'reject' }, cookie: ownerCookie, body: { requestId: req.id },
  }));
  eq('reject 200', rej.status, 200);
  // rejected request no longer pending
  const p2 = await call(admin, mockReq({ query: { action: 'pending' }, cookie: ownerCookie }));
  check('request gone from pending', !p2.body.requests.some((x) => x.id === req.id));
});

await section('Admin: referral qualification', async () => {
  // Referred person requests + gets approved → referrer count should increment.
  const referredToken = globalThis.__referredToken;
  const referredCard = await call(customer, mockReq({ method: 'POST', query: { action: 'card' }, body: { token: referredToken } }));
  // create + approve one stamp for the referred customer
  const cust = await call(admin, mockReq({ query: { action: 'customers' }, cookie: ownerCookie }));
  const referred = cust.body.customers.find((c) => c.name === 'Referred Person');
  const cr = await call(admin, mockReq({
    method: 'POST', query: { action: 'create-request' }, cookie: ownerCookie, body: { cardId: referred.card_id },
  }));
  eq('referred create-request', cr.status, 200);
  const p = await call(admin, mockReq({ query: { action: 'pending' }, cookie: ownerCookie }));
  const req = p.body.requests.find((x) => x.customer.name === 'Referred Person');
  const ap = await call(admin, mockReq({
    method: 'POST', query: { action: 'approve' }, cookie: ownerCookie, body: { requestId: req.id },
  }));
  eq('referred approve', ap.status, 200);

  // check referrer's referral row qualified
  const refRow = await pg.query("select qualified_count from referrals where code = $1", [globalThis.__referrerCode]);
  eq('referrer qualified_count 1', Number(refRow.rows[0].qualified_count), 1);
  // the referred customer's own referral row should be marked qualified
  const referredRow = await pg.query(
    "select qualified_at from referrals where customer_id = (select id from customers where name = 'Referred Person')",
  );
  check('referred qualified_at set', referredRow.rows[0].qualified_at != null);
});

await section('Admin: logout', async () => {
  const lo = await call(admin, mockReq({ method: 'POST', query: { action: 'logout' }, cookie: ownerCookie }));
  eq('logout 200', lo.status, 200);
  const s = await call(admin, mockReq({ query: { action: 'session' }, cookie: ownerCookie }));
  eq('session after logout 401', s.status, 401);
});

await section('Concurrency: simultaneous stamp requests', async () => {
  // A fresh customer with no pending request and an incomplete cycle.
  const reg = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Race Tester', phone: '98769900001' },
  }));
  eq('concurrency register', reg.status, 200);
  const token = reg.body.card_token;

  // Fire two requestStamp calls at once. Exactly one may create the pending
  // request; the other must be a clean 409 (REQUEST_PENDING), never a 500.
  const [a, b] = await Promise.all([
    call(customer, mockReq({ method: 'POST', query: { action: 'request' }, body: { token } })),
    call(customer, mockReq({ method: 'POST', query: { action: 'request' }, body: { token } })),
  ]);
  const statuses = [a.status, b.status].sort();
  check('no 500 on concurrent requests', !statuses.includes(500), `(got ${statuses.join(',')})`);
  check('one success one conflict', statuses[0] === 200 && statuses[1] === 409, `(got ${statuses.join(',')})`);
  check('conflict is REQUEST_PENDING', [a, b].find((r) => r.status === 409)?.body?.error === 'REQUEST_PENDING');
});

await section('Concurrency: simultaneous approvals', async () => {
  // The earlier logout test revoked the owner session — sign in again first.
  const relogin = await call(admin, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { email: 'owner@example.com', password: 'ownerpass' },
  }));
  ownerCookie = relogin.headers.setCookie[0].split(';')[0];

  // Create a pending request for a fresh customer, then approve it twice at once.
  const reg = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Double Approve', phone: '98769900002' },
  }));
  const token = reg.body.card_token;
  await call(customer, mockReq({ method: 'POST', query: { action: 'request' }, body: { token } }));
  const cust = await call(admin, mockReq({ query: { action: 'customers' }, cookie: ownerCookie }));
  const card = cust.body.customers.find((c) => c.name === 'Double Approve');
  // create-request is idempotent-safe; use the existing pending request instead.
  const pending = await call(admin, mockReq({ query: { action: 'pending' }, cookie: ownerCookie }));
  const req = pending.body.requests.find((r) => r.customer.name === 'Double Approve');
  eq('found pending for double-approve', req != null, true);

  const [a, b] = await Promise.all([
    call(admin, mockReq({ method: 'POST', query: { action: 'approve' }, cookie: ownerCookie, body: { requestId: req.id } })),
    call(admin, mockReq({ method: 'POST', query: { action: 'approve' }, cookie: ownerCookie, body: { requestId: req.id } })),
  ]);
  const statuses = [a.status, b.status].sort();
  check('no 500 on concurrent approvals', !statuses.includes(500), `(got ${statuses.join(',')})`);
  check('one approve, one conflict', statuses[0] === 200 && statuses[1] === 409, `(got ${statuses.join(',')})`);
});

await section('Inactive customer', async () => {
  const reg = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Gone Inactive', phone: '98769900003' },
  }));
  const token = reg.body.card_token;
  const cust = await call(admin, mockReq({ query: { action: 'customers' }, cookie: ownerCookie }));
  const card = cust.body.customers.find((c) => c.name === 'Gone Inactive');
  eq('inactive customer registered', reg.status, 200);

  // Mark them inactive at the DB level (the only way the app can flip a customer).
  await pg.query("update customers set status = 'inactive' where name = 'Gone Inactive'");

  // Customer-facing flows must reject with CUSTOMER_INACTIVE (403), not 500.
  const cardRes = await call(customer, mockReq({ method: 'POST', query: { action: 'card' }, body: { token } }));
  eq('inactive card 403', cardRes.status, 403);
  eq('inactive card code', cardRes.body?.error, 'CUSTOMER_INACTIVE');
  const reqRes = await call(customer, mockReq({ method: 'POST', query: { action: 'request' }, body: { token } }));
  eq('inactive request 403', reqRes.status, 403);

  // Admin cannot create a request for an inactive customer.
  const cr = await call(admin, mockReq({
    method: 'POST', query: { action: 'create-request' }, cookie: ownerCookie, body: { cardId: card.card_id },
  }));
  eq('inactive create-request 403', cr.status, 403);

  // Admin cannot approve a stamp for an inactive customer (insert a request directly).
  await pg.query('insert into stamp_requests (business_id, card_id, status) select id, $1, \'pending\' from businesses where slug = \'default\'', [card.card_id]);
  const pending = await call(admin, mockReq({ query: { action: 'pending' }, cookie: ownerCookie }));
  const req = pending.body.requests.find((r) => r.customer.name === 'Gone Inactive');
  eq('found inactive pending', req != null, true);
  const ap = await call(admin, mockReq({
    method: 'POST', query: { action: 'approve' }, cookie: ownerCookie, body: { requestId: req.id },
  }));
  eq('inactive approve 403', ap.status, 403);
  eq('inactive approve code', ap.body?.error, 'CUSTOMER_INACTIVE');
});

await section('Edge cases', async () => {
  // unknown action
  const u = await call(customer, mockReq({ query: { action: 'nope' } }));
  eq('unknown customer action 404', u.status, 404);
  // re-login (owner cookie was cleared by the logout test) to reach the 404 path
  const relogin = await call(admin, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { email: 'owner@example.com', password: 'ownerpass' },
  }));
  const freshCookie = relogin.headers.setCookie[0].split(';')[0];
  const ua = await call(admin, mockReq({ query: { action: 'nope' }, cookie: freshCookie }));
  eq('unknown admin action 404', ua.status, 404);

  // wrong method
  const wm = await call(customer, mockReq({ query: { action: 'programme' }, method: 'POST' }));
  eq('wrong method 405', wm.status, 405);

  // invalid JSON body (raw string)
  const rawBody = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' }, body: 'not-json',
  }));
  eq('invalid json 400', rawBody.status, 400);
});

await section('Login auto-provisions business on first run', async () => {
  // Simulate a fresh DB where schema/neon.sql was never run: the business row
  // is absent. ensureBusiness should create it on login so sign-in works.
  await pg.query('delete from businesses');
  await pg.query('delete from staff_users');

  const login = await call(admin, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { email: 'owner@example.com', password: 'ownerpass' },
  }));
  eq('login succeeds without seed', login.status, 200);
  eq('login auto-creates business', login.body?.business?.slug, 'default');
  eq('auto-created target', login.body?.business?.stamp_target, 6);
  eq('auto-created qualifying product', login.body?.business?.qualifying_product, 'Coffee');

  // Re-running login must be idempotent (no duplicate business rows).
  await call(admin, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { email: 'owner@example.com', password: 'ownerpass' },
  }));
  const count = await pg.query("select count(*)::int as n from businesses where slug = 'default'");
  eq('login is idempotent', count.rows[0].n, 1);
});

await section('Gamification: achievements & streak', async () => {
  // Re-login (logout test cleared the cookie) and register a fresh customer.
  const login = await call(admin, mockReq({
    method: 'POST', query: { action: 'login' },
    body: { email: 'owner@example.com', password: 'ownerpass' },
  }));
  ownerCookie = login.headers.setCookie[0].split(';')[0];

  const reg = await call(customer, mockReq({
    method: 'POST', query: { action: 'register' },
    body: { slug: 'default', name: 'Achiever', phone: '98769900010' },
  }));
  eq('achiever registered', reg.status, 200);
  const token = reg.body.card_token;

  // Find the card id.
  const cust = await call(admin, mockReq({ query: { action: 'customers' }, cookie: ownerCookie }));
  const card = cust.body.customers.find((c) => c.name === 'Achiever');
  eq('found achiever card', card != null, true);

  const biz = await pg.query("select id from businesses where slug = 'default'");
  const bizId = biz.rows[0].id;

  // Insert 3 award rows on consecutive days (today, -1, -2) in business tz.
  await pg.query(`insert into stamp_ledger (business_id, card_id, type, stamp_number, cycle, created_at)
    values ($1, $2, 'award', 1, 1, now()),
    ($1, $2, 'award', 2, 1, now() - interval '1 day'),
    ($1, $2, 'award', 3, 1, now() - interval '2 day')`, [bizId, card.card_id]);

  const cardPayload = await call(customer, mockReq({ method: 'POST', query: { action: 'card' }, body: { token } }));
  eq('card with achievements 200', cardPayload.status, 200);
  const ach = cardPayload.body?.achievements;
  eq('achievements present', ach != null, true);
  eq('badges count', ach?.badges?.length, 8);
  eq('streak current 3', ach?.streak?.current, 3);
  eq('streak longest 3', ach?.streak?.longest, 3);
  eq('total awards', ach?.stats?.total_awards, 3);

  // First Step (1), Collector (5)? no — 3 awards: First Step unlocked, Collector locked.
  const firstStep = ach?.badges?.find((b) => b.id === 'first_step');
  eq('first_step unlocked', firstStep?.unlocked, true);
  const collector = ach?.badges?.find((b) => b.id === 'collector');
  eq('collector locked', collector?.unlocked, false);
  eq('collector progress', collector?.progress, 3);
  const onFire = ach?.badges?.find((b) => b.id === 'on_fire');
  eq('on_fire unlocked (3-day)', onFire?.unlocked, true);
  const unstoppable = ach?.badges?.find((b) => b.id === 'unstoppable');
  eq('unstoppable locked (needs 7)', unstoppable?.unlocked, false);
});

await section('Insights analytics', async () => {
  const res = await call(admin, mockReq({ query: { action: 'insights' }, cookie: ownerCookie }));
  eq('insights 200', res.status, 200);
  eq('series length 14', res.body?.series?.length, 14);
  check('series has date/stamps', typeof res.body?.series?.[0]?.date === 'string'
    && typeof res.body?.series?.[0]?.stamps === 'number', '(missing fields)');
  check('totals present', typeof res.body?.totals?.stamps === 'number'
    && typeof res.body?.totals?.customers === 'number', '(missing totals)');
  check('top_customers is array', Array.isArray(res.body?.top_customers), '(not array)');
  check('peak present or null', res.body?.peak == null || typeof res.body?.peak?.stamps === 'number', '(bad peak)');
});

await section('CSV export', async () => {
  const customers = await call(admin, mockReq({ method: 'POST', query: { action: 'export' }, cookie: ownerCookie, body: { type: 'customers' } }));
  eq('export customers 200', customers.status, 200);
  check('csv is string', typeof customers.body?.csv === 'string', '(not string)');
  check('csv has header', customers.body?.csv.includes('Name,Phone,Status'), '(missing header)');
  check('csv filename set', typeof customers.body?.filename === 'string' && customers.body.filename.endsWith('.csv'), '(bad filename)');

  const history = await call(admin, mockReq({ method: 'POST', query: { action: 'export' }, cookie: ownerCookie, body: { type: 'history' } }));
  eq('export history 200', history.status, 200);
  check('history csv header', history.body?.csv.includes('Date,Customer'), '(missing header)');

  const pending = await call(admin, mockReq({ method: 'POST', query: { action: 'export' }, cookie: ownerCookie, body: { type: 'pending' } }));
  eq('export pending 200', pending.status, 200);
  check('pending csv header', pending.body?.csv.includes('Status'), '(missing header)');

  const bad = await call(admin, mockReq({ method: 'POST', query: { action: 'export' }, cookie: ownerCookie, body: { type: 'nope' } }));
  eq('export bad type 400', bad.status, 400);
  eq('export bad type code', bad.body?.error, 'EXPORT_TYPE_INVALID');
});

// ── summary ───────────────────────────────────────────────────────────────
console.log(`\n${'─'.repeat(50)}`);
console.log(`Passed: ${passed}  Failed: ${failed}`);
if (failed) {
  console.log('\nFailures:');
  for (const f of failures) console.log('  -', f);
}
await pg.close();
process.exit(failed ? 1 : 0);
