alter table submissions
  add column rubric_final_score numeric(3, 2)
    check (rubric_final_score between 0 and 5),
  add column rubric_review_count integer not null default 0
    check (rubric_review_count >= 0);

create table rubric_reviews (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references tasks(id) on delete cascade,
  submission_id uuid not null references submissions(id) on delete cascade,
  reviewer_id uuid not null references users(id),
  scores jsonb not null,
  created_at timestamptz not null default now(),
  constraint rubric_reviews_submission_reviewer_key unique (submission_id, reviewer_id)
);

create index rubric_reviews_task_idx on rubric_reviews(task_id, created_at);
