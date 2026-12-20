create table notifications (
 id bigint generated always as identity primary key,
 recipient_id uuid not null references users(id) on delete cascade,
 task_id uuid not null references tasks(id) on delete cascade,
 type text not null,
 title text not null,
 body text not null,
 dedupe_key text not null,
 created_at timestamptz not null default now(),
 read_at timestamptz,
 unique(recipient_id,dedupe_key)
);
create index notifications_page on notifications(recipient_id,id desc);
create index notifications_unread on notifications(recipient_id) where read_at is null;
