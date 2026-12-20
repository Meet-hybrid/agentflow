import { type FormEvent, useState } from "react";
import { Link } from "react-router";
import { api, type SpendingCapEntry, type Task } from "../api.ts";
import { Empty, ErrorBox, Loading, StatusBadge, short, useAsync } from "../components/ui.tsx";
import { useSession } from "../session.tsx";

export function validSpendingCapInput(value: string) {
  return /^(?:0|[1-9]\d*)(?:\.\d{1,7})?$/.test(value);
}

export function spendingCapUsageLabel(entry: SpendingCapEntry) {
  return `Used: ${entry.usage} · Remaining: ${entry.remaining ?? "uncapped"}`;
}

export function Dashboard() {
  const { me, refreshMe } = useSession();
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
            {t.status === "draft" && <Link to={`/tasks/new?draft=${encodeURIComponent(t.id)}`}>Edit draft</Link>}
            <span>
              {t.reward.amount} {t.reward.asset} <StatusBadge status={t.status} />
            </span>
          </li>
        ))}
      </ul>

      <SpendingCaps />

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
    </section>
  );
}

function SpendingCaps() {
  const caps = useAsync(() => api<SpendingCapEntry[]>("GET", "/spending-caps"), []);
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const save = async (entry: SpendingCapEntry) => {
    const key = `${entry.asset}:${entry.period}`;
    const amount = values[key] ?? entry.cap ?? "";
    if (!amount) {
      if (entry.cap !== null) await remove(entry);
      return;
    }
    if (!validSpendingCapInput(amount)) {
      setError("Enter a non-negative decimal amount with at most seven decimal places.");
      return;
    }
    setError(null);
    try {
      await api("PUT", "/spending-caps", { asset: entry.asset, period: entry.period, amount });
      await caps.reload();
      setValues((current) => ({ ...current, [key]: amount }));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const remove = async (entry: SpendingCapEntry) => {
    setError(null);
    try {
      await api(
        "DELETE",
        `/spending-caps/${encodeURIComponent(entry.asset)}/${entry.period}`,
      );
      await caps.reload();
      setValues((current) => ({ ...current, [`${entry.asset}:${entry.period}`]: "" }));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <section>
      <h2>Reward spending caps</h2>
      <p className="muted">
        Caps cover task rewards, not network fees. The AgentFlow API enforces them before preparing
        a funding transaction; the escrow contract does not enforce client spending caps.
      </p>
      {caps.loading && <Loading what="Loading spending caps" />}
      {caps.error && <ErrorBox message={caps.error} />}
      {error && <ErrorBox message={error} />}
      {caps.data?.map((entry) => {
        const key = `${entry.asset}:${entry.period}`;
        const value = values[key] ?? entry.cap ?? "";
        return (
          <form
            className="row panel"
            key={key}
            onSubmit={(event) => {
              event.preventDefault();
              void save(entry);
            }}
          >
            <strong>{entry.asset} · {entry.period}</strong>
            <span>{spendingCapUsageLabel(entry)}</span>
            <label>
              Cap amount
              <input
                inputMode="decimal"
                aria-label={`${entry.asset} ${entry.period} cap`}
                value={value}
                onChange={(event) =>
                  setValues((current) => ({ ...current, [key]: event.target.value }))
                }
                pattern="(?:0|[1-9]\d*)(?:\.\d{1,7})?"
                placeholder="No cap"
              />
            </label>
            <button type="submit">Save cap</button>
            {entry.cap !== null && (
              <button type="button" className="ghost" onClick={() => void remove(entry)}>
                Remove
              </button>
            )}
          </form>
        );
      })}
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
