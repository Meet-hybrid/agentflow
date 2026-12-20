alter table users add column if not exists deleted_at timestamptz;
alter table users drop constraint if exists users_stellar_address_check;
alter table users add constraint users_stellar_address_check
  check (deleted_at is not null or stellar_address ~ '^G[A-Z2-7]{55}$');

create table account_deletion_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  code_hash bytea not null,
  expires_at timestamptz not null,
  cancelled_at timestamptz,
  confirmed_at timestamptz,
  created_at timestamptz not null default now()
);
create index account_deletion_requests_user_idx
  on account_deletion_requests(user_id, created_at desc);
