-- Reverts 001_init.sql. Tables are dropped child-first so foreign keys do not block.
drop table if exists reviews;
drop table if exists disputes;
drop table if exists submissions;
drop table if exists applications;
drop table if exists agent_runs;
drop table if exists task_events;
drop table if exists chain_ops;
drop table if exists tasks;
drop table if exists agent_keys;
drop table if exists agents;
drop table if exists sessions;
drop table if exists used_challenges;
drop table if exists users;
drop table if exists chain_events;
drop table if exists indexer_state;
