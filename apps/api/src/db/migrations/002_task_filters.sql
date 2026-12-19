-- Supports marketplace filtering by status, task type and reward range (#86).
create index tasks_filter_idx on tasks(status, task_type, amount);
create index tasks_type_amount_idx on tasks(task_type, amount);
