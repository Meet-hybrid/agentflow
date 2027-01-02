-- Reverts 007_submission_revisions.sql.
drop trigger if exists submissions_default_revision_trg on submissions;
drop function if exists submissions_default_revision();
alter table submissions drop constraint if exists submissions_task_revision_key;
alter table submissions drop column if exists run_id;
alter table submissions drop column if exists revision;
