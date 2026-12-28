import { randomBytes } from 'node:crypto';
import { db, tx } from './db.js';
import { httpError } from './http.js';

export function normalizePhone(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return digits;
  return '';
}

function cleanName(raw) {
  return String(raw ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
}

function newToken() {
  return randomBytes(32).toString('base64url');
}

function newCode() {
  return randomBytes(8).toString('hex').toUpperCase();
}

function requireToken(token) {
  const value = String(token ?? '').trim();
  if (!value) throw httpError(400, 'TOKEN_REQUIRED', 'A card token is required.');
  return value;
}

function assertActiveCustomer(status) {
  if (status !== 'active') {
    throw httpError(403, 'CUSTOMER_INACTIVE', 'This loyalty card is inactive. Please contact the business.');
  }
}

export async function findBusiness(slug) {
  const rows = await db`
    select id, name, slug, logo_url, accent_color, stamp_target, qualifying_product, reward_description
    from businesses
    where slug = ${String(slug ?? '').trim()}
    limit 1`;
  return rows[0] || null;
}

async function findCard(token) {
  const rows = await db`
    select c.id as card_id, c.cycle,
           cu.id as customer_id, cu.name as customer_name, cu.status as customer_status,
           b.id as business_id, b.name as business_name, b.slug, b.logo_url,
           b.accent_color, b.stamp_target, b.qualifying_product, b.reward_description
    from loyalty_cards c
    join customers cu on cu.id = c.customer_id
    join businesses b on b.id = c.business_id
    where c.card_token = ${token}
    limit 1`;
  return rows[0] || null;
}

export async function getCardPayload(token) {
  const row = await findCard(requireToken(token));
  if (!row) throw httpError(404, 'CARD_NOT_FOUND', 'This card could not be found.');
  assertActiveCustomer(row.customer_status);

  const [balanceRow] = await db`
    select coalesce(sum(case when type = 'award' then 1 else -1 end), 0)::int as balance
    from stamp_ledger
    where card_id = ${row.card_id} and cycle = ${row.cycle}`;
  const balance = Number(balanceRow?.balance || 0);
  const target = Number(row.stamp_target || 0);

  // Defense in depth: never advertise a reward unless the current cycle's
  // ledger balance still meets the programme target.
  let reward = null;
  if (!(target > 0 && balance < target)) {
    const rewards = await db`
      select id, status, reward_description, unlocked_at, redeemed_at
      from rewards
      where card_id = ${row.card_id} and cycle = ${row.cycle} and status = 'available'
      order by unlocked_at desc
      limit 1`;
    const rewardRow = rewards[0];
    reward = rewardRow
      ? {
          id: rewardRow.id,
          status: rewardRow.status,
          description: rewardRow.reward_description || row.reward_description || null,
          unlocked_at: rewardRow.unlocked_at,
          redeemed_at: rewardRow.redeemed_at,
        }
      : null;
  }

  const history = await db`
    select l.id, l.type, l.stamp_number, l.cycle, l.created_at,
           st.username, st.email
    from stamp_ledger l
    left join staff_users st on st.id = l.staff_id
    where l.card_id = ${row.card_id}
    order by l.created_at desc
    limit 20`;

  const referrals = await db`
    select code, qualified_count, qualified_at
    from referrals
    where customer_id = ${row.customer_id}
    limit 1`;

  const pending = await db`
    select id, status, created_at
    from stamp_requests
    where card_id = ${row.card_id} and status = 'pending'
    order by created_at desc
    limit 1`;

  const last = await db`
    select id, status, created_at, decided_at
    from stamp_requests
    where card_id = ${row.card_id}
    order by created_at desc
    limit 1`;

  return {
    business: {
      id: row.business_id,
      name: row.business_name,
      slug: row.slug,
      logo_url: row.logo_url,
      accent_color: row.accent_color,
      stamp_target: row.stamp_target,
      qualifying_product: row.qualifying_product,
      reward_description: row.reward_description,
    },
    customer: {
      id: row.customer_id,
      name: row.customer_name,
    },
    balance,
    reward,
    history: history.map((h) => ({
      id: h.id,
      type: h.type,
      stamp_number: h.stamp_number,
      cycle: h.cycle,
      created_at: h.created_at,
      staff_name: h.username || h.email || null,
    })),
    referral: referrals[0]
      ? { code: referrals[0].code, qualified_count: referrals[0].qualified_count }
      : null,
    pending_request: !!pending[0],
    last_request: last[0]
      ? {
          id: last[0].id,
          status: last[0].status,
          created_at: last[0].created_at,
          reviewed_at: last[0].decided_at,
        }
      : null,
  };
}

export async function registerCustomer({ slug, name, phone, referralCode, marketingConsent }) {
  const clean = cleanName(name);
  const normalizedPhone = normalizePhone(phone);
  if (clean.length < 2) throw httpError(400, 'NAME_INVALID', 'Please enter your name.');
  if (!normalizedPhone) throw httpError(400, 'PHONE_INVALID', 'Please enter a valid mobile number.');

  const business = await findBusiness(slug);
  if (!business) throw httpError(404, 'PROGRAMME_NOT_FOUND', `No active programme found for "${slug}".`);

  const refCode = String(referralCode ?? '').trim().toUpperCase();
  // Only an explicit truthy value records consent — a stray "false" string must
  // never be treated as opt-in marketing consent.
  const wantsMarketing = marketingConsent === true
    || marketingConsent === 1
    || ['true', '1', 'yes', 'on'].includes(String(marketingConsent ?? '').trim().toLowerCase());

  for (let attempt = 0; attempt < 4; attempt++) {
    const token = newToken();
    const code = newCode();
    try {
      return await tx(async (tx) => {
        // A customer already registered with this phone gets the same permanent
        // card back (provided the name matches), even under a concurrent sign-up.
        const existing = await tx`
          select cu.id as customer_id, cu.name, cu.status as customer_status, c.card_token
          from customers cu
          join loyalty_cards c on c.customer_id = cu.id
          where cu.business_id = ${business.id} and cu.phone = ${normalizedPhone}
          limit 1`;
        if (existing[0]) {
          if (cleanName(existing[0].name).toLowerCase() !== clean.toLowerCase()) {
            throw httpError(409, 'PHONE_EXISTS', 'This mobile number is already registered with a different name.');
          }
          assertActiveCustomer(existing[0].customer_status);
          return {
            card_token: existing[0].card_token,
            customer_id: existing[0].customer_id,
            business_slug: business.slug,
          };
        }

        let referrerId = null;
        if (refCode) {
          // A referral code belongs to the referrer's own row (customer_id), not
          // to the person who referred them. Store the referrer's customer id on
          // the new customer's row so approval can credit the right account.
          const refs = await tx`
            select customer_id
            from referrals
            where code = ${refCode} and business_id = ${business.id}
            limit 1`;
          if (!refs[0]) throw httpError(400, 'REFERRAL_INVALID', 'This referral link is invalid or expired.');
          referrerId = refs[0].customer_id;
        }

        const customers = await tx`
          insert into customers (business_id, name, phone, marketing_consent)
          values (${business.id}, ${clean}, ${normalizedPhone}, ${wantsMarketing})
          returning id`;
        const customerId = customers[0].id;

        await tx`
          insert into loyalty_cards (business_id, customer_id, card_token)
          values (${business.id}, ${customerId}, ${token})`;

        await tx`
          insert into referrals (business_id, customer_id, code, referrer_customer_id)
          values (${business.id}, ${customerId}, ${code}, ${referrerId})`;

        return {
          card_token: token,
          customer_id: customerId,
          business_slug: business.slug,
          referral_code: code,
        };
      });
    } catch (err) {
      if (err?.code !== '23505') throw err;
      const constraint = String(err.constraint || '');

      if (constraint === 'referrals_code_key' || constraint === 'loyalty_cards_card_token_key') {
        continue; // astronomically rare collision — generate a new code/token
      }

      if (constraint === 'customers_business_id_phone_key' || constraint.includes('phone')) {
        // Lost a race with a simultaneous registration for the same phone.
        const [existing] = await db`
          select cu.id as customer_id, cu.name, cu.status as customer_status, c.card_token
          from customers cu
          join loyalty_cards c on c.customer_id = cu.id
          where cu.business_id = ${business.id} and cu.phone = ${normalizedPhone}
          limit 1`;
        if (existing && cleanName(existing.name).toLowerCase() === clean.toLowerCase()) {
          assertActiveCustomer(existing.customer_status);
          return {
            card_token: existing.card_token,
            customer_id: existing.customer_id,
            business_slug: business.slug,
          };
        }
        throw httpError(409, 'PHONE_EXISTS', 'This mobile number is already registered.');
      }

      throw err;
    }
  }

  throw httpError(500, 'REGISTRATION_FAILED', 'Could not create your card. Please try again.');
}

export async function loginCustomer({ token, phone, name }) {
  const rows = await db`
    select c.card_token, cu.id as customer_id, cu.phone, cu.name, cu.status as customer_status
    from loyalty_cards c
    join customers cu on cu.id = c.customer_id
    where c.card_token = ${requireToken(token)}
    limit 1`;
  if (!rows[0]) throw httpError(404, 'CARD_NOT_FOUND', 'This card could not be found.');
  assertActiveCustomer(rows[0].customer_status);

  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone || rows[0].phone !== normalizedPhone) {
    throw httpError(400, 'LOGIN_MISMATCH', 'Those details do not match this card.');
  }
  if (cleanName(rows[0].name).toLowerCase() !== cleanName(name).toLowerCase()) {
    throw httpError(400, 'NAME_MISMATCH', 'Those details do not match this card.');
  }

  return { ok: true, customer_id: rows[0].customer_id };
}

export async function requestStamp(token) {
  const tokenValue = requireToken(token);

  return tx(async (tx) => {
    const cards = await tx`
      select c.id, c.cycle, c.business_id, b.stamp_target, cu.status as customer_status
      from loyalty_cards c
      join customers cu on cu.id = c.customer_id
      join businesses b on b.id = c.business_id
      where c.card_token = ${tokenValue}
      for update of c`;
    if (!cards[0]) throw httpError(404, 'CARD_NOT_FOUND', 'This card could not be found.');
    assertActiveCustomer(cards[0].customer_status);
    const card = cards[0];
    const target = Number(card.stamp_target || 0);

    const pending = await tx`
      select id from stamp_requests
      where card_id = ${card.id} and status = 'pending'
      limit 1`;
    if (pending[0]) throw httpError(409, 'REQUEST_PENDING', 'You already have a stamp request waiting.');

    const [balanceRow] = await tx`
      select coalesce(sum(case when type = 'award' then 1 else -1 end), 0)::int as balance
      from stamp_ledger
      where card_id = ${card.id} and cycle = ${card.cycle}`;
    const balance = Number(balanceRow?.balance || 0);

    const [reward] = await tx`
      select id from rewards
      where card_id = ${card.id} and cycle = ${card.cycle} and status = 'available'
      limit 1`;
    if (reward || (target > 0 && balance >= target)) {
      throw httpError(409, 'CYCLE_COMPLETE', 'Reward ready — ask staff to redeem it.');
    }

    const created = await tx`
      insert into stamp_requests (business_id, card_id, status)
      values (${card.business_id}, ${card.id}, 'pending')
      returning id`;
    return { status: 'pending', request_id: created[0].id };
  });
}
