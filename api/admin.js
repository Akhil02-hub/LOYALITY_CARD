import { wrap, sendJson, readBody, httpError } from './_lib/http.js';
import { db, tx } from './_lib/db.js';
import { createSession, deleteSession, getSession, setSessionCookie, clearSessionCookie, verifyCredentialHash } from './_lib/session.js';
import { findAccount, normalizeEmail, passwordMatches, readAccounts } from './_lib/accounts.js';

const FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILURES = 12;
const failures = new Map();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    for (const [key, entry] of failures) if (now - entry.first > FAIL_WINDOW_MS) failures.delete(key);
  }
  const entry = failures.get(ip);
  if (!entry || now - entry.first > FAIL_WINDOW_MS) failures.set(ip, { count: 1, first: now });
  else entry.count += 1;
}

function clearFailures(ip) {
  failures.delete(ip);
}

function assertMethod(method, allowed) {
  if (!allowed.includes(method)) {
    throw httpError(405, 'METHOD_NOT_ALLOWED', `Use ${allowed.join(' or ')}.`);
  }
}

function requireUuid(value, label) {
  const text = String(value ?? '').trim();
  if (!UUID_RE.test(text)) throw httpError(400, 'INVALID_ID', `A valid ${label} is required.`);
  return text;
}

function requireOwner(session) {
  if (session.staff.role !== 'owner') {
    throw httpError(403, 'FORBIDDEN', 'Only the owner can do that.');
  }
}

function requireApprover(session) {
  if (session.staff.role !== 'owner' && !session.staff.can_approve) {
    throw httpError(403, 'FORBIDDEN', 'You do not have permission to review stamp requests.');
  }
}

function assertActiveCustomer(status) {
  if (status !== 'active') {
    throw httpError(403, 'CUSTOMER_INACTIVE', 'This customer is inactive.');
  }
}

/**
 * Resolve the cookie session and make sure the account is still present and
 * unchanged in the environment allow-list. Removing a staff account, changing
 * its role/can_approve or rotating its password invalidates existing sessions
 * immediately.
 */
async function resolveSession(req) {
  const session = await getSession(req);
  if (!session) return null;
  const account = findAccount(readAccounts(process.env), session.staff.email);
  const allowed = !!account
    && account.role === session.staff.role
    && Boolean(account.canApprove) === Boolean(session.staff.can_approve)
    && verifyCredentialHash(session.credential_hash, account.password);
  if (!allowed) {
    try {
      await deleteSession(req);
    } catch (err) {
      console.error('[admin] failed to revoke disallowed session:', err);
    }
    return null;
  }
  return session;
}

async function requireSession(req, res) {
  const session = await resolveSession(req);
  if (!session) {
    clearSessionCookie(res);
    sendJson(res, 401, { error: 'UNAUTHENTICATED', message: 'Please sign in again.' });
    return null;
  }
  return session;
}

function businessTimeZone() {
  const zone = String(process.env.BUSINESS_TIMEZONE || 'Asia/Kolkata').trim() || 'Asia/Kolkata';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(new Date());
    return zone;
  } catch {
    return 'UTC';
  }
}

async function resolveBusiness(slug) {
  const cleanSlug = String(slug ?? '').trim() || 'default';
  const rows = await db`
    select id, name, slug, logo_url, accent_color, stamp_target, qualifying_product, reward_description
    from businesses
    where slug = ${cleanSlug}
    limit 1`;
  if (!rows[0]) {
    throw httpError(500, 'BUSINESS_NOT_FOUND', `No business found for slug "${cleanSlug}". Run schema/neon.sql or set BUSINESS_SLUG.`);
  }
  return rows[0];
}

// Ensure the configured business exists, creating the default seed row on
// first-run so login works without manually running schema/neon.sql.
// Idempotent: a no-op once the business row is present.
async function ensureBusiness(slug) {
  const cleanSlug = String(slug ?? '').trim() || 'default';
  const rows = await db`
    select id, name, slug, logo_url, accent_color, stamp_target, qualifying_product, reward_description
    from businesses
    where slug = ${cleanSlug}
    limit 1`;
  if (rows[0]) return rows[0];

  // Mirror schema/neon.sql's seed so an auto-provisioned business matches the
  // intended defaults (target 6, a qualifying product, a reward description).
  const seeded = await db`
    insert into businesses (name, slug, accent_color, stamp_target, qualifying_product, reward_description)
    values (
      ${cleanSlug === 'default' ? 'Your Restaurant' : cleanSlug},
      ${cleanSlug},
      '#142B23',
      6,
      'Coffee',
      'One free eligible product'
    )
    on conflict (slug) do update set name = excluded.name
    returning id, name, slug, logo_url, accent_color, stamp_target, qualifying_product, reward_description`;
  return seeded[0];
}

async function recordAudit(tx, businessId, action, actorId, targetId, metadata = {}) {
  await tx`
    insert into audit_logs (business_id, action, actor_id, target_id, metadata)
    values (${businessId}, ${action}, ${actorId || null}, ${targetId || null}, ${JSON.stringify(metadata)}::jsonb)`;
}

function publicBusiness(b) {
  return {
    id: b.id,
    name: b.name,
    slug: b.slug,
    logo_url: b.logo_url,
    accent_color: b.accent_color,
    stamp_target: b.stamp_target,
    qualifying_product: b.qualifying_product,
    reward_description: b.reward_description,
  };
}

async function approveRequest(res, session, requestId) {
  const staffId = session.staff.id;
  const businessId = session.business.id;
  const id = requireUuid(requestId, 'requestId');

  const result = await tx(async (tx) => {
    const requests = await tx`
      select id, status, card_id, business_id
      from stamp_requests
      where id = ${id} and business_id = ${businessId}
      for update`;
    if (!requests[0]) throw httpError(404, 'REQUEST_NOT_FOUND', 'This stamp request no longer exists.');
    const request = requests[0];
    if (request.status !== 'pending') throw httpError(409, 'REQUEST_NOT_PENDING', 'This request was already handled.');

    // Lock order is card -> reward everywhere, so approval, requests and
    // redemption cannot deadlock against each other.
    const cards = await tx`
      select c.id, c.customer_id, c.cycle, c.business_id, cu.status as customer_status
      from loyalty_cards c
      join customers cu on cu.id = c.customer_id
      where c.id = ${request.card_id} and c.business_id = ${businessId}
      for update of c`;
    if (!cards[0]) throw httpError(404, 'CARD_NOT_FOUND', 'This card could not be found.');
    assertActiveCustomer(cards[0].customer_status);
    const card = cards[0];

    const businesses = await tx`
      select stamp_target, reward_description from businesses where id = ${businessId}`;
    const target = Number(businesses[0]?.stamp_target || 0);
    if (target <= 0) throw httpError(500, 'INVALID_TARGET', 'This business has no valid stamp target.');

    const rewards = await tx`
      select id from rewards
      where card_id = ${card.id} and cycle = ${card.cycle} and status = 'available'
      limit 1
      for update`;
    if (rewards[0]) throw httpError(409, 'CYCLE_COMPLETE', 'Customer already has a reward waiting. Redeem it first.');

    const [balanceRow] = await tx`
      select coalesce(sum(case when type = 'award' then 1 else -1 end), 0)::int as balance
      from stamp_ledger
      where card_id = ${card.id} and cycle = ${card.cycle}`;
    const balance = Number(balanceRow?.balance || 0);
    if (balance >= target) throw httpError(409, 'CYCLE_COMPLETE', 'Customer already has a reward waiting. Redeem it first.');

    const [nextRow] = await tx`
      select coalesce(max(stamp_number), 0)::int as next
      from stamp_ledger
      where card_id = ${card.id} and cycle = ${card.cycle}`;
    const stampNumber = Number(nextRow?.next || 0) + 1;
    const rewardUnlocked = balance + 1 >= target;

    await tx`
      insert into stamp_ledger (business_id, card_id, type, stamp_number, cycle, staff_id)
      values (${businessId}, ${card.id}, 'award', ${stampNumber}, ${card.cycle}, ${staffId})`;

    if (rewardUnlocked) {
      await tx`
        insert into rewards (business_id, card_id, cycle, status, reward_description)
        values (${businessId}, ${card.id}, ${card.cycle}, 'available', ${businesses[0]?.reward_description || null})`;
    }

    // Qualify the referral after the referred customer's first approved stamp:
    // mark their own row as qualified and increment the *referrer's* counter.
    const referrals = await tx`
      select id, referrer_customer_id
      from referrals
      where business_id = ${businessId}
        and customer_id = ${card.customer_id}
        and referrer_customer_id is not null
        and qualified_at is null
      limit 1
      for update`;
    if (referrals[0]) {
      await tx`
        update referrals set qualified_at = now()
        where id = ${referrals[0].id}`;
      await tx`
        update referrals set qualified_count = qualified_count + 1
        where business_id = ${businessId} and customer_id = ${referrals[0].referrer_customer_id}`;
    }

    await tx`
      update stamp_requests
      set status = 'approved', decided_at = now(), decided_by = ${staffId}
      where id = ${request.id}`;

    await recordAudit(tx, businessId, 'stamp_approved', staffId, request.id, {
      card_id: card.id,
      stamp_number: stampNumber,
      reward_unlocked: rewardUnlocked,
    });

    return { reward_unlocked: rewardUnlocked, balance: balance + 1, stamp_number: stampNumber };
  });

  sendJson(res, 200, { ok: true, ...result });
}

async function rejectRequest(res, session, requestId) {
  const staffId = session.staff.id;
  const businessId = session.business.id;
  const id = requireUuid(requestId, 'requestId');

  const result = await tx(async (tx) => {
    const requests = await tx`
      select id, status
      from stamp_requests
      where id = ${id} and business_id = ${businessId}
      for update`;
    if (!requests[0]) throw httpError(404, 'REQUEST_NOT_FOUND', 'This request no longer exists.');
    if (requests[0].status !== 'pending') {
      throw httpError(409, 'REQUEST_NOT_PENDING', 'This request was already handled.');
    }
    await tx`
      update stamp_requests
      set status = 'rejected', decided_at = now(), decided_by = ${staffId}
      where id = ${id}`;
    await recordAudit(tx, businessId, 'stamp_rejected', staffId, id, {});
    return { ok: true };
  });

  sendJson(res, 200, result);
}

async function reverseStamp(res, session, ledgerId, reasonRaw) {
  const staffId = session.staff.id;
  const businessId = session.business.id;
  const id = requireUuid(ledgerId, 'ledgerId');
  const reason = String(reasonRaw ?? '').trim();
  if (!reason) throw httpError(400, 'REASON_REQUIRED', 'A reason is required to reverse a stamp.');
  if (reason.length > 500) throw httpError(400, 'REASON_TOO_LONG', 'Keep the reason under 500 characters.');

  const result = await tx(async (tx) => {
    // Look the entry up first, then take the card lock before the ledger lock so
    // this serialises with approvals/redemptions on the same card.
    const preview = await tx`
      select card_id from stamp_ledger
      where id = ${id} and business_id = ${businessId} and type = 'award'
      limit 1`;
    if (!preview[0]) throw httpError(404, 'LEDGER_ENTRY_NOT_FOUND', 'This stamp entry no longer exists.');

    const cards = await tx`
      select id from loyalty_cards
      where id = ${preview[0].card_id} and business_id = ${businessId}
      for update`;
    if (!cards[0]) throw httpError(404, 'CARD_NOT_FOUND', 'This card could not be found.');

    const awards = await tx`
      select id, business_id, card_id, stamp_number, cycle
      from stamp_ledger
      where id = ${id} and business_id = ${businessId} and type = 'award'
      for update`;
    if (!awards[0]) throw httpError(404, 'LEDGER_ENTRY_NOT_FOUND', 'This stamp entry no longer exists.');
    const award = awards[0];

    const reversals = await tx`
      select id from stamp_ledger
      where card_id = ${award.card_id} and cycle = ${award.cycle}
        and stamp_number = ${award.stamp_number} and type = 'reverse'
      limit 1`;
    if (reversals[0]) throw httpError(409, 'ALREADY_REVERSED', 'This stamp has already been reversed.');

    await tx`
      insert into stamp_ledger (business_id, card_id, type, stamp_number, cycle, reason, staff_id)
      values (${award.business_id}, ${award.card_id}, 'reverse', ${award.stamp_number}, ${award.cycle}, ${reason}, ${staffId})`;

    const [balanceRow] = await tx`
      select coalesce(sum(case when type = 'award' then 1 else -1 end), 0)::int as balance
      from stamp_ledger
      where card_id = ${award.card_id} and cycle = ${award.cycle}`;
    const balance = Number(balanceRow?.balance || 0);

    const businesses = await tx`
      select stamp_target from businesses where id = ${businessId}`;
    const target = Number(businesses[0]?.stamp_target || 0);

    // Removing the stamp that completed a cycle must also withdraw the unlocked
    // (not yet redeemed) reward, otherwise a card with fewer than `target`
    // stamps would still be able to redeem a reward.
    let rewardRevoked = false;
    if (target > 0 && balance < target) {
      const removed = await tx`
        delete from rewards
        where card_id = ${award.card_id} and cycle = ${award.cycle} and status = 'available'
        returning id`;
      rewardRevoked = removed.length > 0;
    }

    await recordAudit(tx, businessId, 'stamp_reversed', staffId, award.id, {
      card_id: award.card_id,
      reason,
      balance,
      reward_revoked: rewardRevoked,
    });
    return { ok: true, reward_revoked: rewardRevoked };
  });

  sendJson(res, 200, result);
}

async function redeemReward(res, session, rewardId) {
  const staffId = session.staff.id;
  const businessId = session.business.id;
  const id = requireUuid(rewardId, 'rewardId');

  const result = await tx(async (tx) => {
    const preview = await tx`
      select id, card_id from rewards
      where id = ${id} and business_id = ${businessId}
      limit 1`;
    if (!preview[0]) throw httpError(404, 'REWARD_NOT_FOUND', 'This reward no longer exists.');

    const cards = await tx`
      select id, cycle from loyalty_cards
      where id = ${preview[0].card_id} and business_id = ${businessId}
      for update`;
    if (!cards[0]) throw httpError(404, 'CARD_NOT_FOUND', 'This card could not be found.');

    const rewards = await tx`
      select id, business_id, card_id, cycle, status
      from rewards
      where id = ${preview[0].id} and business_id = ${businessId}
      for update`;
    if (!rewards[0]) throw httpError(404, 'REWARD_NOT_FOUND', 'This reward no longer exists.');
    const reward = rewards[0];
    if (reward.status !== 'available' || reward.cycle !== cards[0].cycle) {
      throw httpError(409, 'REWARD_NOT_AVAILABLE', 'This reward has already been redeemed.');
    }

    const [balanceRow] = await tx`
      select coalesce(sum(case when type = 'award' then 1 else -1 end), 0)::int as balance
      from stamp_ledger
      where card_id = ${reward.card_id} and cycle = ${reward.cycle}`;
    const [bizRow] = await tx`
      select stamp_target from businesses where id = ${businessId}`;
    const target = Number(bizRow?.stamp_target || 0);
    if (target > 0 && Number(balanceRow?.balance || 0) < target) {
      throw httpError(409, 'REWARD_NOT_AVAILABLE', 'This reward is no longer available.');
    }

    await tx`update rewards set status = 'redeemed', redeemed_at = now() where id = ${reward.id}`;
    await tx`update loyalty_cards set cycle = cycle + 1 where id = ${reward.card_id}`;
    await recordAudit(tx, businessId, 'reward_redeemed', staffId, reward.id, {
      card_id: reward.card_id,
      cycle: reward.cycle,
    });
    return { ok: true };
  });

  sendJson(res, 200, result);
}

async function createStampRequest(res, session, cardIdRaw) {
  const staffId = session.staff.id;
  const businessId = session.business.id;
  const cardId = requireUuid(cardIdRaw, 'cardId');

  let result;
  try {
    result = await tx(async (tx) => {
      const cards = await tx`
        select c.id, c.cycle, c.business_id, b.stamp_target, cu.status as customer_status
        from loyalty_cards c
        join customers cu on cu.id = c.customer_id
        join businesses b on b.id = c.business_id
        where c.id = ${cardId} and c.business_id = ${businessId}
        for update of c`;
      if (!cards[0]) throw httpError(404, 'CARD_NOT_FOUND', 'This card could not be found.');
      assertActiveCustomer(cards[0].customer_status);
      const card = cards[0];

      const pending = await tx`
        select id from stamp_requests
        where card_id = ${card.id} and status = 'pending'
        limit 1`;
      if (pending[0]) throw httpError(409, 'REQUEST_PENDING', 'This card already has a pending request.');

      const [reward] = await tx`
        select id from rewards
        where card_id = ${card.id} and cycle = ${card.cycle} and status = 'available'
        limit 1`;
      const [balanceRow] = await tx`
        select coalesce(sum(case when type = 'award' then 1 else -1 end), 0)::int as balance
        from stamp_ledger
        where card_id = ${card.id} and cycle = ${card.cycle}`;
      const target = Number(card.stamp_target || 0);
      if (reward || (target > 0 && Number(balanceRow?.balance || 0) >= target)) {
        throw httpError(409, 'CYCLE_COMPLETE', 'Customer already has a reward waiting. Redeem it first.');
      }

      const created = await tx`
        insert into stamp_requests (business_id, card_id, requested_by, status)
        values (${businessId}, ${card.id}, ${staffId}, 'pending')
        returning id`;
      await recordAudit(tx, businessId, 'stamp_request_created', staffId, created[0].id, { card_id: card.id });
      return { ok: true, request_id: created[0].id };
    });
  } catch (err) {
    // Two staff clicked "+ Stamp" at the same instant: the partial unique index on
    // pending requests rejects the duplicate. Surface it as a clean conflict.
    if (err?.code === '23505' && /one_pending_per_card/.test(String(err.constraint || ''))) {
      throw httpError(409, 'REQUEST_PENDING', 'This card already has a pending request.');
    }
    throw err;
  }

  sendJson(res, 200, result);
}

async function handleLogin(req, res, method) {
  assertMethod(method, ['POST']);
  const ip = clientIp(req);
  if (isRateLimited(ip)) {
    sendJson(res, 429, { error: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Please wait a few minutes.' });
    return;
  }

  const body = req.body || {};
  const email = normalizeEmail(body.email);
  const password = String(body.password ?? '');
  const accounts = readAccounts(process.env);
  const account = findAccount(accounts, email);

  // Always hash once, even for unknown emails, to keep timing similar.
  const matched = passwordMatches(account ? account.password : 'not-a-real-password', password);
  if (!account || !matched) {
    recordFailure(ip);
    sendJson(res, 401, { error: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' });
    return;
  }

  const business = await ensureBusiness(process.env.BUSINESS_SLUG);
  const staff = await db`
    insert into staff_users (business_id, email, username, role, status, can_approve)
    values (${business.id}, ${account.email}, ${account.name}, ${account.role}, 'active', ${account.canApprove})
    on conflict (business_id, email) do update
    set username = excluded.username,
        role = excluded.role,
        status = 'active',
        can_approve = excluded.can_approve
    returning id, email, username, role, can_approve`;

  const token = await createSession(staff[0].id, business.id, account.password);
  setSessionCookie(res, token);
  clearFailures(ip);
  sendJson(res, 200, {
    ok: true,
    staff: {
      id: staff[0].id,
      email: staff[0].email,
      username: staff[0].username,
      role: staff[0].role,
      can_approve: staff[0].can_approve,
    },
    business: publicBusiness(business),
  });
}

async function handle(req, res) {
  const method = req.method || 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    req.body = await readBody(req);
  }
  const action = String(req.query?.action || req.body?.action || '');

  if (action === 'login') return handleLogin(req, res, method);

  if (action === 'logout') {
    assertMethod(method, ['POST']);
    try {
      await deleteSession(req);
    } catch (err) {
      // Always clear the browser cookie, even if the database is unreachable.
      console.error('[admin] logout delete failed:', err);
    }
    clearSessionCookie(res);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (action === 'session') {
    assertMethod(method, ['GET']);
    const session = await resolveSession(req);
    if (!session) {
      clearSessionCookie(res);
      sendJson(res, 401, { error: 'UNAUTHENTICATED', message: 'Please sign in again.' });
      return;
    }
    sendJson(res, 200, { ok: true, staff: session.staff, business: session.business });
    return;
  }

  const session = await requireSession(req, res);
  if (!session) return;
  const businessId = session.business.id;

  if (action === 'overview') {
    assertMethod(method, ['GET']);
    const timeZone = businessTimeZone();

    const [customers] = await db`select count(*)::int as count from customers where business_id = ${businessId}`;
    const [rewards] = await db`select count(*)::int as count from rewards where business_id = ${businessId} and status = 'available'`;
    const [pending] = await db`select count(*)::int as count from stamp_requests where business_id = ${businessId} and status = 'pending'`;
    const [today] = await db`
      select count(*)::int as count
      from stamp_ledger
      where business_id = ${businessId} and type = 'award'
        and created_at >= (date_trunc('day', now() at time zone ${timeZone}) at time zone ${timeZone})`;

    sendJson(res, 200, {
      ok: true,
      customers: customers.count,
      rewards_available: rewards.count,
      pending: pending.count,
      stamps_today: today.count,
    });
    return;
  }

  if (action === 'insights') {
    assertMethod(method, ['GET']);
    const timeZone = businessTimeZone();

    // 14-day stamp series (awards per day + unique collecting customers).
    const series = await db`
      with days as (
        select date_trunc('day', now() at time zone ${timeZone}) - (n * interval '1 day') as d
        from generate_series(0, 13) as n
      )
      select
        to_char(days.d, 'YYYY-MM-DD')                    as date,
        to_char(days.d, 'Mon DD')                        as label,
        coalesce(count(led.id), 0)::int                  as stamps,
        coalesce(count(distinct led.card_id), 0)::int    as customers
      from days
      left join stamp_ledger led
        on led.business_id = ${businessId}
       and led.type = 'award'
       and date_trunc('day', led.created_at at time zone ${timeZone}) = days.d
      group by days.d
      order by days.d`;

    const [totals] = await db`
      select
        (select count(*)::int from stamp_ledger where business_id = ${businessId} and type = 'award')            as stamps,
        (select count(*)::int from rewards where business_id = ${businessId} and status = 'available')          as rewards_available,
        (select count(*)::int from customers where business_id = ${businessId})                                 as customers,
        (select coalesce(sum(qualified_count), 0)::int from referrals r
           join customers cu on cu.id = r.customer_id
           join loyalty_cards c on c.id = cu.id
          where c.business_id = ${businessId})                                                             as referrals_qualified,
        (select count(*)::int from stamp_requests where business_id = ${businessId} and status = 'approved')   as approved,
        (select count(*)::int from stamp_requests where business_id = ${businessId} and status = 'rejected')   as rejected`;

    const topCustomers = await db`
      select cu.name as name,
             count(led.id)::int as stamps,
             count(distinct led.cycle)::int as cycles
      from stamp_ledger led
      join loyalty_cards c on c.id = led.card_id
      join customers cu on cu.id = c.customer_id
      where led.business_id = ${businessId} and led.type = 'award'
      group by cu.id, cu.name
      order by stamps desc, cu.name asc
      limit 5`;

    const decided = Number(totals.approved) + Number(totals.rejected);
    const peak = series.reduce(
      (best, row) => (Number(row.stamps) > Number(best?.stamps || 0) ? row : best),
      null,
    );

    sendJson(res, 200, {
      ok: true,
      range_days: 14,
      series: series.map((row) => ({
        date: row.date,
        label: row.label,
        stamps: Number(row.stamps),
        customers: Number(row.customers),
      })),
      totals: {
        stamps: Number(totals.stamps),
        rewards_available: Number(totals.rewards_available),
        customers: Number(totals.customers),
        referrals_qualified: Number(totals.referrals_qualified),
        approval_rate: decided > 0 ? Number(totals.approved) / decided : 0,
      },
      peak: peak ? { date: peak.date, label: peak.label, stamps: Number(peak.stamps) } : null,
      top_customers: topCustomers.map((row) => ({
        name: row.name,
        stamps: Number(row.stamps),
        cycles: Number(row.cycles),
      })),
    });
    return;
  }

  if (action === 'export') {
    assertMethod(method, ['GET', 'POST']);
    const type = String(req.body?.type || (req.query && req.query.type) || 'customers').trim();
    const csvEscape = (value) => {
      const cell = String(value ?? '');
      return /[",\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
    };
    const header = (cols) => cols.join(',');
    const rows = [];

    if (type === 'customers') {
      const data = await db`
        select cu.name, cu.phone, cu.status, cu.created_at,
               c.id as card_id, c.card_token,
               (select coalesce(sum(case when l.type = 'award' then 1 else -1 end), 0)
                  from stamp_ledger l where l.card_id = c.id and l.cycle = c.cycle) as balance
        from customers cu
        join loyalty_cards c on c.customer_id = cu.id
        where cu.business_id = ${businessId}
        order by cu.created_at desc`;
      rows.push(header(['Name', 'Phone', 'Status', 'Joined', 'Card ID', 'Balance']));
      for (const r of data) {
        rows.push([r.name, r.phone, r.status, r.created_at, r.card_id, r.balance].map(csvEscape).join(','));
      }
    } else if (type === 'history') {
      const data = await db`
        select l.created_at, cu.name as customer, l.type, l.stamp_number, l.cycle,
               cu.phone, st.username as staff
        from stamp_ledger l
        join loyalty_cards c on c.id = l.card_id
        join customers cu on cu.id = c.customer_id
        left join staff_users st on st.id = l.staff_id
        where l.business_id = ${businessId}
        order by l.created_at desc
        limit 1000`;
      rows.push(header(['Date', 'Customer', 'Phone', 'Type', 'Stamp #', 'Cycle', 'Staff']));
      for (const r of data) {
        rows.push([r.created_at, r.customer, r.phone, r.type, r.stamp_number, r.cycle, r.staff].map(csvEscape).join(','));
      }
    } else if (type === 'pending') {
      const data = await db`
        select r.created_at, cu.name as customer, r.card_id, r.status, r.note,
               st.username as staff
        from stamp_requests r
        join loyalty_cards c on c.id = r.card_id
        join customers cu on cu.id = c.customer_id
        left join staff_users st on st.id = r.requested_by
        where r.business_id = ${businessId}
        order by r.created_at desc`;
      rows.push(header(['Date', 'Customer', 'Card ID', 'Status', 'Note', 'Staff']));
      for (const r of data) {
        rows.push([r.created_at, r.customer, r.card_id, r.status, r.note, r.staff].map(csvEscape).join(','));
      }
    } else {
      throw httpError(400, 'EXPORT_TYPE_INVALID', 'Unknown export type. Use customers, history or pending.');
    }

    const csv = `\uFEFF${rows.join('\n')}\n`; // BOM so Excel reads UTF-8 correctly
    sendJson(res, 200, { ok: true, filename: `loyalty-${type}-${Date.now()}.csv`, csv });
    return;
  }

  if (action === 'pending') {
    assertMethod(method, ['GET']);
    const rows = await db`
      select r.id, r.status, r.note, r.created_at,
             c.id as card_id, cu.name as customer_name,
             st.username as staff_username, st.email as staff_email
      from stamp_requests r
      join loyalty_cards c on c.id = r.card_id
      join customers cu on cu.id = c.customer_id
      left join staff_users st on st.id = r.requested_by
      where r.business_id = ${businessId} and r.status = 'pending'
      order by r.created_at desc`;
    sendJson(res, 200, {
      ok: true,
      requests: rows.map((r) => ({
        id: r.id,
        status: r.status,
        note: r.note,
        created_at: r.created_at,
        customer: { name: r.customer_name },
        staff: r.staff_username || r.staff_email ? { username: r.staff_username, email: r.staff_email } : null,
      })),
    });
    return;
  }

  if (action === 'customers') {
    assertMethod(method, ['GET']);
    const rows = await db`
      select c.id, c.name, c.status, c.marketing_consent, c.created_at,
             card.id as card_id, card.cycle,
             coalesce((select count(*)::int from rewards r
                       where r.card_id = card.id and r.status = 'available'), 0) as available_rewards
      from customers c
      join loyalty_cards card on card.customer_id = c.id
      where c.business_id = ${businessId}
      order by c.created_at desc
      limit 200`;
    sendJson(res, 200, { ok: true, customers: rows });
    return;
  }

  if (action === 'history') {
    assertMethod(method, ['GET']);
    const rows = await db`
      select l.id, l.type, l.stamp_number, l.cycle, l.reason, l.created_at,
             cu.name as customer_name,
             st.username as staff_username, st.email as staff_email,
             (l.type = 'award' and exists (
                select 1 from stamp_ledger r
                where r.card_id = l.card_id and r.cycle = l.cycle
                  and r.stamp_number = l.stamp_number and r.type = 'reverse'
             )) as reversed
      from stamp_ledger l
      join loyalty_cards c on c.id = l.card_id
      join customers cu on cu.id = c.customer_id
      left join staff_users st on st.id = l.staff_id
      where l.business_id = ${businessId}
      order by l.created_at desc, l.id desc
      limit 150`;
    sendJson(res, 200, {
      ok: true,
      entries: rows.map((r) => ({
        id: r.id,
        type: r.type,
        stamp_number: r.stamp_number,
        cycle: r.cycle,
        reason: r.reason || null,
        created_at: r.created_at,
        customer: { name: r.customer_name },
        staff: r.staff_username || r.staff_email ? { username: r.staff_username, email: r.staff_email } : null,
        reversed: !!r.reversed,
      })),
    });
    return;
  }

  if (action === 'rewards') {
    assertMethod(method, ['GET']);
    const rows = await db`
      select r.id, r.status, r.reward_description, r.unlocked_at, r.redeemed_at, r.cycle,
             c.id as card_id, cu.name as customer_name
      from rewards r
      join loyalty_cards c on c.id = r.card_id
      join customers cu on cu.id = c.customer_id
      where r.business_id = ${businessId}
      order by r.unlocked_at desc
      limit 150`;
    sendJson(res, 200, { ok: true, rewards: rows });
    return;
  }

  if (action === 'audit') {
    assertMethod(method, ['GET']);
    requireOwner(session);
    const rows = await db`
      select id, action, actor_id, target_id, metadata, created_at
      from audit_logs
      where business_id = ${businessId}
      order by created_at desc
      limit 150`;
    sendJson(res, 200, { ok: true, entries: rows });
    return;
  }

  if (action === 'staff') {
    assertMethod(method, ['GET']);
    requireOwner(session);
    const rows = await db`
      select id, email, username, role, status, can_approve, created_at
      from staff_users
      where business_id = ${businessId}
      order by created_at asc`;
    sendJson(res, 200, { ok: true, staff: rows });
    return;
  }

  if (action === 'approve') {
    assertMethod(method, ['POST']);
    requireApprover(session);
    await approveRequest(res, session, req.body.requestId);
    return;
  }

  if (action === 'reject') {
    assertMethod(method, ['POST']);
    requireApprover(session);
    await rejectRequest(res, session, req.body.requestId);
    return;
  }

  if (action === 'reverse') {
    assertMethod(method, ['POST']);
    requireOwner(session);
    await reverseStamp(res, session, req.body.ledgerId, req.body.reason);
    return;
  }

  if (action === 'redeem') {
    assertMethod(method, ['POST']);
    await redeemReward(res, session, req.body.rewardId);
    return;
  }

  if (action === 'create-request') {
    assertMethod(method, ['POST']);
    await createStampRequest(res, session, req.body.cardId);
    return;
  }

  throw httpError(404, 'NOT_FOUND', 'Unknown admin action.');
}

export default wrap(handle);
