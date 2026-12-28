-- Teams, team memberships, and optional team ownership on tasks and agents (#136).
create table teams (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 80),
  description text not null default '' check (char_length(description) <= 500),
  created_by uuid not null references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table team_members (
  team_id uuid not null references teams(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null check (role in ('owner', 'admin', 'member')),
  status text not null default 'pending' check (status in ('pending', 'active')),
  added_by uuid references users(id),
  created_at timestamptz not null default now(),
  accepted_at timestamptz,
  primary key (team_id, user_id)
);
create index team_members_user_idx on team_members(user_id);

alter table tasks add column team_id uuid references teams(id) on delete set null;
create index tasks_team_idx on tasks(team_id);

alter table agents add column team_id uuid references teams(id) on delete set null;
create index agents_team_idx on agents(team_id);
