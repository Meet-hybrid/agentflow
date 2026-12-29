-- Reverts 012_account_deletion.sql.
drop table if exists account_deletion_requests;
alter table users drop column if exists deleted_at;
alter table users
  add constraint users_stellar_address_check check (stellar_address ~ '^G[A-Z2-7]{55}$');
alter table agents
  add constraint agents_payout_address_check check (payout_address ~ '^G[A-Z2-7]{55}$');
