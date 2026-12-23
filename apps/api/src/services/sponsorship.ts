import { randomUUID } from "node:crypto";
import {
  assertSponsorBudgetAvailable,
  buildFeeBumpXdr,
  SponsorBudgetError,
} from "@agentflow/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { z } from "zod";
import { type Db, withTx } from "../db/pool.ts";
import { badRequest, conflict, notFound } from "../errors.ts";

export const createSponsorSchema = z.object({
  name: z.string().trim().min(2).max(100),
  sponsorAddress: z.string().regex(/^G[A-Z2-7]{55}$/, "must be a Stellar G-address"),
  budgetStroops: z.coerce.bigint().positive(),
});

export const sponsorTransactionSchema = z.object({
  feeStroops: z.coerce.bigint().positive(),
  taskId: z.uuid().optional(),
  txHash: z.string().trim().min(1).max(128).optional(),
  innerTxXdr: z.string().min(1).optional(),
  sponsorSecret: z.string().startsWith("S").optional(),
  networkPassphrase: z.string().min(1).optional(),
});

export interface SponsorRow {
  id: string;
  name: string;
  sponsor_address: string;
  owner_address: string;
  budget_stroops: string;
  spent_stroops: string;
  active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface SponsorLedgerRow {
  id: string;
  sponsor_id: string;
  agent_address: string;
  task_id: string | null;
  tx_hash: string;
  fee_stroops: string;
  created_at: Date;
}

function serializeSponsor(row: SponsorRow) {
  const budget = BigInt(row.budget_stroops);
  const spent = BigInt(row.spent_stroops);
  return {
    id: row.id,
    name: row.name,
    sponsorAddress: row.sponsor_address,
    ownerAddress: row.owner_address,
    budgetStroops: budget.toString(),
    spentStroops: spent.toString(),
    remainingStroops: (budget - spent).toString(),
    active: row.active,
    createdAt: row.created_at.toISOString(),
  };
}

export async function registerSponsor(
  db: Db,
  ownerAddress: string,
  input: z.infer<typeof createSponsorSchema>,
) {
  const id = randomUUID();
  const res = await db.query<SponsorRow>(
    `INSERT INTO fee_sponsors (id, name, sponsor_address, owner_address, budget_stroops)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [id, input.name, input.sponsorAddress, ownerAddress, input.budgetStroops.toString()],
  );
  return serializeSponsor(res.rows[0]!);
}

export async function listSponsors(db: Db) {
  const res = await db.query<SponsorRow>(
    `SELECT * FROM fee_sponsors ORDER BY created_at DESC`,
  );
  return res.rows.map(serializeSponsor);
}

export async function getSponsorAccounting(db: Db, sponsorId: string) {
  const sponsorRes = await db.query<SponsorRow>(
    `SELECT * FROM fee_sponsors WHERE id = $1`,
    [sponsorId],
  );
  const sponsor = sponsorRes.rows[0];
  if (!sponsor) throw notFound("fee sponsor not found");

  const ledgerRes = await db.query<SponsorLedgerRow>(
    `SELECT * FROM fee_sponsorship_ledger
     WHERE sponsor_id = $1
     ORDER BY created_at DESC
     LIMIT 100`,
    [sponsorId],
  );

  return {
    sponsor: serializeSponsor(sponsor),
    ledger: ledgerRes.rows.map((entry) => ({
      id: entry.id,
      sponsorId: entry.sponsor_id,
      agentAddress: entry.agent_address,
      taskId: entry.task_id,
      txHash: entry.tx_hash,
      feeStroops: entry.fee_stroops,
      createdAt: entry.created_at.toISOString(),
    })),
  };
}

/**
 * Atomically checks sponsor budget, optionally builds a fee-bump XDR,
 * records the accounting entry, and deducts `feeStroops` from remaining budget.
 */
export async function sponsorTransaction(
  db: Db,
  sponsorId: string,
  agentAddress: string,
  input: z.infer<typeof sponsorTransactionSchema>,
) {
  return withTx(db, async (tx) => {
    const sponsorRes = await tx.query<SponsorRow>(
      `SELECT * FROM fee_sponsors WHERE id = $1 FOR UPDATE`,
      [sponsorId],
    );
    const sponsor = sponsorRes.rows[0];
    if (!sponsor) throw notFound("fee sponsor not found");

    const budgetStroops = BigInt(sponsor.budget_stroops);
    const spentStroops = BigInt(sponsor.spent_stroops);

    try {
      assertSponsorBudgetAvailable(
        {
          budgetStroops,
          spentStroops,
          active: sponsor.active,
        },
        input.feeStroops,
      );
    } catch (err) {
      if (err instanceof SponsorBudgetError) {
        if (err.code === "INVALID_FEE") throw badRequest(err.message);
        throw conflict(err.code, err.message);
      }
      throw err;
    }

    let feeBumpXdr: string | null = null;
    let recordedHash = input.txHash ?? `sponsored-${randomUUID()}`;

    if (input.innerTxXdr && input.sponsorSecret) {
      const kp = Keypair.fromSecret(input.sponsorSecret);
      if (kp.publicKey() !== sponsor.sponsor_address) {
        throw badRequest("sponsorSecret does not match registered sponsorAddress");
      }
      const built = buildFeeBumpXdr(
        input.innerTxXdr,
        kp,
        input.feeStroops.toString(),
        input.networkPassphrase ?? "Test SDF Network ; September 2015",
      );
      feeBumpXdr = built.feeBumpXdr;
      recordedHash = built.hash;
    }

    const updatedRes = await tx.query<SponsorRow>(
      `UPDATE fee_sponsors
       SET spent_stroops = spent_stroops + $2, updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [sponsorId, input.feeStroops.toString()],
    );

    const ledgerId = randomUUID();
    await tx.query(
      `INSERT INTO fee_sponsorship_ledger (id, sponsor_id, agent_address, task_id, tx_hash, fee_stroops)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        ledgerId,
        sponsorId,
        agentAddress,
        input.taskId ?? null,
        recordedHash,
        input.feeStroops.toString(),
      ],
    );

    return {
      ledgerId,
      txHash: recordedHash,
      feeBumpXdr,
      sponsor: serializeSponsor(updatedRes.rows[0]!),
    };
  });
}
