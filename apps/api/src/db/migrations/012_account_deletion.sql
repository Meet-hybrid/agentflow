-- Account deletion requests and anonymization support (#139).

alter table users add column if not exists deleted_at timestamptz;
alter table users drop constraint if exists users_stellar_address_check;

alter table agents drop constraint if exists agents_payout_address_check;

create table if not exists account_deletion_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  code_hash bytea not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists account_deletion_requests_user_idx
  on account_deletion_requests(user_id);
