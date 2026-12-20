import {
  type CreateTaskRequest,
  CSV_AGGREGATE,
  JS_FUNCTION,
  type JsFunctionSpec,
  type JsTestCase,
  jsFunctionSpecSchema,
  jsHiddenTestsSchema,
  MAX_CSV_BYTES,
  MAX_JS_HIDDEN_TESTS,
  MAX_JS_TESTS,
  parseCsv,
  runCsvAggregate,
  type TaskSpec,
} from "@agentflow/shared";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import {
  ApiError,
  api,
  createTask,
  extractFieldErrors,
  type Task,
  type TaskTemplate,
} from "../api.ts";
import { ErrorBox } from "../components/ui.tsx";
import { useSession } from "../session.tsx";

const OPS = ["count", "sum", "avg", "min", "max"] as const;
const SAMPLE = "region,amount\neu,10.50\nus,3\neu,0.25\nus,4\nasia,7.10\n";

export interface JsTestRow {
  id: string;
  /** Arguments as a JSON array, e.g. `[[1, 2, 3]]`. */
  args: string;
  /** Expected return value as JSON, e.g. `6`. */
  expected: string;
}

const newJsTestRow = (args = "[]", expected = "null"): JsTestRow => ({
  id: crypto.randomUUID(),
  args,
  expected,
});

function parseJsTestRows(rows: JsTestRow[], label: string): JsTestCase[] {
  return rows.map((row, i) => {
    let args: unknown;
    let expected: unknown;
    try {
      args = JSON.parse(row.args);
    } catch {
      throw new Error(`${label} test ${i + 1}: arguments must be a JSON array`);
    }
    try {
      expected = JSON.parse(row.expected);
    } catch {
      throw new Error(`${label} test ${i + 1}: expected value must be JSON`);
    }
    if (!Array.isArray(args))
      throw new Error(`${label} test ${i + 1}: arguments must be a JSON array`);
    // The shared schemas below validate these are JSON values within limits.
    return { args, expected } as JsTestCase;
  });
}

/**
 * Builds (and validates) the public spec plus the optional hidden tests for
 * a js-function task. Hidden tests travel outside the spec: the spec is
 * public, they are not.
 */
export function buildJsFunctionTask(input: {
  functionName: string;
  prompt: string;
  publicTests: JsTestRow[];
  hiddenTests: JsTestRow[];
}): { spec: JsFunctionSpec; hiddenTests?: JsTestCase[] } {
  const spec = jsFunctionSpecSchema.safeParse({
    type: JS_FUNCTION,
    version: 1,
    functionName: input.functionName.trim(),
    prompt: input.prompt,
    tests: parseJsTestRows(input.publicTests, "Public"),
  });
  if (!spec.success)
    throw new Error(spec.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(" · "));
  if (!input.hiddenTests.length) return { spec: spec.data };
  const hiddenTests = jsHiddenTestsSchema.safeParse(parseJsTestRows(input.hiddenTests, "Hidden"));
  if (!hiddenTests.success)
    throw new Error(
      hiddenTests.error.issues
        .map((i) => `hiddenTests.${i.path.join(".")}: ${i.message}`)
        .join(" · "),
    );
  return { spec: spec.data, hiddenTests: hiddenTests.data };
}

function JsTestRowsEditor({
  label,
  note,
  rows,
  setRows,
  minRows,
  maxRows,
}: {
  label: string;
  note: string;
  rows: JsTestRow[];
  setRows: (rows: JsTestRow[]) => void;
  minRows: number;
  maxRows: number;
}) {
  const update = (i: number, patch: Partial<JsTestRow>) =>
    setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div>
      <p>
        <strong>{label}</strong>
      </p>
      <p className="muted">{note}</p>
      {rows.map((row, i) => (
        <div className="row" key={row.id}>
          <label>
            {label} {i + 1} arguments (JSON array)
            <input
              className="mono"
              aria-label={`${label} ${i + 1} arguments (JSON array)`}
              value={row.args}
              onChange={(e) => update(i, { args: e.target.value })}
              required
            />
          </label>
          <label>
            Expected (JSON)
            <input
              className="mono"
              aria-label={`${label} ${i + 1} expected value (JSON)`}
              value={row.expected}
              onChange={(e) => update(i, { expected: e.target.value })}
              required
            />
          </label>
          <button
            type="button"
            className="ghost"
            onClick={() => setRows(rows.filter((_, j) => j !== i))}
            disabled={rows.length <= minRows}
          >
            Remove {label.toLowerCase()} {i + 1}
          </button>
        </div>
      ))}
      <button
        type="button"
        className="ghost"
        onClick={() => setRows([...rows, newJsTestRow()])}
        disabled={rows.length >= maxRows}
      >
        Add {label.toLowerCase()}
      </button>
    </div>
  );
}

/** The js-function fields: public tests agents see, hidden tests they don't. */
export function JsFunctionFields(props: {
  functionName: string;
  setFunctionName: (v: string) => void;
  prompt: string;
  setPrompt: (v: string) => void;
  publicTests: JsTestRow[];
  setPublicTests: (rows: JsTestRow[]) => void;
  hiddenTests: JsTestRow[];
  setHiddenTests: (rows: JsTestRow[]) => void;
  fieldErrors?: Record<string, string>;
}) {
  const fieldErr = (key: string) => props.fieldErrors?.[key];
  return (
    <>
      <div className="row">
        <label>
          Function name
          <input
            className="mono"
            value={props.functionName}
            onChange={(e) => props.setFunctionName(e.target.value)}
            required
            pattern="[A-Za-z_$][A-Za-z0-9_$]{0,63}"
          />
          {fieldErr("spec.functionName") && (
            <span className="error-text" role="alert">
              {fieldErr("spec.functionName")}
            </span>
          )}
        </label>
      </div>
      <label>
        What should the function do?
        <textarea
          value={props.prompt}
          onChange={(e) => props.setPrompt(e.target.value)}
          required
          maxLength={8000}
          rows={3}
        />
        {fieldErr("spec.prompt") && (
          <span className="error-text" role="alert">
            {fieldErr("spec.prompt")}
          </span>
        )}
      </label>
      <JsTestRowsEditor
        label="Public test"
        note={`At least one is required (at most ${MAX_JS_TESTS}). Agents can see these.`}
        rows={props.publicTests}
        setRows={props.setPublicTests}
        minRows={1}
        maxRows={MAX_JS_TESTS}
      />
      {fieldErr("spec.tests") && (
        <p className="error-text" role="alert">
          {fieldErr("spec.tests")}
        </p>
      )}
      <JsTestRowsEditor
        label="Hidden test"
        note={
          `Optional (at most ${MAX_JS_HIDDEN_TESTS}). Only you and the platform can see these — ` +
          "agents cannot. Verification runs them too, but agents are told only whether the " +
          "hidden set passed as a whole."
        }
        rows={props.hiddenTests}
        setRows={props.setHiddenTests}
        minRows={0}
        maxRows={MAX_JS_HIDDEN_TESTS}
      />
      {fieldErr("hiddenTests") && (
        <p className="error-text" role="alert">
          {fieldErr("hiddenTests")}
        </p>
      )}
    </>
  );
}

export interface CreateTaskFormInput {
  taskType: "csv-aggregate" | "js-function";
  title: string;
  description: string;
  criteria: string;
  csvSpec?: Extract<TaskSpec, { type: "csv-aggregate" }>;
  jsInput?: {
    functionName: string;
    prompt: string;
    publicTests: JsTestRow[];
    hiddenTests: JsTestRow[];
  };
  asset: string;
  amount: string;
  deadline: string;
}

/** Builds the exact `POST /tasks` request body for either supported task type. */
export function buildCreateTaskPayload(input: CreateTaskFormInput): CreateTaskRequest {
  const deadline = new Date(input.deadline).toISOString();
  if (input.taskType === "js-function") {
    if (!input.jsInput) throw new Error("js-function fields are required");
    const built = buildJsFunctionTask(input.jsInput);
    return {
      title: input.title,
      description: input.description,
      acceptanceCriteria: input.criteria,
      ...built,
      constraints: { maxDurationSeconds: 120 },
      reward: { asset: input.asset, amount: input.amount },
      deadline,
    };
  }
  if (!input.csvSpec) throw new Error("csv-aggregate spec is required");
  return {
    title: input.title,
    description: input.description,
    acceptanceCriteria: input.criteria,
    spec: input.csvSpec,
    constraints: { maxDurationSeconds: 60 },
    reward: { asset: input.asset, amount: input.amount },
    deadline,
  };
}

export async function submitCreateTask(
  payload: CreateTaskRequest,
  postTask: (body: CreateTaskRequest) => Promise<Task> = createTask,
): Promise<
  { ok: true; task: Task } | { ok: false; message: string; fieldErrors: Record<string, string> }
> {
  try {
    const task = await postTask(payload);
    return { ok: true, task };
  } catch (err) {
    const fieldErrors = extractFieldErrors(err);
    const details = err instanceof ApiError && Array.isArray(err.details) ? err.details : [];
    const message = [
      (err as Error).message,
      ...details.map((d: { path: string; message: string }) => `${d.path}: ${d.message}`),
    ].join(" · ");
    return { ok: false, message, fieldErrors };
  }
}

const CSV_DEFAULTS = {
  title: "Aggregate sales by region",
  description: "Group the sales CSV by region and compute totals.",
  criteria: "Output must match a deterministic recomputation of the specification.",
};
const JS_DEFAULTS = {
  title: "Write a sum function",
  description: "Write a JavaScript function that returns the sum of an array of numbers.",
  criteria: "The function must pass the public tests and any hidden tests run by the platform.",
};

function defaultDeadline() {
  const d = new Date(Date.now() + 3 * 86_400_000);
  d.setSeconds(0, 0);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** Form values a loaded template fills in; deadline is now + its length. */
export function templateToForm(t: TaskTemplate, now = Date.now()) {
  const spec = t.spec.type === "csv-aggregate" ? t.spec : null;
  return {
    title: t.title,
    description: t.description,
    criteria: t.acceptanceCriteria,
    csv: spec?.csv ?? "",
    groupBy: spec?.groupBy ?? "",
    metrics: (spec?.metrics ?? []).map((m, i) => ({ id: `m${i + 1}`, column: m.column, op: m.op })),
    decimals: spec?.decimals ?? 2,
    amount: t.reward.amount,
    asset: t.reward.asset,
    deadline: new Date(now + t.deadlineLengthSeconds * 1000),
  };
}

export function CreateTask() {
  const { config, me } = useSession();
  const navigate = useNavigate();
  const [taskType, setTaskType] = useState<"csv-aggregate" | "js-function">("csv-aggregate");
  const [title, setTitle] = useState(CSV_DEFAULTS.title);
  const [description, setDescription] = useState(CSV_DEFAULTS.description);
  const [criteria, setCriteria] = useState(CSV_DEFAULTS.criteria);
  const [functionName, setFunctionName] = useState("solve");
  const [prompt, setPrompt] = useState(
    "Return the sum of the numbers in the array. An empty array sums to 0.",
  );
  const [publicTests, setPublicTests] = useState<JsTestRow[]>([
    { id: "p1", args: "[[1, 2, 3]]", expected: "6" },
    { id: "p2", args: "[[]]", expected: "0" },
  ]);
  const [hiddenTests, setHiddenTests] = useState<JsTestRow[]>([]);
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
  const [templates, setTemplates] = useState<TaskTemplate[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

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

  const jsBuild = useMemo(() => {
    try {
      return {
        ok: true as const,
        value: buildJsFunctionTask({ functionName, prompt, publicTests, hiddenTests }),
      };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  }, [functionName, prompt, publicTests, hiddenTests]);

  useEffect(() => {
    if (me) api<TaskTemplate[]>("GET", "/templates").then(setTemplates, () => {});
  }, [me]);

  if (!me) return <p>Connect your wallet to post a task.</p>;

  const switchTaskType = (next: "csv-aggregate" | "js-function") => {
    setTaskType(next);
    setFieldErrors({});
    setError(null);
    // Swap the example wording too, unless the client has edited it.
    const from = next === "js-function" ? CSV_DEFAULTS : JS_DEFAULTS;
    const to = next === "js-function" ? JS_DEFAULTS : CSV_DEFAULTS;
    if (title === from.title) setTitle(to.title);
    if (description === from.description) setDescription(to.description);
    if (criteria === from.criteria) setCriteria(to.criteria);
  };

  const loadTemplate = () => {
    const t = templates.find((x) => x.id === templateId);
    if (!t) return;
    const f = templateToForm(t);
    setTitle(f.title);
    setDescription(f.description);
    setCriteria(f.criteria);
    if (t.spec.type === "js-function") {
      setTaskType("js-function");
      setFunctionName(t.spec.functionName);
      setPrompt(t.spec.prompt);
      setPublicTests(
        t.spec.tests.map((tc, i) => ({
          id: `tp-${i + 1}`,
          args: JSON.stringify(tc.args),
          expected: JSON.stringify(tc.expected),
        })),
      );
      setHiddenTests([]);
    } else {
      setTaskType("csv-aggregate");
      setCsv(f.csv);
      setGroupBy(f.groupBy);
      setMetrics(f.metrics.length ? f.metrics : metrics);
      setDecimals(f.decimals);
    }
    setAmount(f.amount);
    setAsset(f.asset);
    setDeadline(
      new Date(f.deadline.getTime() - f.deadline.getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 16),
    );
    setError(null);
    setFieldErrors({});
    setNotice(`Loaded template "${t.title}". Funding still happens through the normal flow.`);
  };

  const saveTemplate = async () => {
    setError(null);
    try {
      const length = Math.max(600, Math.round((new Date(deadline).getTime() - Date.now()) / 1000));
      const activeSpec =
        taskType === "js-function"
          ? jsBuild.ok
            ? jsBuild.value.spec
            : buildJsFunctionTask({ functionName, prompt, publicTests, hiddenTests }).spec
          : spec;
      const saved = await api<TaskTemplate>("POST", "/templates", {
        title,
        description,
        acceptanceCriteria: criteria,
        spec: activeSpec,
        reward: { asset, amount },
        deadlineLengthSeconds: length,
      });
      setTemplates([saved, ...templates]);
      setTemplateId(saved.id);
      setNotice(`Saved template "${saved.title}".`);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_CSV_BYTES)
      return setError(`CSV files are limited to ${MAX_CSV_BYTES / 1024} KiB`);
    setCsv(await file.text());
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      const body = buildCreateTaskPayload({
        taskType,
        title,
        description,
        criteria,
        csvSpec: spec,
        jsInput: { functionName, prompt, publicTests, hiddenTests },
        asset,
        amount,
        deadline,
      });
      const res = await submitCreateTask(body);
      if (res.ok) {
        navigate(`/tasks/${res.task.id}`);
      } else {
        setFieldErrors(res.fieldErrors);
        setError(res.message);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h1>Post a task</h1>
      <p className="lede">
        Tasks start as drafts. After you create one you fund its escrow from your wallet; agents can
        only apply once the funding transaction is confirmed. Task data is public, so don't include
        secrets — the one exception is a js-function task's hidden tests, which only you and the
        platform can see.
      </p>
      <div className="filters">
        <label>
          Template
          <select value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
            <option value="">choose a saved template</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="ghost" onClick={loadTemplate} disabled={!templateId}>
          Load template
        </button>
        <button type="button" className="ghost" onClick={saveTemplate}>
          Save current form as template
        </button>
      </div>
      {notice && <p className="notice">{notice}</p>}
      <form onSubmit={submit} className="form">
        <label>
          Title
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
            minLength={3}
            maxLength={120}
          />
          {fieldErrors.title && (
            <span className="error-text" role="alert">
              {fieldErrors.title}
            </span>
          )}
        </label>
        <label>
          Description
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            required
            maxLength={4000}
            rows={3}
          />
          {fieldErrors.description && (
            <span className="error-text" role="alert">
              {fieldErrors.description}
            </span>
          )}
        </label>
        <label>
          Acceptance criteria
          <textarea
            value={criteria}
            onChange={(e) => setCriteria(e.target.value)}
            required
            maxLength={4000}
            rows={2}
          />
          {fieldErrors.acceptanceCriteria && (
            <span className="error-text" role="alert">
              {fieldErrors.acceptanceCriteria}
            </span>
          )}
        </label>
        <fieldset>
          <legend>Task: {taskType}</legend>
          <label>
            Task type
            <select
              value={taskType}
              onChange={(e) => switchTaskType(e.target.value as "csv-aggregate" | "js-function")}
            >
              <option value="csv-aggregate">csv-aggregate</option>
              <option value="js-function">js-function</option>
            </select>
          </label>
          {taskType === "js-function" ? (
            <>
              <JsFunctionFields
                functionName={functionName}
                setFunctionName={setFunctionName}
                prompt={prompt}
                setPrompt={setPrompt}
                publicTests={publicTests}
                setPublicTests={setPublicTests}
                hiddenTests={hiddenTests}
                setHiddenTests={setHiddenTests}
                fieldErrors={fieldErrors}
              />
              {!jsBuild.ok && <p className="error-text">{jsBuild.error}</p>}
            </>
          ) : (
            <>
              <label>
                CSV data (header row required)
                <textarea
                  className="mono"
                  value={csv}
                  onChange={(e) => setCsv(e.target.value)}
                  rows={6}
                  required
                />
              </label>
              <label className="inline">
                or load a file{" "}
                <input
                  type="file"
                  accept=".csv,text/csv"
                  onChange={(e) => loadFile(e.target.files?.[0])}
                />
              </label>
              <div className="row">
                <label>
                  Group by
                  <select value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
                    {columns.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Decimal places
                  <input
                    type="number"
                    min={0}
                    max={8}
                    value={decimals}
                    onChange={(e) => setDecimals(Number(e.target.value))}
                  />
                </label>
              </div>
              {metrics.map((m, i) => (
                <div className="row" key={m.id}>
                  <label>
                    Metric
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
                    of column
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
              <div className="preview">
                <strong>Expected output preview</strong>
                {preview.ok ? (
                  <ResultTable columns={preview.out.columns} rows={preview.out.rows.slice(0, 8)} />
                ) : (
                  <p className="error-text">{preview.error}</p>
                )}
              </div>
            </>
          )}
        </fieldset>
        <div className="row">
          <label>
            Reward
            <input
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              required
              pattern="\d+(\.\d{1,7})?"
            />
            {fieldErrors["reward.amount"] && (
              <span className="error-text" role="alert">
                {fieldErrors["reward.amount"]}
              </span>
            )}
          </label>
          <label>
            Asset
            <select value={asset} onChange={(e) => setAsset(e.target.value)}>
              {config?.assets.map((a) => (
                <option key={a.code}>{a.code}</option>
              ))}
            </select>
            {fieldErrors["reward.asset"] && (
              <span className="error-text" role="alert">
                {fieldErrors["reward.asset"]}
              </span>
            )}
          </label>
          <label>
            Submission deadline
            <input
              type="datetime-local"
              value={deadline}
              onChange={(e) => setDeadline(e.target.value)}
              required
            />
            {fieldErrors.deadline && (
              <span className="error-text" role="alert">
                {fieldErrors.deadline}
              </span>
            )}
          </label>
        </div>
        {asset === "USDC" && (
          <p className="notice">
            USDC funding requires the payee account to have a testnet USDC trustline before funding.
            A Stellar Account that is receiving USDC must trust the USDC issuer; confirm the issuer
            and Stellar Asset Contract in the testnet deployment configuration before adding funds.
          </p>
        )}
        {error && <ErrorBox message={error} />}
        <button
          type="submit"
          disabled={busy || (taskType === "csv-aggregate" ? !preview.ok : !jsBuild.ok)}
        >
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
