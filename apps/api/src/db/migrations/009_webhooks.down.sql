-- Reverts 009_webhooks.sql.
drop table if exists webhook_delivery_attempts;
drop table if exists webhook_deliveries;
drop table if exists task_webhooks;
