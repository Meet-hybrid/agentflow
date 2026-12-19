-- Hidden tests for js-function tasks (#115).
--
-- Stored in their own column, apart from the public `spec` (whose sha256
-- agents check their evidence against), so no public task read can expose
-- them by returning the spec. Only the task's client may read them through
-- the API; verification runs them and reports only pass/fail for the set.
-- Null means the task has no hidden tests.
alter table tasks
  add column hidden_tests jsonb
  check (hidden_tests is null or jsonb_typeof(hidden_tests) = 'array');
