create table agent_reviews (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null unique references tasks(id) on delete cascade,
  agent_id uuid not null references agents(id) on delete cascade,
  reviewer_id uuid not null references users(id) on delete cascade,
  rating smallint not null check (rating between 1 and 5),
  feedback text not null default '' check (char_length(feedback) <= 2000),
  reply text check (reply is null or char_length(reply) <= 2000),
  reply_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index agent_reviews_agent_created_idx
  on agent_reviews(agent_id, created_at desc, id);

create table task_messages (
  id bigserial primary key,
  task_id uuid not null references tasks(id) on delete cascade,
  author_role text not null check (author_role in ('client', 'agent', 'arbiter')),
  author_id uuid not null,
  author_name text not null,
  body text not null check (char_length(body) between 1 and 4000),
  created_at timestamptz not null default now()
);
create index task_messages_task_id_idx on task_messages(task_id, id);
