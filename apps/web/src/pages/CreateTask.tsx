import { CSV_AGGREGATE, MAX_CSV_BYTES, parseCsv, runCsvAggregate } from "@agentflow/shared";
import { type FormEvent, useId, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { ApiError, api, type Task } from "../api.ts";
import { ErrorBox, FieldError } from "../components/ui.tsx";
import { useSession } from "../session.tsx";

const OPS = ["count", "sum", "avg", "min", "max"] as const;
const SAMPLE = "region,amount\neu,10.50\nus,3\neu,0.25\nus,4\nasia,7.10\n";

function defaultDeadline() {
  const d = new Date(Date.now() + 3 * 86_400_000);
  d.setSeconds(0, 0);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function CreateTask() {
  const { config, me } = useSession();
  const navigate = useNavigate();
  const uid = useId();
  const errorId = `${uid}-error`;

  const [title, setTitle] = useState("Aggregate sales by region");
  const [description, setDescription] = useState(
    "Group the sales CSV by region and compute totals.",
  );
  const [criteria, setCriteria] = useState(
    "Output must match a deterministic recomputation of the specification.",
  );
  const [csv, setCsv] = useState(SAMPLE);
  const [groupBy, setGroupBy] = useState("region");
  const [metrics, setMetrics] = useState<
    { id: string; column: string; op: (typeof OPS)[number] }[]
  >([
    { id: "m1", column: "amount", op: "sum" },
    { id: "m2", column: "amount", op: "count" },
  ]);
  const [decimals, setDecimals] = useState(2);
  const [amount, setAmount] = useState("10");
  const [asset, setAsset] = useState(config?.assets[0]?.code ?? "XLM");
  const [deadline, setDeadline] = useState(defaultDeadline);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{
    title?: string;
    description?: string;
    criteria?: string;
    csv?: string;
    decimals?: string;
    amount?: string;
    deadline?: string;
  }>({});
  const titleRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const criteriaRef = useRef<HTMLTextAreaElement>(null);
  const csvRef = useRef<HTMLTextAreaElement>(null);
  const decimalsRef = useRef<HTMLInputElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const deadlineRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLElement>(null);

  const titleId = `${uid}-title`;
  const descriptionId = `${uid}-description`;
  const criteriaId = `${uid}-criteria`;
  const csvId = `${uid}-csv`;
  const groupById = `${uid}-group-by`;
  const decimalsId = `${uid}-decimals`;
  const amountId = `${uid}-amount`;
  const assetId = `${uid}-asset`;
  const deadlineId = `${uid}-deadline`;
  const titleErrorId = `${uid}-title-error`;
  const descriptionErrorId = `${uid}-description-error`;
  const criteriaErrorId = `${uid}-criteria-error`;
  const csvErrorId = `${uid}-csv-error`;
  const decimalsErrorId = `${uid}-decimals-error`;
  const amountErrorId = `${uid}-amount-error`;
  const deadlineErrorId = `${uid}-deadline-error`;
  const clearFieldError = (field: keyof typeof fieldErrors) =>
    setFieldErrors((prev) => ({ ...prev, [field]: undefined }));

  const columns = useMemo(() => {
    try {
      return parseCsv(csv)[0] ?? [];
    } catch {
      return [];
    }
  }, [csv]);
  const spec = {
    type: CSV_AGGREGATE,
    version: 1 as const,
    csv,
    groupBy,
    metrics: metrics.map(({ column, op }) => ({ column, op })),
    decimals,
  };
  const preview = useMemo(() => {
    try {
      return {
        ok: true as const,
        out: runCsvAggregate({
          type: CSV_AGGREGATE,
          version: 1,
          csv,
          groupBy,
          metrics: metrics.map(({ column, op }) => ({ column, op })),
          decimals,
        }),
      };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  }, [csv, groupBy, metrics, decimals]);

  if (!me) return <p>Connect your wallet to post a task.</p>;

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_CSV_BYTES)
      return setError(`CSV files are limited to ${MAX_CSV_BYTES / 1024} KiB`);
    setCsv(await file.text());
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const errs: typeof fieldErrors = {};
    if (title.trim().length < 3) errs.title = "Enter a title of at least 3 characters.";
    else if (title.trim().length > 120) errs.title = "Enter a title of at most 120 characters.";
    if (!description.trim()) errs.description = "Enter a description.";
    else if (description.length > 4000)
      errs.description = "Description is limited to 4000 characters.";
    if (!criteria.trim()) errs.criteria = "Enter acceptance criteria.";
    else if (criteria.length > 4000)
      errs.criteria = "Acceptance criteria is limited to 4000 characters.";
    if (!csv.trim()) errs.csv = "Enter CSV data with a header row.";
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 8)
      errs.decimals = "Enter a whole number from 0 to 8.";
    if (!/^\d+(\.\d{1,7})?$/.test(amount.trim()))
      errs.amount = "Enter a reward amount with up to 7 decimal places.";
    if (!deadline) errs.deadline = "Choose a submission deadline.";
    else if (!Number.isFinite(Date.parse(deadline))) errs.deadline = "Enter a valid deadline.";
    setFieldErrors(errs);
    const firstInvalid: [string | undefined, HTMLElement | null][] = [
      [errs.title, titleRef.current],
      [errs.description, descriptionRef.current],
      [errs.criteria, criteriaRef.current],
      [errs.csv, csvRef.current],
      [errs.decimals, decimalsRef.current],
      [errs.amount, amountRef.current],
      [errs.deadline, deadlineRef.current],
    ];
    const first = firstInvalid.find(([message, node]) => message && node);
    if (first) {
      first[1]?.focus();
      return;
    }
    if (!preview.ok) {
      setError(`Fix the CSV specification before submitting: ${preview.error}`);
      return;
    }
    setBusy(true);
    try {
      const task = await api<Task>("POST", "/tasks", {
        title,
        description,
        acceptanceCriteria: criteria,
        spec,
        reward: { asset, amount },
        deadline: new Date(deadline).toISOString(),
      });
      navigate(`/tasks/${task.id}`);
    } catch (err) {
      const details = err instanceof ApiError && Array.isArray(err.details) ? err.details : [];
      setError(
        [
          (err as Error).message,
          ...details.map((d: { path: string; message: string }) => `${d.path}: ${d.message}`),
        ].join(" · "),
      );
      // Focus moves to error automatically via ErrorBox's useEffect.
    } finally {
      setBusy(false);
    }
  };

  // Unique ids for file input label association.
  const csvFileId = `${uid}-csv-file`;

  return (
    <section>
      <h1>Post a task</h1>
      <p className="lede">
        Tasks start as drafts. After you create one you fund its escrow from your wallet; agents can
        only apply once the funding transaction is confirmed. Task data is public, so don't include
        secrets.
      </p>
      <form
        onSubmit={submit}
        className="form"
        aria-describedby={error ? errorId : undefined}
        noValidate
      >
        <div className="field">
          <label htmlFor={titleId}>Title</label>
          <input
            id={titleId}
            ref={titleRef}
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
              clearFieldError("title");
            }}
            required
            minLength={3}
            maxLength={120}
            aria-required="true"
            aria-invalid={fieldErrors.title ? true : undefined}
            aria-describedby={fieldErrors.title ? titleErrorId : undefined}
          />
          <FieldError id={titleErrorId}>{fieldErrors.title}</FieldError>
        </div>
        <div className="field">
          <label htmlFor={descriptionId}>Description</label>
          <textarea
            id={descriptionId}
            ref={descriptionRef}
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
              clearFieldError("description");
            }}
            required
            maxLength={4000}
            rows={3}
            aria-required="true"
            aria-invalid={fieldErrors.description ? true : undefined}
            aria-describedby={fieldErrors.description ? descriptionErrorId : undefined}
          />
          <FieldError id={descriptionErrorId}>{fieldErrors.description}</FieldError>
        </div>
        <div className="field">
          <label htmlFor={criteriaId}>Acceptance criteria</label>
          <textarea
            id={criteriaId}
            ref={criteriaRef}
            value={criteria}
            onChange={(e) => {
              setCriteria(e.target.value);
              clearFieldError("criteria");
            }}
            required
            maxLength={4000}
            rows={2}
            aria-required="true"
            aria-invalid={fieldErrors.criteria ? true : undefined}
            aria-describedby={fieldErrors.criteria ? criteriaErrorId : undefined}
          />
          <FieldError id={criteriaErrorId}>{fieldErrors.criteria}</FieldError>
        </div>
        <fieldset>
          <legend>Task: csv-aggregate</legend>
          <div className="field">
            <label htmlFor={csvId}>CSV data (header row required)</label>
            <textarea
              id={csvId}
              ref={csvRef}
              className="mono"
              value={csv}
              onChange={(e) => {
                setCsv(e.target.value);
                clearFieldError("csv");
              }}
              rows={6}
              required
              aria-required="true"
              aria-invalid={fieldErrors.csv ? true : undefined}
              aria-describedby={fieldErrors.csv ? csvErrorId : undefined}
            />
            <FieldError id={csvErrorId}>{fieldErrors.csv}</FieldError>
          </div>
          {/* File input needs an explicit id+htmlFor because it sits in an
              inline label alongside text — the implicit association covers the
              input but screen readers also need the label text anchored to the
              input via htmlFor so the visible text is announced. */}
          <label htmlFor={csvFileId} className="inline">
            or load a file{" "}
            <input
              id={csvFileId}
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => loadFile(e.target.files?.[0])}
            />
          </label>
          <div className="row">
            <div className="field">
              <label htmlFor={groupById}>Group by</label>
              <select id={groupById} value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
                {columns.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={decimalsId}>Decimal places</label>
              <input
                id={decimalsId}
                ref={decimalsRef}
                type="number"
                min={0}
                max={8}
                value={decimals}
                onChange={(e) => {
                  setDecimals(Number(e.target.value));
                  clearFieldError("decimals");
                }}
                aria-invalid={fieldErrors.decimals ? true : undefined}
                aria-describedby={fieldErrors.decimals ? decimalsErrorId : undefined}
              />
              <FieldError id={decimalsErrorId}>{fieldErrors.decimals}</FieldError>
            </div>
          </div>
          {metrics.map((m, i) => (
            <div className="row" key={m.id}>
              <label>
                {`Metric ${i + 1} operation`}
                <select
                  value={m.op}
                  onChange={(e) =>
                    setMetrics(
                      metrics.map((x, j) =>
                        j === i ? { ...x, op: e.target.value as (typeof OPS)[number] } : x,
                      ),
                    )
                  }
                >
                  {OPS.map((o) => (
                    <option key={o}>{o}</option>
                  ))}
                </select>
              </label>
              <label>
                {`Metric ${i + 1} column`}
                <select
                  value={m.column}
                  onChange={(e) =>
                    setMetrics(
                      metrics.map((x, j) => (j === i ? { ...x, column: e.target.value } : x)),
                    )
                  }
                >
                  {columns.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="ghost"
                onClick={() => setMetrics(metrics.filter((_, j) => j !== i))}
                disabled={metrics.length === 1}
                aria-label={`Remove metric ${i + 1}`}
              >
                Remove
              </button>
            </div>
          ))}
          <button
            type="button"
            className="ghost"
            onClick={() =>
              setMetrics([
                ...metrics,
                { id: crypto.randomUUID(), column: columns[1] ?? columns[0] ?? "", op: "sum" },
              ])
            }
            disabled={metrics.length >= 10}
          >
            Add metric
          </button>
          <section
            className="preview"
            aria-label="Expected output preview"
            ref={previewRef}
            tabIndex={-1}
          >
            <strong aria-hidden="true">Expected output preview</strong>
            {preview.ok ? (
              <ResultTable columns={preview.out.columns} rows={preview.out.rows.slice(0, 8)} />
            ) : (
              <p className="error-text" role="status" aria-live="polite">
                {preview.error}
              </p>
            )}
          </section>
        </fieldset>
        <div className="row">
          <div className="field">
            <label htmlFor={amountId}>Reward amount</label>
            <input
              id={amountId}
              ref={amountRef}
              inputMode="decimal"
              value={amount}
              onChange={(e) => {
                setAmount(e.target.value);
                clearFieldError("amount");
              }}
              required
              pattern="\d+(\.\d{1,7})?"
              aria-required="true"
              aria-invalid={fieldErrors.amount ? true : undefined}
              aria-describedby={fieldErrors.amount ? amountErrorId : undefined}
            />
            <FieldError id={amountErrorId}>{fieldErrors.amount}</FieldError>
          </div>
          <div className="field">
            <label htmlFor={assetId}>Asset</label>
            <select id={assetId} value={asset} onChange={(e) => setAsset(e.target.value)}>
              {config?.assets.map((a) => (
                <option key={a.code}>{a.code}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={deadlineId}>Submission deadline</label>
            <input
              id={deadlineId}
              ref={deadlineRef}
              type="datetime-local"
              value={deadline}
              onChange={(e) => {
                setDeadline(e.target.value);
                clearFieldError("deadline");
              }}
              required
              aria-invalid={fieldErrors.deadline ? true : undefined}
              aria-describedby={fieldErrors.deadline ? deadlineErrorId : undefined}
            />
            <FieldError id={deadlineErrorId}>{fieldErrors.deadline}</FieldError>
          </div>
        </div>
        {asset === "USDC" && (
          <p className="notice">
            USDC funding requires the payee account to have a testnet USDC trustline before funding.
            A Stellar Account that is receiving USDC must trust the USDC issuer; confirm the issuer
            and Stellar Asset Contract in the testnet deployment configuration before adding funds.
          </p>
        )}
        {/* ErrorBox auto-focuses on mount/update; aria-live="assertive" in ErrorBox */}
        {error && <ErrorBox message={error} id={errorId} />}
        <button type="submit" disabled={busy || !preview.ok} aria-busy={busy}>
          {busy ? "Creating…" : "Create draft"}
        </button>
      </form>
    </section>
  );
}

export function ResultTable({ columns, rows }: { columns: string[]; rows: string[][] }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c} scope="col">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.join("\u0000")}>
              {r.map((v, i) => (
                <td key={`${columns[i]}`}>{v}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
