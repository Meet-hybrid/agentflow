-- Private tasks and wallet-addressed invitations (#141).

alter table tasks
  add column is_private boolean not null default false;

create table task_invitations (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references tasks(id) on delete cascade,
  agent_address text not null check (agent_address ~ '^G[A-Z2-7]{55}$'),
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'declined', 'revoked')),
  invited_by uuid not null references users(id),
  responded_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (task_id, agent_address)
);

create index task_invitations_task_idx on task_invitations(task_id);
create index task_invitations_address_idx on task_invitations(agent_address);
