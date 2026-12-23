import { randomUUID } from "node:crypto";
import { buildFeeBumpXdr } from "@agentflow/stellar";
import { z } from "zod";
import type { Principal } from "../auth.ts";
import type { Config } from "../config.ts";
import { type Db, withTx } from "../db/pool.ts";
import { badRequest, conflict, forbidden, notFound } from "../errors.ts";

export const createFeeSponsorRequest = z.object({
  sponsorAddress: z.string().regex(/^G[A-Z2-7]{55}$/, "must be a Stellar account (G...)"),
  label: z.string().trim().max(120).default(""),
  budgetStroops: z.string().regex(/^\d+$/, "budgetStroops must be a non-negative integer"),
  maxFeePerTxStroops: z
    .string()
    .regex(/^[1-9]\d*$/, "maxFeePerTxStroops must be a positive integer")
    .default("1000000"),
});
export type CreateFeeSponsorRequest = z.infer<typeof createFeeSponsorRequest>;

export const sponsorFeeBumpRequest = z.object({
  innerSignedXdr: z.string().min(1).max(65_536),
  beneficiaryAddress: z.string().regex(/^G[A-Z2-7]{55}$/, "must be a Stellar account (G...)"),
  feeStroops: z.string().regex(/^[1-9]\d*$/, "feeStroops must be a positive integer"),
  taskId: z.uuid().optional(),
  chainOpId: z.uuid().optional(),
});
export type SponsorFeeBumpRequest = z.infer<typeof sponsorFeeBumpRequest>;

export interface FeeSponsorRow {
  id: string;
  owner_id: string;
  sponsor_address: string;
  label: string;
  budget_stroops: string;
  spent_stroops: string;
  max_fee_per_tx_stroops: string;
  active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface FeeLedgerRow {
  id: string;
  sponsor_id: string;
  task_id: string | null;
  chain_op_id: string | null;
  beneficiary_address: string;
  tx_hash: string;
  fee_stroops: string;
  created_at: Date;
}

export function sponsorView(row: FeeSponsorRow) {
  const budget = BigInt(row.budget_stroops);
  const spent = BigInt(row.spent_stroops);
  return {
    id: row.id,
    sponsorAddress: row.sponsor_address,
    label: row.label,
    budgetStroops: row.budget_stroops,
    spentStroops: row.spent_stroops,
    remainingStroops: (budget - spent).toString(),
    maxFeePerTxStroops: row.max_fee_per_tx_stroops,
    active: row.active,
    createdAt: row.created_at.toISOString(),
  };
}

export async function createFeeSponsor(db: Db, owner: Principal, input: CreateFeeSponsorRequest) {
  if (owner.kind !== "user") {
    throw forbidden("only authenticated users may register fee sponsors");
  }
  const { rows } = await db.query<FeeSponsorRow>(
    `insert into fee_sponsors (id, owner_id, sponsor_address, label, budget_stroops, max_fee_per_tx_stroops)
     values ($1, $2, $3, $4, $5::bigint, $6::bigint)
     returning *`,
    [
      randomUUID(),
      owner.id,
      input.sponsorAddress,
      input.label,
      input.budgetStroops,
      input.maxFeePerTxStroops,
    ],
  );
  const created = rows[0];
  if (!created) throw badRequest("failed to register fee sponsor");
  return sponsorView(created);
}

export async function listFeeSponsors(db: Db, owner: Principal) {
  if (owner.kind !== "user") {
    throw forbidden("only authenticated users may list fee sponsors");
  }
  const { rows } = await db.query<FeeSponsorRow>(
    "select * from fee_sponsors where owner_id = $1 order by created_at desc",
    [owner.id],
  );
  return rows.map(sponsorView);
}

export async function listSponsorLedger(db: Db, owner: Principal, sponsorId: string) {
  if (owner.kind !== "user") {
    throw forbidden("only authenticated users may view sponsor ledger");
  }
  const { rows: sponsors } = await db.query<FeeSponsorRow>(
    "select * from fee_sponsors where id = $1",
    [sponsorId],
  );
  const sponsor = sponsors[0];
  if (!sponsor) throw notFound("fee sponsor");
  if (sponsor.owner_id !== owner.id) throw forbidden("you do not own this fee sponsor");

  const { rows } = await db.query<FeeLedgerRow>(
    "select * from fee_sponsorship_ledger where sponsor_id = $1 order by created_at desc limit 100",
    [sponsorId],
  );
  return rows.map((r) => ({
    id: r.id,
    sponsorId: r.sponsor_id,
    taskId: r.task_id,
    chainOpId: r.chain_op_id,
    beneficiaryAddress: r.beneficiary_address,
    txHash: r.tx_hash,
    feeStroops: r.fee_stroops,
    createdAt: r.created_at.toISOString(),
  }));
}

export async function sponsorTransaction(
  db: Db,
  config: Config,
  sponsorId: string,
  input: SponsorFeeBumpRequest,
) {
  const fee = BigInt(input.feeStroops);

  return withTx(db, async (tx) => {
    const { rows } = await tx.query<FeeSponsorRow>(
      "select * from fee_sponsors where id = $1 for update",
      [sponsorId],
    );
    const sponsor = rows[0];
    if (!sponsor) throw notFound("fee sponsor");
    if (!sponsor.active) {
      throw conflict("SPONSOR_INACTIVE", "fee sponsor is inactive");
    }

    const maxPerTx = BigInt(sponsor.max_fee_per_tx_stroops);
    if (fee > maxPerTx) {
      throw badRequest(`feeStroops ${fee} exceeds sponsor maxFeePerTxStroops ${maxPerTx}`);
    }

    const budget = BigInt(sponsor.budget_stroops);
    const spent = BigInt(sponsor.spent_stroops);
    if (spent + fee > budget) {
      throw conflict(
        "BUDGET_EXHAUSTED",
        `fee sponsorship budget exhausted (${budget - spent} stroops remaining, need ${fee})`,
      );
    }

    let bumped: ReturnType<typeof buildFeeBumpXdr>;
    try {
      bumped = buildFeeBumpXdr({
        innerSignedXdr: input.innerSignedXdr,
        sponsorAddress: sponsor.sponsor_address,
        maxFeeStroops: input.feeStroops,
        networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
      });
    } catch (e) {
      throw badRequest(e instanceof Error ? e.message : "invalid inner transaction XDR");
    }

    const { rows: updated } = await tx.query<FeeSponsorRow>(
      `update fee_sponsors
       set spent_stroops = spent_stroops + $2::bigint, updated_at = now()
       where id = $1 and spent_stroops + $2::bigint <= budget_stroops
       returning *`,
      [sponsorId, input.feeStroops],
    );
    if (!updated[0]) {
      throw conflict("BUDGET_EXHAUSTED", "fee sponsorship budget exhausted");
    }

    const ledgerId = randomUUID();
    await tx.query(
      `insert into fee_sponsorship_ledger
       (id, sponsor_id, task_id, chain_op_id, beneficiary_address, tx_hash, fee_stroops)
       values ($1, $2, $3, $4, $5, $6, $7::bigint)`,
      [
        ledgerId,
        sponsorId,
        input.taskId ?? null,
        input.chainOpId ?? null,
        input.beneficiaryAddress,
        bumped.hash,
        input.feeStroops,
      ],
    );

    return {
      ledgerId,
      sponsor: sponsorView(updated[0]),
      feeBumpXdr: bumped.feeBumpXdr,
      txHash: bumped.hash,
      innerHash: bumped.innerHash,
      feeStroops: bumped.feeStroops,
    };
  });
}
