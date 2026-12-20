-- Client task templates, private to their owner (#92).
create table task_templates (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references users(id) on delete cascade,
  title text not null,
  description text not null,
  acceptance_criteria text not null,
  task_type text not null,
  spec jsonb not null,
  reward_asset text not null,
  reward_amount text not null,
  deadline_length_seconds int not null check (deadline_length_seconds between 600 and 7689600),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index task_templates_owner_idx on task_templates(owner_id, updated_at desc);
