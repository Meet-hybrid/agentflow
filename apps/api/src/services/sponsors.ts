import { Keypair, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import type { Config } from "../config.ts";
import type { Db, Tx } from "../db/pool.ts";
import { badRequest, conflict, forbidden, unavailable } from "../errors.ts";
import type { ChainOpRow } from "./chain.ts";

export const MAX_SPONSOR_BUDGET = 1_000_000_000_000;
const MAX_ENVELOPE_FEE = 10_000_000n;

function signer(config: Config): Keypair {
  if (!config.FEE_SPONSOR_SECRET) throw unavailable("fee sponsorship is disabled");
  return Keypair.fromSecret(config.FEE_SPONSOR_SECRET);
}

export async function setFeeBudget(
  db: Db,
  config: Config,
  address: string,
  beneficiary: string,
  budget: number,
) {
  if (signer(config).publicKey() !== address)
    throw forbidden("only the configured sponsor can set budgets");
  const result = await db.query(
    "insert into fee_sponsors (sponsor, beneficiary, budget) values ($1, $2, $3) " +
      "on conflict (sponsor, beneficiary) do update set budget = excluded.budget " +
      "where fee_sponsors.spent + fee_sponsors.reserved <= excluded.budget " +
      "returning sponsor, beneficiary, budget, spent, reserved",
    [address, beneficiary, budget],
  );
  if (!result.rows[0])
    throw conflict("SPONSOR_BUDGET", "budget is below fees already spent or reserved");
  return result.rows[0];
}

export async function listFeeBudgets(db: Db, address: string) {
  const { rows } = await db.query(
    "select sponsor, beneficiary, budget, spent, reserved from fee_sponsors where sponsor = $1 or beneficiary = $1 order by sponsor, beneficiary",
    [address],
  );
  return rows;
}

export function buildSponsoredEnvelope(inner: Transaction, key: Keypair, network: string) {
  // Using the signed inner fee as the outer per-operation bid safely covers
  // the original bid and Soroban resource fee, including the extra outer op.
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(key, inner.fee, inner, network);
  const fee = BigInt(feeBump.fee);
  if (fee > MAX_ENVELOPE_FEE) throw badRequest("transaction exceeds the maximum sponsored fee");
  feeBump.sign(key);
  return {
    xdr: feeBump.toXDR(),
    hash: Buffer.from(feeBump.hash()).toString("hex"),
    fee: fee.toString(),
  };
}

export async function reserveFee(
  tx: Tx,
  config: Config,
  requestedSponsor: string,
  beneficiary: string,
  inner: Transaction,
) {
  const key = signer(config);
  if (key.publicKey() !== requestedSponsor) throw forbidden("requested sponsor is unavailable");
  const envelope = buildSponsoredEnvelope(inner, key, config.STELLAR_NETWORK_PASSPHRASE);
  const result = await tx.query(
    "update fee_sponsors set reserved = reserved + $3 where sponsor = $1 and beneficiary = $2 " +
      "and budget - spent - reserved >= $3 returning sponsor",
    [requestedSponsor, beneficiary, envelope.fee],
  );
  if (!result.rowCount)
    throw conflict("SPONSOR_BUDGET", "fee sponsorship budget unavailable or exhausted");
  return envelope;
}

export async function settleFee(tx: Tx, op: ChainOpRow, included: boolean, charged?: string) {
  if (!op.fee_sponsor || !op.fee_beneficiary || !op.fee_reserved) return;
  const chargedFee = included ? BigInt(charged ?? op.fee_reserved) : 0n;
  // A ledger cannot charge more than the signed fee cap. Refuse an invalid
  // observation so the existing worker can retry confirmation safely.
  if (chargedFee < 0n || chargedFee > BigInt(op.fee_reserved)) {
    throw new Error("reported charged fee is outside the signed fee cap");
  }
  await tx.query(
    "update fee_sponsors set reserved = reserved - $3, spent = spent + $4 where sponsor = $1 and beneficiary = $2",
    [op.fee_sponsor, op.fee_beneficiary, op.fee_reserved, chargedFee.toString()],
  );
}
