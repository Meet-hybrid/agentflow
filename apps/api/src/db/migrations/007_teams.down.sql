-- Reverts 007_teams.sql.
drop index if exists tasks_team_idx;
drop index if exists agents_team_idx;
alter table tasks drop column if exists team_id;
alter table agents drop column if exists team_id;
drop table if exists team_members;
drop table if exists teams;
