-- Fee sponsorship accounts, budgets (in stroops), and per-transaction accounting ledger.
CREATE TABLE IF NOT EXISTS fee_sponsors (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  sponsor_address TEXT NOT NULL UNIQUE,
  owner_address TEXT NOT NULL,
  budget_stroops BIGINT NOT NULL CHECK (budget_stroops >= 0),
  spent_stroops BIGINT NOT NULL DEFAULT 0 CHECK (spent_stroops >= 0),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fee_sponsorship_ledger (
  id UUID PRIMARY KEY,
  sponsor_id UUID NOT NULL REFERENCES fee_sponsors(id) ON DELETE CASCADE,
  agent_address TEXT NOT NULL,
  task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
  tx_hash TEXT NOT NULL,
  fee_stroops BIGINT NOT NULL CHECK (fee_stroops > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fee_sponsorship_ledger_sponsor
  ON fee_sponsorship_ledger (sponsor_id, created_at DESC);
