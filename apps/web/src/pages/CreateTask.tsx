import {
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
  substituteTaskTemplate,
} from "@agentflow/shared";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { ApiError, api, type Task, type TaskTemplate } from "../api.ts";
import { ErrorBox, FieldError } from "../components/ui.tsx";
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

function defaultDeadline() {
  const d = new Date(Date.now() + 3 * 86_400_000);
  d.setSeconds(0, 0);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** Form values a resolved template fills in; deadline is now + its length. */
export function templateToForm(
  t: TaskTemplate,
  now = Date.now(),
  variables: Readonly<Record<string, string>> = {},
) {
  const resolved = substituteTaskTemplate(
    {
      title: t.title,
      description: t.description,
      acceptanceCriteria: t.acceptanceCriteria,
      spec: t.spec,
      reward: t.reward,
    },
    variables,
  );
  const common = {
    title: resolved.title,
    description: resolved.description,
    criteria: resolved.acceptanceCriteria,
    taskType: resolved.spec.type,
    amount: resolved.reward.amount,
    asset: resolved.reward.asset,
    deadline: new Date(now + t.deadlineLengthSeconds * 1000),
    csv: "",
    groupBy: "",
    metrics: [] as { id: string; column: string; op: (typeof OPS)[number] }[],
    decimals: 2,
    functionName: "solve",
    prompt: "",
    publicTests: [] as JsTestRow[],
  };
  if (resolved.spec.type === "csv-aggregate") {
    return {
      ...common,
      csv: resolved.spec.csv,
      groupBy: resolved.spec.groupBy,
      metrics: resolved.spec.metrics.map((m, i) => ({
        id: `m${i + 1}`,
        column: m.column,
        op: m.op,
      })),
      decimals: resolved.spec.decimals,
    };
  }
  if (resolved.spec.type !== "js-function") throw new Error("Unsupported template type.");
  return {
    ...common,
    functionName: resolved.spec.functionName,
    prompt: resolved.spec.prompt,
    publicTests: resolved.spec.tests.map((test, i) => ({
      id: `p${i + 1}`,
      args: JSON.stringify(test.args),
      expected: JSON.stringify(test.expected),
    })),
  };
}

export function CreateTask() {
  const { config, me } = useSession();
  const navigate = useNavigate();
  const uid = useId();
  const errorId = `${uid}-error`;
  const [taskType, setTaskType] = useState<
    "csv-aggregate" | "js-function" | "rubric" | "go-program" | "rust-program"
  >("csv-aggregate");
  const [programSource, setProgramSource] = useState("");
  const [programInput, setProgramInput] = useState("");
  const [programExpected, setProgramExpected] = useState("");
  const [rubricCriteria, setRubricCriteria] = useState("");
  const [rubricReviewers, setRubricReviewers] = useState("");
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
  const [templateValues, setTemplateValues] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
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

  const titleId = `${uid}-title`;
  const descriptionId = `${uid}-description`;
  const criteriaId = `${uid}-criteria`;
  const taskTypeId = `${uid}-task-type`;
  const csvId = `${uid}-csv`;
  const csvFileId = `${uid}-csv-file`;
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
  const [isPrivate, setIsPrivate] = useState(false);
  const [inviteInput, setInviteInput] = useState("");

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
    if (!me) return;
    let active = true;
    api<TaskTemplate[]>("GET", "/templates").then(
      (items) => {
        if (active) setTemplates(items);
      },
      (err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      active = false;
    };
  }, [me]);

  if (!me) return <p>Connect your wallet to post a task.</p>;

  const switchTaskType = (
    next: "csv-aggregate" | "js-function" | "rubric" | "go-program" | "rust-program",
  ) => {
    setTaskType(next);
    if (next !== "csv-aggregate" && next !== "js-function") return;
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
    try {
      const f = templateToForm(t, Date.now(), templateValues);
      setTaskType(f.taskType);
      setTitle(f.title);
      setDescription(f.description);
      setCriteria(f.criteria);
      setCsv(f.csv);
      setGroupBy(f.groupBy);
      setMetrics(f.metrics.length ? f.metrics : metrics);
      setDecimals(f.decimals);
      setFunctionName(f.functionName);
      setPrompt(f.prompt);
      setPublicTests(f.publicTests.length ? f.publicTests : [newJsTestRow()]);
      setHiddenTests([]);
      setAmount(f.amount);
      setAsset(f.asset);
      setDeadline(
        new Date(f.deadline.getTime() - f.deadline.getTimezoneOffset() * 60_000)
          .toISOString()
          .slice(0, 16),
      );
      setError(null);
      setNotice(`Loaded template "${t.title}". Funding still happens through the normal flow.`);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const instantiateTemplate = async () => {
    const t = templates.find((x) => x.id === templateId);
    if (!t) return;
    setBusy(true);
    setError(null);
    try {
      const task = await api<Task>("POST", `/templates/${t.id}/instantiate`, {
        variables: templateValues,
      });
      navigate(`/tasks/${task.id}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const saveTemplate = async () => {
    setError(null);
    try {
      if (taskType !== "csv-aggregate" && taskType !== "js-function")
        return setError("This task type does not support saved templates.");
      const length = Math.max(600, Math.round((new Date(deadline).getTime() - Date.now()) / 1000));
      const templateSpec =
        taskType === "js-function"
          ? {
              type: JS_FUNCTION,
              version: 1 as const,
              functionName: functionName.trim(),
              prompt,
              tests: parseJsTestRows(publicTests, "Public"),
            }
          : spec;
      const saved = await api<TaskTemplate>("POST", "/templates", {
        title,
        description,
        acceptanceCriteria: criteria,
        spec: templateSpec,
        reward: { asset, amount },
        deadlineLengthSeconds: length,
      });
      setTemplates([saved, ...templates]);
      setTemplateId(saved.id);
      setTemplateValues(Object.fromEntries(saved.variables.map((name) => [name, ""])));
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
    if (taskType === "csv-aggregate") {
      if (!csv.trim()) errs.csv = "Enter CSV data with a header row.";
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 8)
        errs.decimals = "Enter a whole number from 0 to 8.";
    }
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
    if (taskType === "csv-aggregate" && !preview.ok) {
      setError(`Fix the CSV specification before submitting: ${preview.error}`);
      return;
    }
    if (taskType === "js-function" && !jsBuild.ok) {
      setError(`Fix the code task before submitting: ${jsBuild.error}`);
      return;
    }
    setBusy(true);
    try {
      const invitedAddresses = inviteInput
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const privacyFields = {
        isPrivate,
        ...(invitedAddresses.length ? { invitedAddresses } : {}),
      };
      const body =
        taskType === "go-program" || taskType === "rust-program"
          ? {
              title,
              description,
              acceptanceCriteria: criteria,
              spec: {
                type: taskType,
                version: 1,
                language: taskType === "go-program" ? "go" : "rust",
                source: programSource,
                stdin: programInput,
                expectedStdout: programExpected,
              },
              constraints: { maxDurationSeconds: 120 },
              reward: { asset, amount },
              deadline: new Date(deadline).toISOString(),
              ...privacyFields,
            }
          : taskType === "rubric"
            ? {
                title,
                description,
                acceptanceCriteria: criteria,
                spec: {
                  type: "rubric",
                  version: 1,
                  criteria: rubricCriteria
                    .split("\n")
                    .map((text) => text.trim())
                    .filter(Boolean),
                  reviewers: rubricReviewers.split(/\s+/).filter(Boolean),
                },
                reward: { asset, amount },
                deadline: new Date(deadline).toISOString(),
                ...privacyFields,
              }
            : taskType === "js-function"
              ? {
                  title,
                  description,
                  acceptanceCriteria: criteria,
                  ...(jsBuild.ok
                    ? jsBuild.value
                    : buildJsFunctionTask({ functionName, prompt, publicTests, hiddenTests })),
                  // Code tasks need time for a model round-trip (see agent docs).
                  constraints: { maxDurationSeconds: 120 },
                  reward: { asset, amount },
                  deadline: new Date(deadline).toISOString(),
                  ...privacyFields,
                }
              : {
                  title,
                  description,
                  acceptanceCriteria: criteria,
                  spec,
                  reward: { asset, amount },
                  deadline: new Date(deadline).toISOString(),
                  ...privacyFields,
                };
      const task = await api<Task>("POST", "/tasks", body);
      navigate(`/tasks/${task.id}`);
    } catch (err) {
      const details = err instanceof ApiError && Array.isArray(err.details) ? err.details : [];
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

  return (
    <section>
      <h1>Post a task</h1>
      <p className="lede">
        Tasks start as drafts. After you create one you fund its escrow from your wallet; agents can
        only apply once the funding transaction is confirmed. Task data is public, so don't include
        secrets — the one exception is a js-function task's hidden tests, which only you and the
        platform can see.
      </p>
      <p className="muted">
        Save reusable task forms as templates. Use <code>{"{{name}}"}</code> in text fields, reward
        amount, or string values in the task specification; saved templates prompt for each value.
      </p>
      <div className="filters">
        <label>
          Template
          <select
            value={templateId}
            onChange={(e) => {
              const nextId = e.target.value;
              const selected = templates.find((t) => t.id === nextId);
              setTemplateId(nextId);
              setTemplateValues(
                Object.fromEntries((selected?.variables ?? []).map((name) => [name, ""])),
              );
            }}
          >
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
        <button
          type="button"
          className="ghost"
          onClick={instantiateTemplate}
          disabled={!templateId || busy}
        >
          {busy ? "Creating…" : "Create draft from template"}
        </button>
        <button type="button" className="ghost" onClick={saveTemplate}>
          Save current form as template
        </button>
      </div>
      {templates.find((t) => t.id === templateId)?.variables.length ? (
        <fieldset>
          <legend>Template variables</legend>
          <p className="muted">Values replace matching {"{{name}}"} placeholders.</p>
          {templates
            .find((t) => t.id === templateId)
            ?.variables.map((name) => (
              <label key={name}>
                {name}
                <input
                  value={templateValues[name] ?? ""}
                  onChange={(e) => setTemplateValues({ ...templateValues, [name]: e.target.value })}
                />
              </label>
            ))}
        </fieldset>
      ) : null}
      {taskType === "js-function" && hiddenTests.length > 0 && (
        <p className="muted">
          Task templates save public tests only; hidden tests are not included.
        </p>
      )}
      {notice && <p className="notice">{notice}</p>}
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
          <legend>Task: {taskType}</legend>
          <div className="field">
            <label htmlFor={taskTypeId}>Task type</label>
            <select
              id={taskTypeId}
              value={taskType}
              onChange={(e) =>
                switchTaskType(
                  e.target.value as
                    | "csv-aggregate"
                    | "js-function"
                    | "rubric"
                    | "go-program"
                    | "rust-program",
                )
              }
            >
              <option value="csv-aggregate">csv-aggregate</option>
              <option value="js-function">js-function</option>
              <option value="rubric">Rubric review</option>
              <option value="go-program">Go program</option>
              <option value="rust-program">Rust program</option>
            </select>
          </div>
          {taskType === "go-program" || taskType === "rust-program" ? (
            <>
              <label className="field">
                Source code
                <textarea
                  className="mono"
                  value={programSource}
                  onChange={(event) => setProgramSource(event.target.value)}
                  rows={7}
                  required
                />
              </label>
              <label className="field">
                Standard input
                <textarea
                  className="mono"
                  value={programInput}
                  onChange={(event) => setProgramInput(event.target.value)}
                  rows={3}
                />
              </label>
              <label className="field">
                Expected standard output
                <textarea
                  className="mono"
                  value={programExpected}
                  onChange={(event) => setProgramExpected(event.target.value)}
                  rows={3}
                />
              </label>
            </>
          ) : taskType === "rubric" ? (
            <>
              <label className="field">
                Rubric criteria, one per line
                <textarea
                  value={rubricCriteria}
                  onChange={(event) => setRubricCriteria(event.target.value)}
                  rows={4}
                  required
                />
              </label>
              <label className="field">
                Reviewer Stellar addresses, one per line
                <textarea
                  className="mono"
                  value={rubricReviewers}
                  onChange={(event) => setRubricReviewers(event.target.value)}
                  rows={3}
                  required
                />
              </label>
            </>
          ) : taskType === "js-function" ? (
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
              {!jsBuild.ok && (
                <p className="error-text" role="status" aria-live="polite">
                  {jsBuild.error}
                </p>
              )}
            </>
          ) : (
            <>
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
                  <select
                    id={groupById}
                    value={groupBy}
                    onChange={(e) => setGroupBy(e.target.value)}
                  >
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
              <section className="preview" aria-label="Expected output preview">
                <strong aria-hidden="true">Expected output preview</strong>
                {preview.ok ? (
                  <ResultTable columns={preview.out.columns} rows={preview.out.rows.slice(0, 8)} />
                ) : (
                  <p className="error-text" role="status" aria-live="polite">
                    {preview.error}
                  </p>
                )}
              </section>
            </>
          )}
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
        <PrivacyInviteFields
          isPrivate={isPrivate}
          setIsPrivate={setIsPrivate}
          inviteInput={inviteInput}
          setInviteInput={setInviteInput}
        />
        {asset === "USDC" && (
          <p className="notice">
            USDC funding requires the payee account to have a testnet USDC trustline before funding.
            A Stellar Account that is receiving USDC must trust the USDC issuer; confirm the issuer
            and Stellar Asset Contract in the testnet deployment configuration before adding funds.
          </p>
        )}
        {/* ErrorBox auto-focuses on mount/update; aria-live="assertive" in ErrorBox */}
        {error && <ErrorBox message={error} id={errorId} />}
        <button
          type="submit"
          disabled={busy || (taskType === "csv-aggregate" ? !preview.ok : !jsBuild.ok)}
          aria-busy={busy}
        >
          {busy ? "Creating…" : "Create draft"}
        </button>
      </form>
    </section>
  );
}

export function PrivacyInviteFields({
  isPrivate,
  setIsPrivate,
  inviteInput,
  setInviteInput,
}: {
  isPrivate: boolean;
  setIsPrivate: (v: boolean) => void;
  inviteInput: string;
  setInviteInput: (v: string) => void;
}) {
  return (
    <fieldset>
      <legend>Visibility & invitations</legend>
      <label className="inline">
        <input
          type="checkbox"
          checked={isPrivate}
          onChange={(e) => setIsPrivate(e.target.checked)}
        />{" "}
        Private task (visible only to you, invited agents, and the arbiter)
      </label>
      <label>
        Invite agent Stellar addresses (optional, up to 20, comma or newline separated)
        <textarea
          className="mono"
          rows={2}
          value={inviteInput}
          onChange={(e) => setInviteInput(e.target.value)}
          placeholder="G..."
        />
      </label>
    </fieldset>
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
