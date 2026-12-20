import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";

// numeric(39,0) amounts are returned as strings; convert explicitly where used.
export type Db = pg.Pool;
export type Tx = pg.PoolClient;

type TxBeforeCommitHook = (tx: Tx, result: unknown) => Promise<void>;
const txHookStorage = new AsyncLocalStorage<TxBeforeCommitHook>();

export function runWithTxBeforeCommitHook<T>(hook: TxBeforeCommitHook, fn: () => T): T {
  return txHookStorage.run(hook, fn);
}

export function createPool(connectionString: string): Db {
  return new pg.Pool({ connectionString, max: 10, statement_timeout: 15_000 });
}

/** Runs `fn` in a transaction, rolling back on any error. */
export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("begin");
    const result = await fn(client);
    const hook = txHookStorage.getStore();
    if (hook) {
      await hook(client, result);
    }
    await client.query("commit");
    return result;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Postgres unique-violation on a named constraint or index. */
export function isUniqueViolation(e: unknown, constraint?: string): boolean {
  const err = e as { code?: string; constraint?: string };
  return err?.code === "23505" && (constraint === undefined || err.constraint === constraint);
}
