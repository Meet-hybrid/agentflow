import {
  CSV_AGGREGATE,
  JS_FUNCTION,
  type JsFunctionSpec,
  type JsTestCase,
  jsFunctionSpecSchema,
  jsHiddenTestsSchema,
  createTaskRequest,
  taskBasicsSchema,
  taskRewardDeadlineSchema,
  taskSpecSchema,
  MAX_CSV_BYTES,
  MAX_JS_HIDDEN_TESTS,
  MAX_JS_TESTS,
  parseCsv,
  runCsvAggregate,
} from "@agentflow/shared";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { ApiError, api, type Task, type TaskTemplate } from "../api.ts";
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
}) {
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
      </label>
      <JsTestRowsEditor
        label="Public test"
        note={`At least one is required (at most ${MAX_JS_TESTS}). Agents can see these.`}
        rows={props.publicTests}
        setRows={props.setPublicTests}
        minRows={1}
        maxRows={MAX_JS_TESTS}
      />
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
    </>
  );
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

export const TASK_CREATION_STEPS = [
  "Basics",
  "Task type and specification",
  "Reward and deadline",
  "Review",
] as const;

export function draftEditorPath(id: string) {
  return `/tasks/new?draft=${encodeURIComponent(id)}`;
}

export function draftResumePath(id: string) {
  return `/tasks/${encodeURIComponent(id)}`;
}

export function fundingHandoffPath(id: string) {
  return `/tasks/${encodeURIComponent(id)}`;
}

export function draftSaveTarget(id: string | null, updatedAt: string | null) {
  return id
    ? { method: "PATCH", path: draftResumePath(id), updatedAt }
    : { method: "POST", path: "/tasks", updatedAt: null };
}

export function isStaleDraftConflict(error: unknown) {
  return error instanceof ApiError && error.code === "DRAFT_STALE";
}

export function validateCreationStep(
  step: number,
  values: {
    title: string;
    description: string;
    acceptanceCriteria: string;
    spec: unknown;
    reward: { asset: string; amount: string };
    deadline: string;
  },
  now = Date.now(),
) {
  const result =
    step === 0
      ? taskBasicsSchema.safeParse({
          title: values.title,
          description: values.description,
          acceptanceCriteria: values.acceptanceCriteria,
        })
      : step === 1
        ? taskSpecSchema.safeParse(values.spec)
        : step === 2
          ? taskRewardDeadlineSchema.safeParse({
              reward: values.reward,
              deadline: Number.isNaN(new Date(values.deadline).getTime())
                ? values.deadline
                : new Date(values.deadline).toISOString(),
            })
          : null;
  if (result && !result.success) {
    return result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  }
  if (step === 2) {
    const time = new Date(values.deadline).getTime();
    if (time < now + 10 * 60_000 || time > now + 89 * 86_400_000) {
      return ["Deadline must be at least 10 minutes away and within 89 days."];
    }
  }
  return [];
}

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
  const [searchParams, setSearchParams] = useSearchParams();
  const initialDraftId = searchParams.get("draft");
  const loadedDraft = useRef<string | null>(null);
  const [draftId, setDraftId] = useState<string | null>(initialDraftId);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const [loadingDraft, setLoadingDraft] = useState(Boolean(initialDraftId));
  const [staleDraft, setStaleDraft] = useState(false);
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

  const applyDraft = useCallback((task: Task) => {
    if (!task.spec) throw new Error("The draft did not include its task specification.");
    setTitle(task.title);
    setDescription(task.description);
    setCriteria(task.acceptanceCriteria);
    setTaskType(task.spec.type);
    setAmount(task.reward.amount);
    setAsset(task.reward.asset);
    const deadlineValue = new Date(task.deadline);
    setDeadline(
      new Date(deadlineValue.getTime() - deadlineValue.getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 16),
    );
    if (task.spec.type === "csv-aggregate") {
      setCsv(task.spec.csv);
      setGroupBy(task.spec.groupBy);
      setMetrics(
        task.spec.metrics.map((metric, index) => ({
          id: `metric-${index}`,
          column: metric.column,
          op: metric.op,
        })),
      );
      setDecimals(task.spec.decimals);
    } else {
      setFunctionName(task.spec.functionName);
      setPrompt(task.spec.prompt);
      setPublicTests(
        task.spec.tests.map((test, index) => ({
          id: `public-${index}`,
          args: JSON.stringify(test.args),
          expected: JSON.stringify(test.expected),
        })),
      );
      setHiddenTests(
        (task.hiddenTests ?? []).map((test, index) => ({
          id: `hidden-${index}`,
          args: JSON.stringify(test.args),
          expected: JSON.stringify(test.expected),
        })),
      );
    }
    setDraftId(task.id);
    setUpdatedAt(task.updatedAt);
    setStaleDraft(false);
    setError(null);
  }, []);

  useEffect(() => {
    if (!me || !initialDraftId || loadedDraft.current === initialDraftId) return;
    loadedDraft.current = initialDraftId;
    let active = true;
    setLoadingDraft(true);
    api<Task>("GET", draftResumePath(initialDraftId))
      .then((task) => {
        if (!active) return;
        if (task.status !== "draft") throw new Error("Only an unfunded draft can be resumed.");
        applyDraft(task);
      })
      .catch((err) => {
        if (active) setError((err as Error).message);
      })
      .finally(() => {
        if (active) setLoadingDraft(false);
      });
    return () => {
      active = false;
    };
  }, [initialDraftId, me?.user.id, applyDraft]);

  useEffect(() => {
    if (me) api<TaskTemplate[]>("GET", "/templates").then(setTemplates, () => {});
  }, [me]);

  if (!me) return <p>Connect your wallet to post a task.</p>;
  if (loadingDraft)
    return (
      <section>
        <p role="status">Loading saved draft…</p>
      </section>
    );
  if (initialDraftId && !updatedAt && !loadingDraft)
    return (
      <section>
        <h1>Resume draft</h1>
        {error && <ErrorBox message={error} />}
      </section>
    );

  const switchTaskType = (next: "csv-aggregate" | "js-function") => {
    setTaskType(next);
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
    if (t.spec.type !== "csv-aggregate")
      return setError(
        `Template "${t.title}" is a ${t.taskType} task, which this form cannot edit yet.`,
      );
    const f = templateToForm(t);
    setTitle(f.title);
    setDescription(f.description);
    setCriteria(f.criteria);
    setCsv(f.csv);
    setGroupBy(f.groupBy);
    setMetrics(f.metrics.length ? f.metrics : metrics);
    setDecimals(f.decimals);
    setAmount(f.amount);
    setAsset(f.asset);
    setDeadline(
      new Date(f.deadline.getTime() - f.deadline.getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 16),
    );
    setError(null);
    setNotice(`Loaded template "${t.title}". Funding still happens through the normal flow.`);
  };

  const saveTemplate = async () => {
    setError(null);
    try {
      const length = Math.max(600, Math.round((new Date(deadline).getTime() - Date.now()) / 1000));
      const saved = await api<TaskTemplate>("POST", "/templates", {
        title,
        description,
        acceptanceCriteria: criteria,
        spec,
        hiddenTests: [],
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

  const taskPayload = () => {
    const body =
      taskType === "js-function"
        ? {
            title,
            description,
            acceptanceCriteria: criteria,
            ...(jsBuild.ok
              ? jsBuild.value
              : buildJsFunctionTask({ functionName, prompt, publicTests, hiddenTests })),
            constraints: { maxDurationSeconds: 120 },
            reward: { asset, amount },
            deadline: new Date(deadline).toISOString(),
          }
        : {
            title,
            description,
            acceptanceCriteria: criteria,
            spec,
            reward: { asset, amount },
            deadline: new Date(deadline).toISOString(),
          };
    const parsed = createTaskRequest.safeParse(body);
    if (!parsed.success) {
      throw new Error(
        parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(" · "),
      );
    }
    return parsed.data;
  };

  const validateStep = () => {
    if (step === 1 && taskType === "js-function" && !jsBuild.ok) {
      setError(jsBuild.error);
      return false;
    }
    const problems = validateCreationStep(
      step,
      {
        title,
        description,
        acceptanceCriteria: criteria,
        spec: taskType === "js-function" && jsBuild.ok ? jsBuild.value.spec : spec,
        reward: { asset, amount },
        deadline,
      },
    );
    setError(problems.length ? problems.join(" · ") : null);
    return problems.length === 0;
  };

  const advance = (event: FormEvent) => {
    event.preventDefault();
    if (validateStep()) setStep((current) => Math.min(current + 1, 3));
  };

  const persistDraft = async (finish: boolean) => {
    setBusy(true);
    setError(null);
    setStaleDraft(false);
    try {
      const body = taskPayload();
      const target = draftSaveTarget(draftId, updatedAt);
      const task = await api<Task>(
        target.method,
        target.path,
        draftId ? { ...body, updatedAt: target.updatedAt } : body,
      );
      setDraftId(task.id);
      setUpdatedAt(task.updatedAt);
      loadedDraft.current = task.id;
      if (!draftId) {
        const next = new URLSearchParams(searchParams);
        next.set("draft", task.id);
        setSearchParams(next, { replace: true });
      }
      setNotice(finish ? "Draft saved. Continue to the funding handoff." : "Draft saved. You can resume it later.");
      if (finish) navigate(fundingHandoffPath(task.id));
    } catch (err) {
      const details = err instanceof ApiError && Array.isArray(err.details) ? err.details : [];
      if (isStaleDraftConflict(err)) setStaleDraft(true);
      setError(
        [
          (err as Error).message,
          ...details.map((d: { path: string; message: string }) => `${d.path}: ${d.message}`),
        ].join(" · "),
      );
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = () => void persistDraft(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void persistDraft(true);
  };
  const reloadLatestDraft = async () => {
    if (!draftId) return;
    setLoadingDraft(true);
    try {
      const task = await api<Task>("GET", draftResumePath(draftId));
      if (task.status !== "draft") throw new Error("This task is no longer an editable draft.");
      applyDraft(task);
      setStep(0);
      setNotice("Loaded the latest saved draft.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingDraft(false);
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
      <form onSubmit={step === 3 ? submit : advance} className="form">
        <h2>Step {step + 1} of 4: {TASK_CREATION_STEPS[step]}</h2>
        {step === 0 && (
          <>
        <label>
          Title
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
            minLength={3}
            maxLength={120}
          />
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
        </label>
          </>
        )}
        {step === 1 && (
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
        )}
        {step === 2 && (
          <>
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
          </label>
          <label>
            Asset
            <select value={asset} onChange={(e) => setAsset(e.target.value)}>
              {config?.assets.map((a) => (
                <option key={a.code}>{a.code}</option>
              ))}
            </select>
          </label>
          <label>
            Submission deadline
            <input
              type="datetime-local"
              value={deadline}
              onChange={(e) => setDeadline(e.target.value)}
              required
            />
          </label>
        </div>
        {asset === "USDC" && (
          <p className="notice">
            USDC funding requires the payee account to have a testnet USDC trustline before funding.
            A Stellar Account that is receiving USDC must trust the USDC issuer; confirm the issuer
            and Stellar Asset Contract in the testnet deployment configuration before adding funds.
          </p>
        )}
          </>
        )}
        {step === 3 && (
          <section className="panel">
            <h3>Review task</h3>
            <dl className="meta">
              <div><dt>Title</dt><dd>{title}</dd></div>
              <div><dt>Description</dt><dd>{description}</dd></div>
              <div><dt>Acceptance criteria</dt><dd>{criteria}</dd></div>
              <div><dt>Task type</dt><dd>{taskType}</dd></div>
              <div><dt>Reward</dt><dd>{amount} {asset}</dd></div>
              <div><dt>Deadline</dt><dd>{new Date(deadline).toLocaleString()}</dd></div>
              <div><dt>Maximum run time</dt><dd>{taskType === "js-function" ? 120 : 60} seconds</dd></div>
            </dl>
            <details>
              <summary>Full task specification</summary>
              <pre className="mono">
                {JSON.stringify(
                  taskType === "js-function" && jsBuild.ok
                    ? { ...jsBuild.value, hiddenTests: jsBuild.value.hiddenTests ?? [] }
                    : spec,
                  null,
                  2,
                )}
              </pre>
            </details>
            <p>
              After saving, the task detail page hands off to the existing wallet funding flow.
              Funding is not prepared while editing this draft.
            </p>
          </section>
        )}
        {error && <ErrorBox message={error} />}
        {staleDraft && (
          <div className="alert error">
            This draft has a newer saved version. Reload it before continuing.
            <button type="button" className="ghost" onClick={() => void reloadLatestDraft()}>
              Reload latest draft
            </button>
          </div>
        )}
        <div className="btns">
          {step > 0 && (
            <button type="button" className="ghost" onClick={() => setStep(step - 1)} disabled={busy}>
              Back
            </button>
          )}
          <button type="button" className="ghost" onClick={saveDraft} disabled={busy || loadingDraft}>
            {busy ? "Saving…" : "Save draft"}
          </button>
          {draftId && (
            <button
              type="button"
              className="ghost"
              onClick={() =>
                api("POST", `/tasks/${draftId}/cancel`)
                  .then(() => navigate("/dashboard"))
                  .catch((err) => setError((err as Error).message))
              }
              disabled={busy}
            >
              Cancel draft
            </button>
          )}
          {step < 3 ? (
            <button type="submit" disabled={busy || loadingDraft}>
              Continue
            </button>
          ) : (
            <button
              type="submit"
              disabled={busy || (taskType === "csv-aggregate" ? !preview.ok : !jsBuild.ok)}
            >
              {busy ? "Saving…" : "Save and continue to funding"}
            </button>
          )}
        </div>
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
