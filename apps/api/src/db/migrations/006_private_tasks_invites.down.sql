-- Reverts 006_private_tasks_invites.sql.
drop table if exists task_invitations;
alter table tasks drop column if exists is_private;
