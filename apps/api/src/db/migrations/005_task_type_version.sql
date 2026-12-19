-- Persist the task type version each task was created with so older tasks
-- continue verifying under their original version when newer versions are added.
alter table tasks
  add column if not exists task_type_version int not null default 1 check (task_type_version >= 1);
