-- Reverts 002_task_filters.sql.
drop index if exists tasks_type_amount_idx;
drop index if exists tasks_filter_idx;
