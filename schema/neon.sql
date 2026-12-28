-- Omni.sitee — Neon PostgreSQL schema
-- Run this once in the Neon SQL Editor (or with psql). It creates the tables
-- used by the app and seeds the default loyalty programme.

create table if not exists businesses (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  slug text not null unique check (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  logo_url text,
  accent_color text,
  stamp_target integer not null default 10 check (stamp_target > 0),
  qualifying_product text,
  reward_description text,
  created_at timestamptz not null default now()
);

create table if not exists customers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  name text not null check (char_length(name) between 2 and 120),
  phone text not null check (phone ~ '^[0-9]{10,15}$'),
  marketing_consent boolean not null default false,
  status text not null default 'active' check (status in ('active', 'inactive')),
  created_at timestamptz not null default now(),
  unique (business_id, phone)
);

create table if not exists loyalty_cards (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  customer_id uuid not null unique references customers(id) on delete cascade,
  card_token text not null unique check (char_length(card_token) >= 32),
  cycle integer not null default 1 check (cycle > 0),
  created_at timestamptz not null default now()
);

create table if not exists staff_users (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  email text not null check (email = lower(email)),
  username text,
  role text not null check (role in ('owner', 'staff')),
  status text not null default 'active' check (status in ('active', 'disabled')),
  can_approve boolean not null default true,
  created_at timestamptz not null default now(),
  unique (business_id, email)
);

create table if not exists stamp_requests (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  card_id uuid not null references loyalty_cards(id) on delete cascade,
  requested_by uuid references staff_users(id) on delete set null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  note text,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid references staff_users(id) on delete set null
);

create table if not exists stamp_ledger (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  card_id uuid not null references loyalty_cards(id) on delete cascade,
  type text not null check (type in ('award', 'reverse')),
  stamp_number integer not null check (stamp_number > 0),
  cycle integer not null check (cycle > 0),
  reason text check (reason is null or char_length(reason) <= 500),
  staff_id uuid references staff_users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (card_id, cycle, stamp_number, type)
);

create table if not exists rewards (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  card_id uuid not null references loyalty_cards(id) on delete cascade,
  cycle integer not null check (cycle > 0),
  status text not null default 'available' check (status in ('available', 'redeemed')),
  reward_description text,
  unlocked_at timestamptz not null default now(),
  redeemed_at timestamptz,
  unique (card_id, cycle)
);

create table if not exists referrals (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  customer_id uuid not null unique references customers(id) on delete cascade,
  code text not null unique check (code ~ '^[A-Za-z0-9]{4,32}$'),
  referrer_customer_id uuid references customers(id) on delete set null,
  qualified_at timestamptz,
  qualified_count integer not null default 0 check (qualified_count >= 0),
  created_at timestamptz not null default now()
);

create table if not exists audit_logs (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  action text not null,
  actor_id uuid references staff_users(id) on delete set null,
  target_id uuid,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists admin_sessions (
  token_hash text primary key,
  staff_id uuid not null references staff_users(id) on delete cascade,
  business_id uuid not null references businesses(id) on delete cascade,
  -- scrypt-derived fingerprint of the account password that created the session.
  -- Rotating the env password makes existing rows fail verification and be revoked.
  credential_hash text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- Upgrade databases created before credential_hash existed.
alter table admin_sessions add column if not exists credential_hash text;

create index if not exists customers_business_created_idx
  on customers (business_id, created_at desc);

create index if not exists stamp_requests_business_status_idx
  on stamp_requests (business_id, status, created_at desc);

create unique index if not exists stamp_requests_one_pending_per_card
  on stamp_requests (card_id) where status = 'pending';

create index if not exists stamp_ledger_business_created_idx
  on stamp_ledger (business_id, created_at desc);

create index if not exists stamp_ledger_card_cycle_idx
  on stamp_ledger (card_id, cycle, created_at desc);

create index if not exists rewards_business_status_idx
  on rewards (business_id, status, unlocked_at desc);

create index if not exists audit_logs_business_created_idx
  on audit_logs (business_id, created_at desc);

create index if not exists admin_sessions_expires_idx
  on admin_sessions (expires_at);

-- Seed the default programme so registration and admin sign-in work on a fresh
-- database. Safe to re-run: existing businesses are left untouched.
insert into businesses (name, slug, accent_color, stamp_target, qualifying_product, reward_description)
values ('Your Restaurant', 'default', '#142B23', 6, 'Coffee', 'One free eligible product')
on conflict (slug) do nothing;
