-- Reverts 005_scoped_keys.sql.
alter table agent_keys drop column if exists scopes;
alter table agent_keys drop column if exists label;
