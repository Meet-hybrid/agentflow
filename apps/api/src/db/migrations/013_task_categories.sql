-- Task categories and marketplace filtering by category, status and reward (#161).
alter table tasks add column category text not null default 'general';
alter table task_templates add column category text not null default 'general';

create index tasks_category_filter_idx on tasks(category, status, task_type, amount);
