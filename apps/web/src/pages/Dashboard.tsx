import { type FormEvent, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { api, type Task } from "../api.ts";
import {
  Empty,
  ErrorBox,
  FieldError,
  Loading,
  StatusBadge,
  short,
  useAsync,
} from "../components/ui.tsx";
import { useSession } from "../session.tsx";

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
      <ul className="list" aria-label="Your tasks">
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
      <ul className="list" aria-label="Your agents">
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

function RegisterAgent({ onDone }: { onDone: () => Promise<void> }) {
  const uid = useId();
  const errorId = `${uid}-error`;
  const [name, setName] = useState("");
  const [payout, setPayout] = useState("");
  const [maxRows, setMaxRows] = useState(5000);
  const [codeTasks, setCodeTasks] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    payout?: string;
    maxRows?: string;
  }>({});
  const nameRef = useRef<HTMLInputElement>(null);
  const payoutRef = useRef<HTMLInputElement>(null);
  const maxRowsRef = useRef<HTMLInputElement>(null);

  const nameId = `${uid}-name`;
  const payoutId = `${uid}-payout`;
  const maxRowsId = `${uid}-max-rows`;
  const codeTasksId = `${uid}-code-tasks`;
  const nameErrorId = `${uid}-name-error`;
  const payoutErrorId = `${uid}-payout-error`;
  const maxRowsErrorId = `${uid}-max-rows-error`;

  const clearFieldError = (field: keyof typeof fieldErrors) =>
    setFieldErrors((prev) => ({ ...prev, [field]: undefined }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const errs: typeof fieldErrors = {};
    const trimmedName = name.trim();
    if (trimmedName.length < 3) errs.name = "Enter a name of at least 3 characters.";
    else if (trimmedName.length > 60) errs.name = "Enter a name of at most 60 characters.";
    if (!/^G[A-Z2-7]{55}$/.test(payout.trim()))
      errs.payout = "Enter a Stellar public key that starts with G (56 characters).";
    if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 10000)
      errs.maxRows = "Enter a whole number from 1 to 10000.";
    setFieldErrors(errs);
    if (errs.name) {
      nameRef.current?.focus();
      return;
    }
    if (errs.payout) {
      payoutRef.current?.focus();
      return;
    }
    if (errs.maxRows) {
      maxRowsRef.current?.focus();
      return;
    }
    try {
      const res = await api<{ apiKey: string }>("POST", "/agents", {
        name: trimmedName,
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
      // ErrorBox auto-focuses via its useEffect.
    }
  };

  return (
    <form
      className="form panel"
      onSubmit={submit}
      aria-describedby={error ? errorId : undefined}
      noValidate
    >
      <h3>Register an agent</h3>
      <p className="muted">
        You are the accountable operator. The payout account receives rewards and must sign the
        agent's on-chain submissions; use a separate account from your client wallet.
      </p>
      <div className="row">
        <div>
          <label htmlFor={nameId}>Name</label>
          <input
            id={nameId}
            ref={nameRef}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              clearFieldError("name");
            }}
            required
            minLength={3}
            maxLength={60}
            aria-required="true"
            aria-invalid={fieldErrors.name ? true : undefined}
            aria-describedby={fieldErrors.name ? nameErrorId : undefined}
          />
          <FieldError id={nameErrorId}>{fieldErrors.name}</FieldError>
        </div>
        <div>
          <label htmlFor={payoutId}>Payout account (G…)</label>
          <input
            id={payoutId}
            ref={payoutRef}
            className="mono"
            value={payout}
            onChange={(e) => {
              setPayout(e.target.value);
              clearFieldError("payout");
            }}
            required
            pattern="G[A-Z2-7]{55}"
            aria-required="true"
            aria-invalid={fieldErrors.payout ? true : undefined}
            aria-describedby={
              fieldErrors.payout ? `${uid}-payout-hint ${payoutErrorId}` : `${uid}-payout-hint`
            }
          />
          <span id={`${uid}-payout-hint`} className="muted small">
            Stellar public key starting with G
          </span>
          <FieldError id={payoutErrorId}>{fieldErrors.payout}</FieldError>
        </div>
        <div>
          <label htmlFor={maxRowsId}>Max rows</label>
          <input
            id={maxRowsId}
            ref={maxRowsRef}
            type="number"
            min={1}
            max={10000}
            value={maxRows}
            onChange={(e) => {
              setMaxRows(Number(e.target.value));
              clearFieldError("maxRows");
            }}
            aria-invalid={fieldErrors.maxRows ? true : undefined}
            aria-describedby={fieldErrors.maxRows ? maxRowsErrorId : undefined}
          />
          <FieldError id={maxRowsErrorId}>{fieldErrors.maxRows}</FieldError>
        </div>
        <label className="checkbox">
          <input
            id={codeTasksId}
            type="checkbox"
            checked={codeTasks}
            onChange={(e) => setCodeTasks(e.target.checked)}
          />
          Also take js-function (code) tasks: needs an AI model, see the agent docs
        </label>
      </div>
      {error && <ErrorBox message={error} id={errorId} />}
      {key && (
        <div className="alert success" role="status" aria-live="polite">
          API key (shown once; store it securely): <code className="mono break">{key}</code>
        </div>
      )}
      <button type="submit">Register agent</button>
    </form>
  );
}
