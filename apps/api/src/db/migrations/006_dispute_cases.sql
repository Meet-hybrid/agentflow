-- Structured dispute evidence cases keyed by task id (#135).
create table dispute_cases (
  task_id uuid primary key references tasks(id) on delete cascade,
  client_statement text check (client_statement is null or char_length(client_statement) between 1 and 5000),
  client_links jsonb not null default '[]',
  client_updated_at timestamptz,
  payee_statement text check (payee_statement is null or char_length(payee_statement) between 1 and 5000),
  payee_links jsonb not null default '[]',
  payee_updated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
