-- Per-user, per-event in-app notification toggles (#217). A missing row means enabled.
create table notification_preferences (
  user_id uuid not null references users(id) on delete cascade,
  type text not null,
  in_app boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (user_id, type)
);
