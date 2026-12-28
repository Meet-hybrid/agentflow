-- Task webhooks and signed delivery attempts.

create table task_webhooks (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references tasks(id) on delete cascade,
  created_by uuid not null references users(id) on delete cascade,
  url text not null,
  secret text not null,
  created_at timestamptz not null default now()
);
create index task_webhooks_task_idx on task_webhooks(task_id);

create table webhook_deliveries (
  id bigserial primary key,
  webhook_id uuid not null references task_webhooks(id) on delete cascade,
  task_id uuid not null references tasks(id) on delete cascade,
  event_id bigint references task_events(id) on delete cascade,
  event text not null,
  from_status text,
  to_status text,
  payload jsonb not null,
  status text not null default 'pending'
    check (status in ('pending', 'retrying', 'delivered', 'failed')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_attempt_at timestamptz,
  last_error text,
  response_status int,
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  unique (webhook_id, event_id)
);
create index webhook_deliveries_due_idx on webhook_deliveries(status, next_attempt_at);

create table webhook_delivery_attempts (
  id bigserial primary key,
  delivery_id bigint not null references webhook_deliveries(id) on delete cascade,
  attempt_number int not null,
  status_code int,
  error text,
  attempted_at timestamptz not null default now()
);
create index webhook_delivery_attempts_delivery_idx on webhook_delivery_attempts(delivery_id);
