-- Fee sponsorship accounts, budget limits, and per-transaction accounting ledger.

create table if not exists fee_sponsors (
  id uuid primary key,
  owner_id uuid not null references users(id) on delete cascade,
  sponsor_address text not null,
  label text not null default '',
  budget_stroops bigint not null check (budget_stroops >= 0),
  spent_stroops bigint not null default 0 check (spent_stroops >= 0),
  max_fee_per_tx_stroops bigint not null default 1000000 check (max_fee_per_tx_stroops > 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_fee_sponsors_owner on fee_sponsors(owner_id);

create table if not exists fee_sponsorship_ledger (
  id uuid primary key,
  sponsor_id uuid not null references fee_sponsors(id) on delete cascade,
  task_id uuid references tasks(id) on delete set null,
  chain_op_id uuid references chain_ops(id) on delete set null,
  beneficiary_address text not null,
  tx_hash text not null,
  fee_stroops bigint not null check (fee_stroops > 0),
  created_at timestamptz not null default now()
);

create index if not exists idx_fee_sponsorship_ledger_sponsor on fee_sponsorship_ledger(sponsor_id, created_at desc);
