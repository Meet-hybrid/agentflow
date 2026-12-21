-- Submission revisions (#145).

alter table submissions
  add column revision int,
  add column run_id bigint references agent_runs(id) on delete set null;

update submissions set revision = attempt where revision is null;

alter table submissions
  alter column revision set not null,
  add constraint submissions_task_revision_key unique (task_id, revision);

create or replace function submissions_default_revision() returns trigger as $$
begin
  if new.revision is null then
    new.revision := new.attempt;
  end if;
  return new;
end;
$$ language plpgsql;

create trigger submissions_default_revision_trg
  before insert on submissions
  for each row execute function submissions_default_revision();
