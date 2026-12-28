alter table tasks
  add column search_vector tsvector generated always as (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(description, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(acceptance_criteria, '')), 'C') ||
    setweight(
      to_tsvector(
        'english',
        case when task_type = 'js-function' then coalesce(spec ->> 'prompt', '') else '' end
      ),
      'B'
    )
  ) stored;

create index tasks_search_vector_idx on tasks using gin (search_vector);
