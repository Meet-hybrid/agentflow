import { forwardRef, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { Step } from "../useChainOp.ts";

export function useAsync<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Always call the latest loader; reload when the caller's deps change.
  const loadRef = useRef(load);
  loadRef.current = load;
  // Only the newest request may update the page; an older one can answer last.
  const latest = useRef(0);
  const key = JSON.stringify(deps);
  const keyRef = useRef(key);
  keyRef.current = key;
  const loadedKey = useRef<string | null>(null);
  const reload = useCallback(async () => {
    const request = ++latest.current;
    const requestKey = keyRef.current;
    setLoading(true);
    try {
      const next = await loadRef.current();
      if (request !== latest.current) return;
      loadedKey.current = requestKey;
      setData(next);
      setError(null);
    } catch (e) {
      if (request !== latest.current) return;
      setError((e as Error).message);
      // Keep data through a failed refresh, but never show it for other deps.
      if (loadedKey.current !== requestKey) setData(null);
    } finally {
      if (request === latest.current) setLoading(false);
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
export const ErrorBox = forwardRef<
  HTMLDivElement,
  { message: string; id?: string; autoFocus?: boolean }
>(function ErrorBox({ message, id, autoFocus = true }, ref) {
  const innerRef = useRef<HTMLDivElement>(null);
  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      innerRef.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );
  // Announce and focus every new error message.
  useEffect(() => {
    if (!autoFocus || !message) return;
    innerRef.current?.focus();
  }, [message, autoFocus]);
  return (
    <div
      id={id}
      ref={setRef}
      className="alert error"
      // assertive so the message interrupts the user immediately.
      role="alert"
      aria-live="assertive"
      tabIndex={-1}
    >
      {message}
    </div>
  );
});

/** Inline field error. Mounted next to the control and linked via aria-describedby. */
export function FieldError({ id, children }: { id: string; children?: ReactNode }) {
  if (!children) return null;
  return (
    <span id={id} className="error-text small" role="alert" aria-live="assertive">
      {children}
    </span>
  );
}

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
  const isError = step === "failed";
  const isSuccess = step === "confirmed";
  const message = isError ? (error ?? "Transaction failed.") : STEP_TEXT[step];
  const showTx = txHash && step !== "idle" && step !== "preparing" && step !== "signing";
  return (
    <>
      {/* Polite live region stays mounted so step updates are always announced. */}
      <div
        className={`alert ${isSuccess ? "success" : "info"}${isError || !message ? " sr-only" : ""}`}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {!isError && message}
        {!isError && showTx && (
          <>
            {" "}
            Transaction <ExplorerLink kind="tx" id={txHash} network={network} />
          </>
        )}
      </div>
      {/* Assertive live region stays mounted so failures interrupt the user. */}
      <div
        className={`alert error${isError ? "" : " sr-only"}`}
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
      >
        {isError && message}
        {isError && showTx && (
          <>
            {" "}
            Transaction <ExplorerLink kind="tx" id={txHash} network={network} />
          </>
        )}
      </div>
    </>
  );
}

export const fmtDate = (iso: string) => new Date(iso).toLocaleString();
