-- Rubric criteria, reviewer assignments, and 0-5 criterion scores for rubric-review tasks.

create table if not exists rubric_criteria (
  id uuid primary key,
  task_id uuid not null references tasks(id) on delete cascade,
  position integer not null,
  title text not null,
  description text not null default '',
  max_score integer not null default 5 check (max_score between 1 and 5),
  created_at timestamptz not null default now()
);

create index if not exists idx_rubric_criteria_task on rubric_criteria(task_id, position);

create table if not exists rubric_reviews (
  id uuid primary key,
  task_id uuid not null references tasks(id) on delete cascade,
  reviewer_id uuid not null references users(id) on delete cascade,
  reviewer_address text not null,
  status text not null default 'pending' check (status in ('pending', 'completed')),
  mean_score numeric(4, 2),
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (task_id, reviewer_id)
);

create index if not exists idx_rubric_reviews_task on rubric_reviews(task_id);

create table if not exists rubric_scores (
  id uuid primary key,
  review_id uuid not null references rubric_reviews(id) on delete cascade,
  task_id uuid not null references tasks(id) on delete cascade,
  criterion_id uuid not null references rubric_criteria(id) on delete cascade,
  score integer not null check (score between 0 and 5),
  comment text not null default '',
  created_at timestamptz not null default now(),
  unique (review_id, criterion_id)
);

create index if not exists idx_rubric_scores_task on rubric_scores(task_id);
