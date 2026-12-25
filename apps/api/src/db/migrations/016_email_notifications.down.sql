-- Reverts 016_email_notifications.sql.
drop table if exists email_delivery_attempts;
drop table if exists email_deliveries;
drop table if exists notification_emails;
alter table notification_preferences drop column if exists email;
