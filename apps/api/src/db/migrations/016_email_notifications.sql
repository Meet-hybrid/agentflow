-- Email channel for task notifications (#217). Rows in email_deliveries are the
-- delivery queue; status 'dead' is the dead-letter state.
alter table notification_preferences add column email boolean not null default true;

create table notification_emails (
  user_id uuid primary key references users(id) on delete cascade,
  address text not null,
  verified_at timestamptz,
  code_hash bytea,
  code_expires_at timestamptz,
  code_attempts integer not null default 0,
  updated_at timestamptz not null default now()
);

create table email_deliveries (
  id bigserial primary key,
  user_id uuid not null references users(id) on delete cascade,
  task_id uuid not null references tasks(id) on delete cascade,
  type text not null,
  title text not null,
  body text not null,
  dedupe_key text not null,
  status text not null default 'pending'
    check (status in ('pending', 'retrying', 'delivered', 'dead')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, dedupe_key)
);
create index email_deliveries_due_idx on email_deliveries(status, next_attempt_at);

create table email_delivery_attempts (
  id bigserial primary key,
  delivery_id bigint not null references email_deliveries(id) on delete cascade,
  attempt_number integer not null,
  error text,
  attempted_at timestamptz not null default now()
);
create index email_delivery_attempts_delivery_idx on email_delivery_attempts(delivery_id);
