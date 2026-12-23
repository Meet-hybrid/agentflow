import { capAmount, spendingCapPeriod } from "@agentflow/shared";
import { fromBaseUnits, toBaseUnits } from "@agentflow/stellar";
import type { UserPrincipal } from "../auth.ts";
import type { Config } from "../config.ts";
import { type Db, type Tx, withTx } from "../db/pool.ts";
import { badRequest, conflict } from "../errors.ts";

type Period = "daily" | "weekly" | "total";
const periods: Period[] = ["daily", "weekly", "total"];

function asset(config: Config, code: string) {
  const found = config.ASSETS.find((item) => item.code === code);
  if (!found) throw badRequest(`unsupported asset ${code}`);
  return found;
}

function amountUnits(amount: string, decimals: number) {
  try {
    return toBaseUnits(amount, decimals);
  } catch (error) {
    throw badRequest((error as Error).message);
  }
}

async function lockBudget(tx: Tx, clientId: string, assetCode: string) {
  await tx.query("select pg_advisory_xact_lock(hashtext($1), hashtext($2))", [clientId, assetCode]);
}

async function usage(tx: Db | Tx, clientId: string, assetCode: string) {
  const { rows } = await tx.query<{
    daily: string | null;
    weekly: string | null;
    total: string | null;
  }>(
    `with funding as (
       select task_id, min(created_at) as funded_at
       from chain_ops
       where action = 'fund'
         and status in ('prepared', 'submitted', 'confirmed')
         and (status <> 'prepared' or max_time > now())
       group by task_id
     )
     select
       coalesce(sum(t.amount) filter (where f.funded_at >=
         (date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')), 0)::text as daily,
       coalesce(sum(t.amount) filter (where f.funded_at >=
         (date_trunc('week', now() at time zone 'UTC') at time zone 'UTC')), 0)::text as weekly,
       coalesce(sum(t.amount), 0)::text as total
     from funding f
     join tasks t on t.id = f.task_id
     where t.client_id = $1 and t.asset_code = $2`,
    [clientId, assetCode],
  );
  return {
    daily: BigInt(rows[0]?.daily ?? "0"),
    weekly: BigInt(rows[0]?.weekly ?? "0"),
    total: BigInt(rows[0]?.total ?? "0"),
  };
}

export async function listSpendingCaps(db: Db | Tx, config: Config, user: UserPrincipal) {
  const caps = await db.query<{ asset_code: string; period: Period; amount: string }>(
    "select asset_code, period, amount::text from spending_caps where client_id = $1",
    [user.id],
  );
  const byCap = new Map(caps.rows.map((row) => [`${row.asset_code}:${row.period}`, row.amount]));
  const result = [];
  for (const item of config.ASSETS) {
    const used = await usage(db, user.id, item.code);
    for (const period of periods) {
      const cap = byCap.get(`${item.code}:${period}`);
      const limit = cap === undefined ? null : BigInt(cap);
      const current = used[period];
      result.push({
        asset: item.code,
        period,
        cap: limit === null ? null : fromBaseUnits(limit, item.decimals),
        usage: fromBaseUnits(current, item.decimals),
        remaining:
          limit === null
            ? null
            : fromBaseUnits(limit > current ? limit - current : 0n, item.decimals),
      });
    }
  }
  return result;
}

export async function projectSpending(
  db: Db,
  config: Config,
  user: UserPrincipal,
  assetCode: string,
  amountText: string,
) {
  const item = asset(config, assetCode);
  const parsed = capAmount.safeParse(amountText);
  if (!parsed.success) throw badRequest("invalid projected reward amount");
  const amount = amountUnits(parsed.data, item.decimals);
  const [capRows, used] = await Promise.all([
    db.query<{ period: Period; amount: string }>(
      "select period, amount::text from spending_caps where client_id = $1 and asset_code = $2",
      [user.id, item.code],
    ),
    usage(db, user.id, item.code),
  ]);
  const caps = new Map(capRows.rows.map((row) => [row.period, BigInt(row.amount)]));
  const periodsResult = periods.map((period) => {
    const limit = caps.get(period);
    const current = used[period];
    const projected = current + amount;
    return {
      period,
      cap: limit === undefined ? null : fromBaseUnits(limit, item.decimals),
      usage: fromBaseUnits(current, item.decimals),
      projected: fromBaseUnits(projected, item.decimals),
      remaining:
        limit === undefined
          ? null
          : fromBaseUnits(limit > current ? limit - current : 0n, item.decimals),
      allowed: limit === undefined || projected <= limit,
    };
  });
  return {
    asset: item.code,
    amount: parsed.data,
    allowed: periodsResult.every((entry) => entry.allowed),
    periods: periodsResult,
  };
}

export async function setSpendingCap(
  db: Db,
  config: Config,
  user: UserPrincipal,
  input: { asset: string; period: Period; amount: string },
) {
  const code = asset(config, input.asset);
  const parsed = capAmount.safeParse(input.amount);
  const period = spendingCapPeriod.safeParse(input.period);
  if (!parsed.success || !period.success) throw badRequest("invalid spending cap");
  const amount = amountUnits(parsed.data, code.decimals);
  return withTx(db, async (tx) => {
    await lockBudget(tx, user.id, code.code);
    await tx.query(
      `insert into spending_caps (client_id, asset_code, period, amount)
       values ($1, $2, $3, $4)
       on conflict (client_id, asset_code, period)
       do update set amount = excluded.amount, updated_at = now()`,
      [user.id, code.code, period.data, amount.toString()],
    );
    return listSpendingCaps(tx, config, user);
  });
}

export async function removeSpendingCap(
  db: Db,
  config: Config,
  user: UserPrincipal,
  assetCode: string,
  periodValue: string,
) {
  const item = asset(config, assetCode);
  const period = spendingCapPeriod.safeParse(periodValue);
  if (!period.success) throw badRequest("invalid spending cap period");
  return withTx(db, async (tx) => {
    await lockBudget(tx, user.id, item.code);
    await tx.query(
      "delete from spending_caps where client_id = $1 and asset_code = $2 and period = $3",
      [user.id, item.code, period.data],
    );
    return listSpendingCaps(tx, config, user);
  });
}

export async function assertCanFund(
  tx: Tx,
  config: Config,
  clientId: string,
  task: {
    id: string;
    asset_code: string;
    amount: string;
  },
) {
  await lockBudget(tx, clientId, task.asset_code);
  const active = await tx.query(
    `select 1 from chain_ops where task_id = $1 and action = 'fund'
       and status in ('prepared', 'submitted', 'confirmed')
       and (status <> 'prepared' or max_time > now()) limit 1`,
    [task.id],
  );
  if (active.rowCount) return;

  const item = asset(config, task.asset_code);
  const [capRows, used] = await Promise.all([
    tx.query<{ period: Period; amount: string }>(
      "select period, amount::text from spending_caps where client_id = $1 and asset_code = $2",
      [clientId, item.code],
    ),
    usage(tx, clientId, item.code),
  ]);
  const caps = new Map(capRows.rows.map((row) => [row.period, BigInt(row.amount)]));
  const reward = BigInt(task.amount);
  for (const period of periods) {
    const limit = caps.get(period);
    if (limit === undefined || used[period] + reward <= limit) continue;
    throw conflict(
      "SPENDING_CAP_EXCEEDED",
      `${period} ${item.code} spending cap is ${fromBaseUnits(limit, item.decimals)}; ` +
        `current usage is ${fromBaseUnits(used[period], item.decimals)} and this reward would bring it to ` +
        `${fromBaseUnits(used[period] + reward, item.decimals)}`,
      {
        asset: item.code,
        period,
        limit: fromBaseUnits(limit, item.decimals),
        usage: fromBaseUnits(used[period], item.decimals),
        projected: fromBaseUnits(used[period] + reward, item.decimals),
      },
    );
  }
}
