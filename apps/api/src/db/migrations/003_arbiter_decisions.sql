-- Audit trail of arbiter decisions, written only by the chain indexer (#87).
create table arbiter_decisions (
  id uuid primary key default gen_random_uuid(),
  chain_event_id text not null unique,
  task_id uuid references tasks(id) on delete set null,
  onchain_task_id text,
  arbiter_address text not null check (arbiter_address ~ '^G[A-Z2-7]{55}$'),
  payee_bps int not null check (payee_bps between 0 and 10000),
  ledger int not null,
  tx_hash text not null,
  decided_at timestamptz not null default now()
);
create index arbiter_decisions_task_idx on arbiter_decisions(task_id, decided_at desc);
create index arbiter_decisions_arbiter_idx on arbiter_decisions(arbiter_address, decided_at desc);
