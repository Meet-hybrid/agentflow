-- Reverts 013_task_categories.sql.
drop index if exists tasks_category_filter_idx;
alter table tasks drop column if exists category;
alter table task_templates drop column if exists category;
