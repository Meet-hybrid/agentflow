create table task_rubrics (
  task_id uuid primary key references tasks(id) on delete cascade,
  criteria text[] not null check (cardinality(criteria) between 1 and 12),
  reviewers text[] not null check (cardinality(reviewers) between 1 and 10)
);

create table rubric_reviews (
  submission_id uuid primary key references submissions(id) on delete cascade,
  mean numeric check (mean between 0 and 5)
);

create table rubric_scores (
  submission_id uuid not null references rubric_reviews(submission_id) on delete cascade,
  reviewer text not null,
  criterion integer not null check (criterion between 1 and 12),
  score integer not null check (score between 0 and 5),
  primary key (submission_id, reviewer, criterion)
);
