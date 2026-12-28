-- Reverts 002_hidden_tests.sql.
alter table tasks drop column if exists hidden_tests;
