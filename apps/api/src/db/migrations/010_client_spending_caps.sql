create table spending_caps (
  client_id uuid not null references users(id) on delete cascade,
  asset_code text not null,
  period text not null check (period in ('daily', 'weekly', 'total')),
  amount numeric(39, 0) not null check (amount >= 0),
  updated_at timestamptz not null default now(),
  primary key (client_id, asset_code, period)
);

create index chain_ops_funding_usage_idx
  on chain_ops (task_id, created_at)
  where action = 'fund' and status in ('prepared', 'submitted', 'confirmed');
