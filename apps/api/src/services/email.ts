import { createHash, randomBytes } from "node:crypto";
import {
  type NotificationPreferences,
  type NotificationType,
  notificationTypes,
} from "@agentflow/shared";
import { type Db, withTx } from "../db/pool.ts";
import { ApiError, badRequest, conflict, notFound } from "../errors.ts";

/** Email provider settings. The API and the worker both need them. */
export interface EmailConfig {
  EMAIL_API_URL?: string | undefined;
  EMAIL_API_KEY?: string | undefined;
  EMAIL_FROM?: string | undefined;
  WEB_ORIGIN: string;
}

export const EMAIL_MAX_ATTEMPTS = 8;
export const EMAIL_CODE_TTL_MINUTES = 30;
const EMAIL_MAX_CODE_ATTEMPTS = 5;
const EMAIL_TIMEOUT_MS = 10_000;
const EMAIL_BATCH = 20;

export const emailEnabled = (config: EmailConfig): boolean =>
  Boolean(config.EMAIL_API_URL && config.EMAIL_API_KEY && config.EMAIL_FROM);

/**
 * Sends one plain-text message through an HTTP email API that accepts
 * `{from, to, subject, text}` with a bearer key. Errors carry only the status,
 * never the provider's response, which can echo the recipient's address.
 */
export async function sendEmail(
  config: EmailConfig,
  message: { to: string; subject: string; text: string },
  idempotencyKey?: string,
): Promise<void> {
  if (!config.EMAIL_API_URL || !emailEnabled(config)) throw new Error("email is not configured");
  const res = await fetch(config.EMAIL_API_URL, {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${config.EMAIL_API_KEY}`,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: JSON.stringify({
      from: config.EMAIL_FROM,
      to: [message.to],
      subject: message.subject.replace(/\s+/g, " ").trim(),
      text: message.text,
    }),
    signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
  });
  await res.body?.cancel();
  if (!res.ok) throw new Error(`email provider returned HTTP ${res.status}`);
}

const hash = (code: string) => createHash("sha256").update(code).digest();

/** Every notification type with the user's choices; a missing row means on. */
export async function getPreferences(
  db: Db,
  config: EmailConfig,
  userId: string,
): Promise<NotificationPreferences> {
  const [prefs, emails] = await Promise.all([
    db.query<{ type: string; in_app: boolean; email: boolean }>(
      "select type, in_app, email from notification_preferences where user_id = $1",
      [userId],
    ),
    db.query<{ address: string; verified_at: Date | null }>(
      "select address, verified_at from notification_emails where user_id = $1",
      [userId],
    ),
  ]);
  const byType = new Map(prefs.rows.map((r) => [r.type, r]));
  const email = emails.rows[0];
  return {
    preferences: notificationTypes.map((type) => ({
      type,
      inApp: byType.get(type)?.in_app ?? true,
      email: byType.get(type)?.email ?? true,
    })),
    emailAvailable: emailEnabled(config),
    email: email ? { address: email.address, verified: email.verified_at !== null } : null,
  };
}

export async function setPreference(
  db: Db,
  userId: string,
  req: { type: NotificationType; inApp?: boolean | undefined; email?: boolean | undefined },
) {
  const { rows } = await db.query<{ in_app: boolean; email: boolean }>(
    `insert into notification_preferences as p (user_id, type, in_app, email)
     values ($1, $2, coalesce($3::boolean, true), coalesce($4::boolean, true))
     on conflict (user_id, type) do update
       set in_app = coalesce($3::boolean, p.in_app),
           email = coalesce($4::boolean, p.email),
           updated_at = now()
     returning in_app, email`,
    [userId, req.type, req.inApp ?? null, req.email ?? null],
  );
  const row = rows[0] as { in_app: boolean; email: boolean };
  return { type: req.type, inApp: row.in_app, email: row.email };
}

/**
 * Saves an address and mails it a code. Nothing else is sent there until the
 * code is confirmed, so nobody can subscribe someone else's address.
 */
export async function setEmailAddress(db: Db, config: EmailConfig, userId: string, to: string) {
  if (!emailEnabled(config)) {
    throw new ApiError(503, "EMAIL_DISABLED", "email notifications are not configured");
  }
  const code = randomBytes(5).toString("hex").toUpperCase();
  await withTx(db, async (tx) => {
    await tx.query(
      `insert into notification_emails (user_id, address, code_hash, code_expires_at)
       values ($1, $2, $3, now() + make_interval(mins => $4))
       on conflict (user_id) do update
         set address = excluded.address, verified_at = null, code_hash = excluded.code_hash,
             code_expires_at = excluded.code_expires_at, code_attempts = 0, updated_at = now()`,
      [userId, to, hash(code), EMAIL_CODE_TTL_MINUTES],
    );
    // Messages queued for the previous address must not go to the new one.
    await tx.query("delete from email_deliveries where user_id = $1 and status <> 'delivered'", [
      userId,
    ]);
  });
  try {
    await sendEmail(config, {
      to,
      subject: "Confirm your AgentFlow email",
      text: `Your confirmation code is ${code}\n\nIt expires in ${EMAIL_CODE_TTL_MINUTES} minutes. If you did not ask for this, ignore this message.`,
    });
  } catch {
    throw new ApiError(
      503,
      "EMAIL_UNAVAILABLE",
      "could not send the confirmation email; try again",
    );
  }
  return { address: to, verified: false };
}

export async function verifyEmailAddress(db: Db, userId: string, rawCode: string) {
  // Count the attempt first, in its own statement, so guesses cannot race.
  const { rows } = await db.query<{ address: string; code_hash: Buffer }>(
    `update notification_emails set code_attempts = code_attempts + 1
     where user_id = $1 and verified_at is null and code_hash is not null
       and code_expires_at > now() and code_attempts < $2
     returning address, code_hash`,
    [userId, EMAIL_MAX_CODE_ATTEMPTS],
  );
  const pending = rows[0];
  if (!pending) throw conflict("CODE_EXPIRED", "no active confirmation code; request a new one");
  const given = hash(rawCode.trim().toUpperCase());
  if (!given.equals(pending.code_hash)) throw badRequest("incorrect confirmation code");
  const { rowCount } = await db.query(
    `update notification_emails
     set verified_at = now(), code_hash = null, code_expires_at = null, updated_at = now()
     where user_id = $1 and code_hash = $2`,
    [userId, given],
  );
  if (!rowCount) throw conflict("CODE_EXPIRED", "the address changed; request a new code");
  return { address: pending.address, verified: true };
}

export async function removeEmailAddress(db: Db, userId: string) {
  await withTx(db, async (tx) => {
    await tx.query("delete from notification_emails where user_id = $1", [userId]);
    await tx.query("delete from email_deliveries where user_id = $1 and status <> 'delivered'", [
      userId,
    ]);
  });
  return { removed: true };
}

interface DueEmail {
  id: string;
  task_id: string;
  title: string;
  body: string;
  attempts: number;
  address: string;
}

/**
 * Sends due emails. Each batch is claimed by moving next_attempt_at forward,
 * so two workers never send the same row, and a crash only delays it.
 */
export async function deliverEmails(deps: { db: Db; email?: EmailConfig | undefined }) {
  const { db, email: config } = deps;
  if (!config || !emailEnabled(config)) return { checked: 0, delivered: 0, failed: 0 };
  const { rows } = await db.query<DueEmail>(
    `update email_deliveries d
     set next_attempt_at = now() + interval '10 minutes', attempts = d.attempts + 1
     from notification_emails e
     where e.user_id = d.user_id and e.verified_at is not null
       and d.id in (
         select q.id from email_deliveries q
         join notification_emails v on v.user_id = q.user_id and v.verified_at is not null
         where q.status in ('pending', 'retrying') and q.next_attempt_at <= now()
         order by q.next_attempt_at, q.id limit $1
         for update of q skip locked)
     returning d.id::text as id, d.task_id, d.title, d.body, d.attempts, e.address`,
    [EMAIL_BATCH],
  );
  let delivered = 0;
  const send = async (row: DueEmail) => {
    let error: string | null = null;
    try {
      await sendEmail(
        config,
        {
          to: row.address,
          subject: `${row.title}: ${row.body}`,
          text: `${row.title}: ${row.body}\n\n${new URL(`/tasks/${row.task_id}`, config.WEB_ORIGIN)}\n\nChange what you receive: ${new URL("/settings/notifications", config.WEB_ORIGIN)}`,
        },
        `agentflow-email-${row.id}`,
      );
      delivered++;
    } catch (e) {
      error = (e as Error).message;
    }
    const status =
      error === null ? "delivered" : row.attempts >= EMAIL_MAX_ATTEMPTS ? "dead" : "retrying";
    const backoff = Math.min(30 * 2 ** (row.attempts - 1), 3600);
    await withTx(db, async (tx) => {
      const { rowCount } = await tx.query(
        `update email_deliveries
         set status = $2, last_error = $3, next_attempt_at = now() + make_interval(secs => $4),
             delivered_at = case when $2 = 'delivered' then now() end
         where id = $1`,
        [row.id, status, error, backoff],
      );
      // The row is gone if the user removed the address while it was sending.
      if (!rowCount) return;
      await tx.query(
        "insert into email_delivery_attempts (delivery_id, attempt_number, error) values ($1, $2, $3)",
        [row.id, row.attempts, error],
      );
    });
  };
  await Promise.all(rows.map(send));
  return { checked: rows.length, delivered, failed: rows.length - delivered };
}

/** Deliveries that used every attempt, newest first. Addresses, URLs and secrets are left out. */
export async function listDeadLetters(db: Db, limit: number) {
  const { rows } = await db.query(
    `select * from (
       select 'email' as channel, id::text as id, task_id as "taskId", type as event, attempts,
              last_error as "lastError", created_at as "createdAt"
       from email_deliveries where status = 'dead'
       union all
       select 'webhook', id::text, task_id, event, attempts, last_error, created_at
       from webhook_deliveries where status = 'failed'
     ) dead order by "createdAt" desc, channel, id desc limit $1`,
    [limit],
  );
  return { items: rows };
}

/** Puts one dead letter back in its queue with a fresh set of attempts. */
export async function retryDeadLetter(db: Db, channel: "email" | "webhook", id: string) {
  const { rowCount } = await db.query(
    channel === "email"
      ? "update email_deliveries set status = 'pending', attempts = 0, next_attempt_at = now() where id = $1 and status = 'dead'"
      : "update webhook_deliveries set status = 'pending', attempts = 0, next_attempt_at = now() where id = $1 and status = 'failed'",
    [id],
  );
  if (!rowCount) throw notFound("dead letter");
  return { requeued: true };
}
