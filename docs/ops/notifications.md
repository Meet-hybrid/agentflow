# Notifications runbook

Task events reach people through three channels:

| Channel | Queue table | Attempts | Dead-letter state |
|---|---|---|---|
| In app | `notifications` | written with the event | none |
| Webhook | `webhook_deliveries` | 8 | `failed` |
| Email | `email_deliveries` | 8 | `dead` |

In-app rows and queued email are written in the same transaction as the event. The worker sends webhooks and email.

## Turn email on

Set all three on the API **and** the worker, then restart both:

- `EMAIL_API_URL`: an https endpoint that accepts a JSON POST of `{from, to, subject, text}`, where `to` is an array,
  with `Authorization: Bearer <key>`. Any 2xx response counts as sent. A provider with a different format needs a small proxy.
- `EMAIL_API_KEY`: the provider key. Keep it in the secrets manager.
- `EMAIL_FROM`: a sender on a domain verified with the provider.

`WEB_ORIGIN` must also be right on both, because emails link to the task page. If any of the three is missing, email is off:
users cannot add an address, and queued mail waits.

## Check delivery

```sql
select status, count(*) from email_deliveries group by status;
select attempt_number, error, attempted_at from email_delivery_attempts where delivery_id = 123 order by id;
```

Retries wait 30 seconds, then double up to one hour. Each request carries an `Idempotency-Key`. A worker that stops
mid-send leaves the row claimed for 10 minutes before it is tried again, so a provider that ignores that header can
send a duplicate.

## Handle dead letters

```sh
curl -H "x-admin-key: $ADMIN_API_KEY" "$API/admin/dead-letters"
curl -X POST -H "x-admin-key: $ADMIN_API_KEY" "$API/admin/dead-letters/email/123/retry"
```

1. Read `lastError`. `HTTP 401` or `403` means the key or sender is wrong; `429` or `5xx` is the provider.
2. Fix the cause first. A retry gets a fresh set of 8 attempts.
3. Retry each entry. For webhooks, use `webhook` as the channel.

Dead letters show the task and event but never the address or webhook URL.
