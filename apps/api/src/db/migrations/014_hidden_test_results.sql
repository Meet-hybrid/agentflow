-- Hidden-test counts, kept apart from the verification report agents can read (#210).
create table hidden_test_results (
  submission_id uuid primary key references submissions(id) on delete cascade,
  passed integer not null check (passed >= 0),
  total integer not null check (total >= passed),
  created_at timestamptz not null default now()
);
