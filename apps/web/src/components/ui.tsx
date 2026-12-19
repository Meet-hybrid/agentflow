import { forwardRef, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { Step } from "../useChainOp.ts";

export function useAsync<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Always call the latest loader; reload when the caller's deps change.
  const loadRef = useRef(load);
  loadRef.current = load;
  const key = JSON.stringify(deps);
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setData(await loadRef.current());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void key;
    void reload();
  }, [reload, key]);
  return { data, error, loading, reload };
}

export function Loading({ what = "Loading" }: { what?: string }) {
  return (
    // role="status" with aria-live="polite" so screen readers announce the message.
    <p className="muted" role="status" aria-live="polite" aria-label={`${what}…`}>
      {what}…
    </p>
  );
}

/**
 * Displays an error message and moves focus to it so keyboard/screen-reader
 * users are immediately aware of the problem.
 *
 * Accepts an optional forwarded ref so callers can hold a reference.
 */
export const ErrorBox = forwardRef<HTMLDivElement, { message: string; id?: string }>(
  function ErrorBox({ message, id }, ref) {
    const innerRef = useRef<HTMLDivElement>(null);
    // Resolve the actual DOM node from either the forwarded ref or our own.
    useEffect(() => {
      const node = ref !== null && typeof ref === "object" ? ref.current : innerRef.current;
      node?.focus();
      // Re-run when the error box mounts or the forwarded ref target changes.
      // message is intentionally omitted: a new ErrorBox is mounted for each
      // new error, so this effect fires naturally on every new message.
    }, [ref]);
    return (
      <div
        id={id}
        ref={ref ?? innerRef}
        className="alert error"
        // assertive so the message interrupts the user immediately.
        role="alert"
        aria-live="assertive"
        tabIndex={-1}
      >
        {message}
      </div>
    );
  },
);

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function StatusBadge({ status }: { status: string }) {
  return (
    <span
      role="img"
      className={`badge s-${status}`}
      aria-label={`Status: ${status.replace(/_/g, " ")}`}
    >
      {status.replace("_", " ")}
    </span>
  );
}

export const short = (s: string, n = 6) =>
  s.length > 2 * n ? `${s.slice(0, n)}…${s.slice(-n)}` : s;

export function explorer(kind: "tx" | "contract" | "account", id: string, network: string) {
  const net = network.includes("Test SDF")
    ? "testnet"
    : network.includes("Public")
      ? "public"
      : null;
  return net ? `https://stellar.expert/explorer/${net}/${kind}/${id}` : null;
}

export function ExplorerLink({
  kind,
  id,
  network,
}: {
  kind: "tx" | "contract" | "account";
  id: string;
  network: string;
}) {
  const href = explorer(kind, id, network);
  const label = `View ${kind} ${short(id, 8)} on Stellar Expert (opens in new tab)`;
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="mono" aria-label={label}>
      {short(id, 8)}
    </a>
  ) : (
    <span className="mono">{short(id, 8)}</span>
  );
}

const STEP_TEXT: Record<Step, string> = {
  idle: "",
  preparing: "Preparing the transaction…",
  signing: "Approve the transaction in your wallet…",
  submitting: "Submitting to Stellar…",
  confirming: "Waiting for network confirmation…",
  confirmed: "Confirmed on Stellar.",
  failed: "",
};

export function TxProgress({
  step,
  error,
  txHash,
  network,
}: {
  step: Step;
  error: string | null;
  txHash?: string;
  network: string;
}) {
  if (step === "idle") return null;
  const isError = step === "failed";
  const isSuccess = step === "confirmed";
  return (
    <div
      className={`alert ${isError ? "error" : isSuccess ? "success" : "info"}`}
      // assertive for errors (user must know immediately); polite for in-progress updates.
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
      aria-atomic="true"
    >
      {isError ? error : STEP_TEXT[step]}
      {txHash && step !== "preparing" && step !== "signing" && (
        <>
          {" "}
          Transaction <ExplorerLink kind="tx" id={txHash} network={network} />
        </>
      )}
    </div>
  );
}

export const fmtDate = (iso: string) => new Date(iso).toLocaleString();
