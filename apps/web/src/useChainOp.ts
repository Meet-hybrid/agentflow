/**
 * Drives an escrow transaction: prepare (API) → sign (wallet) → submit (API)
 * → wait for network confirmation. The UI shows each step; nothing is shown
 * as done until the chain confirms it.
 */
import { useCallback, useEffect, useState } from "react";
import { api, type ChainOp, listChainOps } from "./api.ts";
import { useSession } from "./session.tsx";
import { signXdr } from "./wallet.ts";

export type Step =
  | "idle"
  | "preparing"
  | "signing"
  | "submitting"
  | "confirming"
  | "confirmed"
  | "failed";

export interface PendingChainOpRecord {
  id: string;
  taskId: string;
  expiresAt: string;
}

const PENDING_KEY = "agentflow.pending-chain-ops";

export function readPendingChainOps(storage: Storage = localStorage): PendingChainOpRecord[] {
  try {
    const value = JSON.parse(storage.getItem(PENDING_KEY) ?? "[]") as unknown;
    return Array.isArray(value)
      ? value.filter(
          (r): r is PendingChainOpRecord =>
            !!r &&
            typeof r === "object" &&
            typeof (r as PendingChainOpRecord).id === "string" &&
            typeof (r as PendingChainOpRecord).taskId === "string" &&
            typeof (r as PendingChainOpRecord).expiresAt === "string",
        )
      : [];
  } catch {
    return [];
  }
}

export function storePendingChainOp(record: PendingChainOpRecord, storage: Storage = localStorage) {
  const records = readPendingChainOps(storage).filter((r) => r.id !== record.id);
  storage.setItem(PENDING_KEY, JSON.stringify([...records, record]));
}

export function removePendingChainOp(id: string, storage: Storage = localStorage) {
  storage.setItem(
    PENDING_KEY,
    JSON.stringify(readPendingChainOps(storage).filter((r) => r.id !== id)),
  );
}

export function useChainOp(taskId: string, onDone: () => void, feeSponsor?: string) {
  const { config, me } = useSession();
  const [step, setStep] = useState<Step>("idle");
  const [error, setError] = useState<string | null>(null);
  const [op, setOp] = useState<ChainOp | null>(null);

  const refreshPending = useCallback(async () => {
    try {
      const page = await listChainOps(taskId, ["prepared", "submitted"]);
      const local = readPendingChainOps().find((r) => r.taskId === taskId);
      const server = page.items.find((item) => item.id === (local?.id ?? ""));
      if (server) {
        setOp(server);
        setStep(server.status === "submitted" ? "confirming" : "signing");
      } else if (local) {
        const finalPage = await listChainOps(taskId);
        const final = finalPage.items.find((item) => item.id === local.id);
        if (final && ["confirmed", "failed", "expired", "superseded"].includes(final.status)) {
          removePendingChainOp(local.id);
          setOp(final);
          setStep(final.status === "confirmed" ? "confirmed" : "failed");
          if (final.status === "confirmed") onDone();
        }
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }, [taskId, onDone]);

  useEffect(() => {
    void refreshPending();
    const onStorage = (event: StorageEvent) => {
      if (event.key === PENDING_KEY) void refreshPending();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [refreshPending]);

  const resume = useCallback(async () => {
    if (!config || !me || !op?.xdr) return;
    setError(null);
    try {
      setStep("signing");
      const signed = await signXdr(op.xdr, config.network, me.user.address);
      setStep("submitting");
      let current = await api<ChainOp>("POST", `/chain-ops/${op.id}/signed`, {
        signedXdr: signed,
        feeSponsor,
      });
      setOp(current);
      setStep("confirming");
      const until = Date.now() + 180_000;
      while (current.status === "submitted" && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 2500));
        current = await api<ChainOp>("GET", `/chain-ops/${op.id}`);
        setOp(current);
      }
      if (current.status === "confirmed") {
        removePendingChainOp(op.id);
        setStep("confirmed");
      } else {
        if (["failed", "expired", "superseded"].includes(current.status))
          removePendingChainOp(op.id);
        setStep("failed");
        setError(
          current.status === "submitted"
            ? "Still waiting for the network. The task will update when it confirms."
            : `Transaction ${current.status}${current.error ? `: ${current.error}` : ""}.${current.status === "failed" ? " An included transaction may still charge a network fee." : ""}`,
        );
      }
    } catch (e) {
      setStep("failed");
      setError((e as Error).message);
    } finally {
      onDone();
    }
  }, [config, me, op, onDone, feeSponsor]);

  const discard = useCallback(() => {
    if (op) removePendingChainOp(op.id);
    setOp(null);
    setStep("idle");
  }, [op]);

  const run = useCallback(
    async (request: Record<string, unknown>) => {
      if (!config || !me) return;
      setError(null);
      try {
        setStep("preparing");
        const prepared = await api<ChainOp>("POST", `/tasks/${taskId}/chain-ops`, request);
        storePendingChainOp({ id: prepared.id, taskId, expiresAt: prepared.expiresAt });
        setOp(prepared);
        setStep("signing");
        const signed = await signXdr(prepared.xdr as string, config.network, me.user.address);
        setStep("submitting");
        let current = await api<ChainOp>("POST", `/chain-ops/${prepared.id}/signed`, {
          signedXdr: signed,
          feeSponsor,
        });
        setOp(current);
        setStep("confirming");
        const until = Date.now() + 180_000;
        while (current.status === "submitted" && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 2500));
          current = await api<ChainOp>("GET", `/chain-ops/${prepared.id}`);
          setOp(current);
        }
        if (current.status === "confirmed") {
          removePendingChainOp(prepared.id);
          setStep("confirmed");
        } else {
          if (["failed", "expired", "superseded"].includes(current.status))
            removePendingChainOp(prepared.id);
          setStep("failed");
          setError(
            current.status === "submitted"
              ? "Still waiting for the network. The task will update when it confirms."
              : `Transaction ${current.status}${current.error ? `: ${current.error}` : ""}.${current.status === "failed" ? " An included transaction may still charge a network fee." : ""}`,
          );
        }
      } catch (e) {
        setStep("failed");
        setError((e as Error).message);
      } finally {
        onDone();
      }
    },
    [config, me, taskId, onDone, feeSponsor],
  );

  return {
    run,
    resume,
    discard,
    step,
    error,
    op,
    busy: !["idle", "confirmed", "failed"].includes(step),
  };
}
