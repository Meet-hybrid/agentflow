-- Worker liveness for platform health metrics (#169).
create table worker_state (
  id text primary key,
  last_iteration_at timestamptz not null default now()
);
