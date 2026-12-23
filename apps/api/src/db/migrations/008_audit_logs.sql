-- Redacted audit log for write requests (#144).

create table audit_logs (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  request_id text not null,
  actor_type text not null check (actor_type in ('user', 'agent', 'anonymous')),
  actor_id text,
  wallet_address text,
  agent_id uuid,
  method text not null,
  route_pattern text not null,
  resource_type text not null,
  resource_id text,
  outcome_status int not null,
  error_code text,
  detail jsonb not null default '{}'
);

create index audit_logs_created_idx on audit_logs(created_at desc, id desc);
create index audit_logs_actor_idx on audit_logs(actor_type, actor_id);
create index audit_logs_resource_idx on audit_logs(resource_type, resource_id);
create index audit_logs_outcome_idx on audit_logs(outcome_status);
