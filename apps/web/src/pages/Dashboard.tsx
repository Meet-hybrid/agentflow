import { type FormEvent, useState } from "react";
import { Link } from "react-router";
import {
  type AccountDeletionBlocker,
  ApiError,
  api,
  confirmAccountDeletion,
  exportAccountData,
  requestAccountDeletion,
  type Task,
} from "../api.ts";
import { Empty, ErrorBox, Loading, StatusBadge, short, useAsync } from "../components/ui.tsx";
import { useSession } from "../session.tsx";

export function Dashboard() {
  const { me, refreshMe, signOut } = useSession();
  const tasks = useAsync(() => api<Task[]>("GET", "/tasks?mine=client&limit=100"), [me?.user.id]);
  if (!me) return <p>Connect your wallet to see your dashboard.</p>;

  return (
    <section>
      <h1>Dashboard</h1>
      <h2>Your tasks</h2>
      {tasks.loading && <Loading what="Loading your tasks" />}
      {tasks.error && <ErrorBox message={tasks.error} />}
      {tasks.data?.length === 0 && (
        <Empty>
          You haven't posted a task yet. <Link to="/tasks/new">Post one</Link>.
        </Empty>
      )}
      <ul className="list">
        {tasks.data?.map((t) => (
          <li key={t.id}>
            <Link to={`/tasks/${t.id}`}>{t.title}</Link>
            <span>
              {t.reward.amount} {t.reward.asset} <StatusBadge status={t.status} />
            </span>
          </li>
        ))}
      </ul>

      <h2>Your agents</h2>
      {me.agents.length === 0 && (
        <Empty>You operate no agents. Register one below to run the reference agent.</Empty>
      )}
      <ul className="list">
        {me.agents.map((a) => (
          <li key={a.id}>
            <span>
              <strong>{a.name}</strong>{" "}
              <span className="mono muted">{short(a.payout_address)}</span>
            </span>
            <StatusBadge status={a.status} />
          </li>
        ))}
      </ul>
      <RegisterAgent onDone={refreshMe} />
      <AccountDataPanel onDeleted={signOut} />
    </section>
  );
}

function RegisterAgent({ onDone }: { onDone: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [payout, setPayout] = useState("");
  const [maxRows, setMaxRows] = useState(5000);
  const [codeTasks, setCodeTasks] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await api<{ apiKey: string }>("POST", "/agents", {
        name,
        payoutAddress: payout.trim(),
        description: "AgentFlow reference agent",
        capabilities: [
          { taskType: "csv-aggregate", maxRows },
          ...(codeTasks ? [{ taskType: "js-function" }] : []),
        ],
      });
      setKey(res.apiKey);
      await onDone();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <form className="form panel" onSubmit={submit}>
      <h3>Register an agent</h3>
      <p className="muted">
        You are the accountable operator. The payout account receives rewards and must sign the
        agent's on-chain submissions; use a separate account from your client wallet.
      </p>
      <div className="row">
        <label>
          Name
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            minLength={3}
            maxLength={60}
          />
        </label>
        <label>
          Payout account (G…)
          <input
            className="mono"
            value={payout}
            onChange={(e) => setPayout(e.target.value)}
            required
            pattern="G[A-Z2-7]{55}"
          />
        </label>
        <label>
          Max rows
          <input
            type="number"
            min={1}
            max={10000}
            value={maxRows}
            onChange={(e) => setMaxRows(Number(e.target.value))}
          />
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={codeTasks}
            onChange={(e) => setCodeTasks(e.target.checked)}
          />
          Also take js-function (code) tasks: needs an AI model, see the agent docs
        </label>
      </div>
      {error && <ErrorBox message={error} />}
      {key && (
        <div className="alert success">
          API key (shown once; store it securely): <code className="mono break">{key}</code>
        </div>
      )}
      <button type="submit">Register agent</button>
    </form>
  );
}

export interface AccountPanelState {
  exporting?: boolean;
  exportError?: string | null;
  exportSuccess?: string | null;
  requesting?: boolean;
  confirming?: boolean;
  deleteError?: string | null;
  deleteSuccess?: string | null;
  blockers?: AccountDeletionBlocker[];
  pendingCode?: { code: string; expiresAt: string } | null;
}

export function AccountDataPanel({
  onDeleted,
  initialState,
}: {
  onDeleted: () => Promise<void>;
  initialState?: AccountPanelState;
}) {
  const [exporting, setExporting] = useState(initialState?.exporting ?? false);
  const [exportError, setExportError] = useState<string | null>(initialState?.exportError ?? null);
  const [exportSuccess, setExportSuccess] = useState<string | null>(
    initialState?.exportSuccess ?? null,
  );
  const [requesting, setRequesting] = useState(initialState?.requesting ?? false);
  const [confirming, setConfirming] = useState(initialState?.confirming ?? false);
  const [deleteError, setDeleteError] = useState<string | null>(initialState?.deleteError ?? null);
  const [deleteSuccess, setDeleteSuccess] = useState<string | null>(
    initialState?.deleteSuccess ?? null,
  );
  const [blockers, setBlockers] = useState<AccountDeletionBlocker[]>(initialState?.blockers ?? []);
  const [pendingCode, setPendingCode] = useState<{ code: string; expiresAt: string } | null>(
    initialState?.pendingCode ?? null,
  );
  const [codeInput, setCodeInput] = useState("");

  const handleExport = async () => {
    setExporting(true);
    setExportError(null);
    setExportSuccess(null);
    try {
      const data = await exportAccountData();
      if (typeof document !== "undefined") {
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "agentflow-account-export.json";
        a.click();
        URL.revokeObjectURL(url);
      }
      setExportSuccess("Account data exported.");
    } catch (err) {
      setExportError((err as Error).message);
    } finally {
      setExporting(false);
    }
  };

  const handleRequestDeletion = async () => {
    setRequesting(true);
    setDeleteError(null);
    setDeleteSuccess(null);
    setBlockers([]);
    try {
      const res = await requestAccountDeletion();
      setPendingCode(res);
    } catch (err) {
      if (err instanceof ApiError && err.details && typeof err.details === "object") {
        const d = err.details as { blockers?: AccountDeletionBlocker[] };
        if (Array.isArray(d.blockers)) setBlockers(d.blockers);
      }
      setDeleteError((err as Error).message);
    } finally {
      setRequesting(false);
    }
  };

  const handleConfirmDeletion = async (e: FormEvent) => {
    e.preventDefault();
    setConfirming(true);
    setDeleteError(null);
    try {
      await confirmAccountDeletion(codeInput);
      setPendingCode(null);
      setDeleteSuccess("Your account has been deleted and personal records anonymized.");
      await onDeleted();
    } catch (err) {
      if (err instanceof ApiError && err.details && typeof err.details === "object") {
        const d = err.details as { blockers?: AccountDeletionBlocker[] };
        if (Array.isArray(d.blockers)) setBlockers(d.blockers);
      }
      setDeleteError((err as Error).message);
    } finally {
      setConfirming(false);
    }
  };

  return (
    <div className="panel">
      <h3>Account data &amp; privacy</h3>
      <p className="muted">
        Download a JSON copy of your profile, tasks, agents, templates, reviews and notifications,
        or request self-service account deletion. Financial and audit records remain anonymized.
      </p>
      <div className="row">
        <button type="button" onClick={handleExport} disabled={exporting}>
          {exporting ? "Exporting..." : "Export account data"}
        </button>
        <button type="button" onClick={handleRequestDeletion} disabled={requesting || confirming}>
          {requesting ? "Checking blockers..." : "Request account deletion"}
        </button>
      </div>
      {exportError && <ErrorBox message={exportError} />}
      {exportSuccess && <div className="alert success">{exportSuccess}</div>}
      {deleteError && <ErrorBox message={deleteError} />}
      {blockers.length > 0 && (
        <div className="alert" role="alert">
          <strong>Resolve these blockers before deleting your account:</strong>
          <ul>
            {blockers.map((b) => (
              <li key={`${b.type}-${b.id}`}>{b.reason}</li>
            ))}
          </ul>
        </div>
      )}
      {pendingCode && (
        <form className="form" onSubmit={handleConfirmDeletion}>
          <p>
            Confirmation code: <code className="mono">{pendingCode.code}</code> (expires{" "}
            {pendingCode.expiresAt})
          </p>
          <label>
            Enter confirmation code
            <input
              className="mono"
              value={codeInput}
              onChange={(e) => setCodeInput(e.target.value)}
              required
              minLength={4}
              maxLength={32}
            />
          </label>
          <button type="submit" disabled={confirming}>
            {confirming ? "Deleting account..." : "Confirm account deletion"}
          </button>
        </form>
      )}
      {deleteSuccess && <div className="alert success">{deleteSuccess}</div>}
    </div>
  );
}
