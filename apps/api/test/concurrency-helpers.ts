/**
 * Concurrency & barrier test helpers for API race condition tests.
 *
 * Uses a Promise barrier (no fixed sleeps) so N competing requests start at
 * the same tick and all outcomes are collected and verified.
 */
import type { Db } from "../src/db/pool.ts";

export interface Barrier {
  /** Resolves once all `count` participants have arrived at the barrier. */
  wait(): Promise<void>;
}

/** Creates an N-party synchronous barrier without timers or sleeps. */
export function createBarrier(count: number): Barrier {
  if (count < 1) throw new Error("barrier count must be >= 1");
  let waiting = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    async wait() {
      waiting++;
      if (waiting >= count) {
        release();
      }
      await gate;
    },
  };
}

/**
 * Starts all `tasks` at the same moment behind a barrier and returns every
 * settled result in input order with preserved tuple types.
 */
export async function raceBarrier<const T extends readonly (() => Promise<unknown>)[]>(
  tasks: T,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const barrier = createBarrier(tasks.length);
  const results = await Promise.all(
    tasks.map(async (fn) => {
      await barrier.wait();
      return fn();
    }),
  );
  return results as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
}

/**
 * Repeats a race test `rounds` times sequentially to widen coverage of
 * interleavings without relying on fixed sleeps.
 */
export async function repeatRace(
  rounds: number,
  fn: (round: number) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await fn(i);
  }
}

/**
 * Verifies the test database has no idle-in-transaction sessions or ungranted
 * row/table locks left behind by a concurrency test.
 */
export async function assertNoStuckTransactionsOrLocks(db: Db): Promise<void> {
  const { rows: openTx } = await db.query<{ pid: number; state: string }>(
    `select pid, state from pg_stat_activity
     where datname = current_database()
       and pid <> pg_backend_pid()
       and state in ('idle in transaction', 'idle in transaction (aborted)')`,
  );
  if (openTx.length > 0) {
    throw new Error(`left open transactions: ${JSON.stringify(openTx)}`);
  }

  const { rows: blockedLocks } = await db.query<{ pid: number; locktype: string; mode: string }>(
    `select l.pid, l.locktype, l.mode
     from pg_locks l
     join pg_stat_activity a on a.pid = l.pid
     where a.datname = current_database()
       and not l.granted`,
  );
  if (blockedLocks.length > 0) {
    throw new Error(`left blocked locks: ${JSON.stringify(blockedLocks)}`);
  }
}
