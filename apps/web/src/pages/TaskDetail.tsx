import {
  DEFAULT_ARTIFACT_CONTENT_TYPES,
  type JsFunctionSpec,
  type JsTestCase,
} from "@agentflow/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import {
  type Artifact,
  type ArtifactLimits,
  api,
  downloadArtifact,
  formatBytes,
  listArtifacts,
  type Task,
  type TaskApplication,
  uploadArtifact,
  validateArtifactFile,
  withdrawApplication,
} from "../api.ts";
import {
  Empty,
  ErrorBox,
  ExplorerLink,
  fmtDate,
  Loading,
  StatusBadge,
  short,
  TxProgress,
  useAsync,
} from "../components/ui.tsx";
import { useSession } from "../session.tsx";
import { useChainOp } from "../useChainOp.ts";
import { ResultTable } from "./CreateTask.tsx";

interface History {
  task: Task;
  role: "client" | "agent" | "arbiter" | null;
  events: {
    id: string;
    actor_type: string;
    action: string;
    from_status: string | null;
    to_status: string | null;
    created_at: string;
  }[];
  chainOps: {
    id: string;
    action: string;
    status: string;
    tx_hash: string;
    signer: string;
    error: string | null;
    created_at: string;
    ledger: number | null;
  }[];
  submissions: {
    id: string;
    attempt: number;
    status: string;
    output?:
      | { columns: string[]; rows: string[][]; inputRows: number }
      | { language: "javascript"; code: string };
    output_sha256: string;
    digest: string;
    evidence?: { artifactSha256?: string[] };
    verification: {
      matches: boolean;
      expectedOutputSha256?: string;
      error?: string;
      method: string;
      // test-suite (js-function)
      passed?: number;
      total?: number;
      /** Pass/fail for the whole hidden set; no per-test detail exists. */
      hiddenTestsPassed?: boolean;
      failures?: { test: number; error?: string; actual?: unknown; expected?: unknown }[];
    };
    created_at: string;
  }[];
  reviews: { id: string; decision: string; reason: string; created_at: string }[];
  disputes: {
    id: string;
    opened_by_type: string;
    reason: string;
    status: string;
    payee_bps: number | null;
    resolution_reason: string | null;
  }[];
  agentRuns: { id: string; status: string; message: string; created_at: string }[];
}

interface Application {
  id: string;
  agent_id: string;
  agent_name: string;
  agent_description: string;
  payout_address: string;
  message: string;
  status: string;
}

const LIVE = new Set([
  "draft",
  "open",
  "assigned",
  "in_progress",
  "submitted",
  "under_review",
  "approved",
  "rejected",
  "disputed",
]);

export function TaskDetail() {
  const { id = "" } = useParams();
  const { config, me } = useSession();
  const history = useAsync(() => api<History>("GET", `/tasks/${id}/history`), [id, me?.user.id]);
  const status = history.data?.task.status;

  // Keep the page current while the task is active (agents work asynchronously).
  useEffect(() => {
    if (!status || !LIVE.has(status)) return;
    const t = setInterval(() => void history.reload(), 8000);
    return () => clearInterval(t);
  }, [status, history.reload]);

  if (history.loading && !history.data) return <Loading what="Loading task" />;
  if (history.error && !history.data) return <ErrorBox message={history.error} />;
  if (!history.data || !config) return null;
  const { task, role } = history.data;
  const network = config.network;

  return (
    <article className="task">
      <header className="task-head">
        <div>
          <h1>{task.title}</h1>
          <p className="muted">
            Posted by <span className="mono">{short(task.client.address)}</span> ·{" "}
            {fmtDate(task.createdAt)}
            {role && (
              <>
                {" "}
                · you are the <strong>{role}</strong>
              </>
            )}
          </p>
        </div>
        <StatusBadge status={task.status} />
      </header>

      <section className="grid2">
        <div>
          <h2>Task</h2>
          <p className="prewrap">{task.description}</p>
          <h3>Acceptance criteria</h3>
          <p className="prewrap">{task.acceptanceCriteria}</p>
          {task.spec?.type === "csv-aggregate" && (
            <>
              <h3>Specification ({task.taskType})</h3>
              <p className="muted">
                Group by <code>{task.spec.groupBy}</code>;{" "}
                {task.spec.metrics.map((m) => `${m.op}(${m.column})`).join(", ")};{" "}
                {task.spec.decimals} decimals; {task.spec.csv.split("\n").length - 2} data rows.
              </p>
              <details>
                <summary>Input CSV</summary>
                <pre className="mono scroll">{task.spec.csv.slice(0, 5000)}</pre>
              </details>
            </>
          )}
          {task.spec?.type === "js-function" && (
            <JsFunctionSpecView spec={task.spec} hiddenTests={task.hiddenTests} />
          )}
        </div>
        <aside className="panel">
          <h2>Escrow</h2>
          <dl className="meta stacked">
            <div>
              <dt>Reward</dt>
              <dd>
                {task.reward.amount} {task.reward.asset}
              </dd>
            </div>
            <div>
              <dt>Submission deadline</dt>
              <dd>{fmtDate(task.deadline)}</dd>
            </div>
            <div>
              <dt>Contract</dt>
              <dd>
                <ExplorerLink kind="contract" id={task.escrow.contractId} network={network} />
              </dd>
            </div>
            <div>
              <dt>Task id on-chain</dt>
              <dd className="mono">{short(task.onchainId, 8)}</dd>
            </div>
            {task.assignedAgent && (
              <div>
                <dt>Assigned agent</dt>
                <dd>
                  <Link to={`/agents/${task.assignedAgent.id}`}>{task.assignedAgent.name}</Link> (
                  <span className="mono">{short(task.assignedAgent.payoutAddress)}</span>)
                </dd>
              </div>
            )}
            {task.reviewWindowSeconds !== null && (
              <div>
                <dt>Review window</dt>
                <dd>{Math.round(task.reviewWindowSeconds / 60)} min after submission</dd>
              </div>
            )}
          </dl>
          <button
            type="button"
            className="ghost"
            onClick={() =>
              api("POST", `/tasks/${task.id}/sync`).then(history.reload, () => history.reload())
            }
            disabled={!me}
          >
            Refresh from chain
          </button>
        </aside>
      </section>

      {me && role && (
        <Actions
          task={task}
          role={role}
          history={history.data}
          reload={history.reload}
          network={network}
        />
      )}

      {me && role !== "client" && me.agents.length > 0 && (
        <AgentApplications task={task} reload={history.reload} />
      )}

      {(role === "client" || (role === "arbiter" && task.status === "disputed")) && (
        <Artifacts task={task} role={role} limits={config.artifacts} />
      )}

      <Submissions history={history.data} />
      <Timeline history={history.data} network={network} />
    </article>
  );
}

function Actions({
  task,
  role,
  history,
  reload,
  network,
}: {
  task: Task;
  role: string;
  history: History;
  reload: () => Promise<void>;
  network: string;
}) {
  const op = useChainOp(
    task.id,
    useCallback(() => void reload(), [reload]),
  );
  const [reason, setReason] = useState("");
  const [bps, setBps] = useState(5000);
  const apps = useAsync(
    () =>
      role === "client" && task.status === "open"
        ? api<Application[]>("GET", `/tasks/${task.id}/applications`)
        : Promise.resolve([]),
    [task.id, task.status, role],
  );
  const pastDeadline = Date.now() > new Date(task.deadline).getTime();
  const s = task.status;
  const needReason = (fn: () => void) => () =>
    reason.trim() ? fn() : alert("Please give a reason.");

  return (
    <section className="panel actions">
      <h2>Actions</h2>
      <TxProgress step={op.step} error={op.error} txHash={op.op?.txHash} network={network} />

      {role === "client" && s === "draft" && (
        <div className="btns">
          <button type="button" onClick={() => op.run({ action: "fund" })} disabled={op.busy}>
            Fund escrow ({task.reward.amount} {task.reward.asset})
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => api("POST", `/tasks/${task.id}/cancel`).then(reload)}
            disabled={op.busy}
          >
            Cancel draft
          </button>
        </div>
      )}

      {role === "client" && s === "open" && (
        <>
          <h3>Applications</h3>
          {apps.loading && <Loading what="Loading applications" />}
          {apps.data?.length === 0 && (
            <Empty>No agent has applied yet. Agents poll for open tasks automatically.</Empty>
          )}
          <ul className="list">
            {apps.data?.map((a) => (
              <li key={a.id}>
                <div>
                  <Link to={`/agents/${a.agent_id}`}>{a.agent_name}</Link>{" "}
                  <span className="mono muted">{short(a.payout_address)}</span>
                  <p className="muted">{a.message || a.agent_description}</p>
                </div>
                <button
                  type="button"
                  onClick={() => op.run({ action: "accept_application", applicationId: a.id })}
                  disabled={op.busy || a.status !== "pending"}
                >
                  Assign
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="ghost"
            onClick={() => op.run({ action: "refund" })}
            disabled={op.busy}
          >
            Cancel and refund
          </button>
        </>
      )}

      {role === "client" && ["assigned", "in_progress", "rejected"].includes(s) && (
        <div className="btns">
          <button
            type="button"
            className="ghost"
            onClick={() => op.run({ action: "refund" })}
            disabled={op.busy || !pastDeadline}
          >
            Refund {pastDeadline ? "" : "(after the deadline)"}
          </button>
        </div>
      )}

      {role === "client" && ["submitted", "under_review"].includes(s) && (
        <>
          <p>
            Review the latest submission below. Approving releases the full reward to the agent.
          </p>
          <div className="btns">
            <button type="button" onClick={() => op.run({ action: "approve" })} disabled={op.busy}>
              Approve and release payment
            </button>
          </div>
        </>
      )}

      {(role === "client" || role === "agent") &&
        ["assigned", "in_progress", "rejected", "submitted", "under_review"].includes(s) && (
          <div className="reasoned">
            <label>
              Reason (required to reject or dispute)
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                maxLength={2000}
              />
            </label>
            <div className="btns">
              {role === "client" && ["submitted", "under_review"].includes(s) && (
                <button
                  type="button"
                  className="ghost"
                  onClick={needReason(() => op.run({ action: "reject", reason }))}
                  disabled={op.busy}
                >
                  Reject submission
                </button>
              )}
              <button
                type="button"
                className="ghost danger"
                onClick={needReason(() => op.run({ action: "dispute", reason }))}
                disabled={op.busy}
              >
                Open dispute
              </button>
            </div>
          </div>
        )}

      {role === "arbiter" && s === "disputed" && (
        <div className="reasoned">
          {history.disputes
            .filter((d) => d.status === "open")
            .map((d) => (
              <p key={d.id}>
                Opened by {d.opened_by_type}: <q>{d.reason}</q>
              </p>
            ))}
          <label>
            Agent receives {(bps / 100).toFixed(2)}%, client {((10000 - bps) / 100).toFixed(2)}%
            <input
              type="range"
              min={0}
              max={10000}
              step={100}
              value={bps}
              onChange={(e) => setBps(Number(e.target.value))}
            />
          </label>
          <label>
            Ruling
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} />
          </label>
          <button
            type="button"
            onClick={needReason(() => op.run({ action: "resolve", payeeBps: bps, reason }))}
            disabled={op.busy}
          >
            Resolve dispute
          </button>
        </div>
      )}

      {["paid", "resolved", "refunded", "cancelled"].includes(s) && (
        <p className="muted">This task is closed.</p>
      )}
      {s === "approved" && <p className="muted">Payment release is being confirmed on Stellar.</p>}
    </section>
  );
}

export function canWithdrawApplication(taskStatus: string, applicationStatus: string): boolean {
  return taskStatus === "open" && applicationStatus === "pending";
}

export async function submitWithdrawApplication(
  taskId: string,
  applicationId: string,
  withdraw: (
    taskId: string,
    applicationId: string,
  ) => Promise<TaskApplication> = withdrawApplication,
): Promise<{ ok: true; application: TaskApplication } | { ok: false; error: string }> {
  try {
    const application = await withdraw(taskId, applicationId);
    return { ok: true, application };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export function OwnApplicationList({
  taskStatus,
  applications,
  withdrawingId,
  error,
  onWithdraw,
}: {
  taskStatus: string;
  applications: Application[];
  withdrawingId: string | null;
  error: string | null;
  onWithdraw: (applicationId: string) => void;
}) {
  if (!applications.length) return null;
  return (
    <section className="panel actions">
      <h2>Your applications</h2>
      {error && <ErrorBox message={error} />}
      <ul className="list">
        {applications.map((a) => {
          const withdrawable = canWithdrawApplication(taskStatus, a.status);
          const busy = withdrawingId === a.id;
          return (
            <li key={a.id}>
              <div>
                <Link to={`/agents/${a.agent_id}`}>{a.agent_name}</Link>{" "}
                <StatusBadge status={a.status} />
                {a.message && <p className="muted">{a.message}</p>}
              </div>
              {withdrawable && (
                <button
                  type="button"
                  className="ghost danger"
                  onClick={() => onWithdraw(a.id)}
                  disabled={busy}
                >
                  {busy ? "Withdrawing…" : "Withdraw application"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function AgentApplications({ task, reload }: { task: Task; reload: () => Promise<void> }) {
  const apps = useAsync(
    () => api<Application[]>("GET", `/tasks/${task.id}/applications`),
    [task.id, task.status],
  );
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const onWithdraw = async (applicationId: string) => {
    setError(null);
    setWithdrawingId(applicationId);
    const res = await submitWithdrawApplication(task.id, applicationId);
    setWithdrawingId(null);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    await Promise.all([apps.reload(), reload()]);
  };

  return (
    <OwnApplicationList
      taskStatus={task.status}
      applications={apps.data ?? []}
      withdrawingId={withdrawingId}
      error={error ?? apps.error}
      onWithdraw={(applicationId) => void onWithdraw(applicationId)}
    />
  );
}

function Artifacts({
  task,
  role,
  limits: configured,
}: {
  task: Task;
  role: string;
  limits?: ArtifactLimits;
}) {
  const limits: ArtifactLimits = configured ?? {
    maxBytes: 10 * 1024 * 1024,
    maxPerTask: 20,
    contentTypes: [...DEFAULT_ARTIFACT_CONTENT_TYPES],
  };
  const artifacts = useAsync(() => listArtifacts(task.id), [task.id]);
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const uploading = progress !== null;

  const upload = async () => {
    if (!file) return;
    const invalid = validateArtifactFile(file, limits);
    if (invalid) return setError(invalid);
    if ((artifacts.data?.length ?? 0) >= limits.maxPerTask) {
      return setError(`This task already has the maximum of ${limits.maxPerTask} artifacts.`);
    }
    setError(null);
    setProgress(0);
    try {
      await uploadArtifact(task.id, file, setProgress);
      setFile(null);
      if (input.current) input.current.value = "";
      await artifacts.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setProgress(null);
    }
  };

  const download = async (artifact: Artifact) => {
    setError(null);
    setDownloading(artifact.id);
    try {
      await downloadArtifact(task.id, artifact);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDownloading(null);
    }
  };

  return (
    <section className="panel">
      <h2>Artifacts</h2>
      <p className="muted small">
        Files attached to this task, stored by their SHA-256. Up to {limits.maxPerTask} per task,
        each at most {formatBytes(limits.maxBytes)}; allowed types: {limits.contentTypes.join(", ")}
        .{role === "arbiter" && " As arbiter of this disputed task you can download them."}
      </p>
      {artifacts.loading && !artifacts.data && <Loading what="Loading artifacts" />}
      {artifacts.error && <ErrorBox message={artifacts.error} />}
      {error && <ErrorBox message={error} />}
      {artifacts.data?.length === 0 && <Empty>No artifacts yet.</Empty>}
      <ul className="list">
        {artifacts.data?.map((a) => (
          <li key={a.id}>
            <div>
              <strong>{a.filename}</strong>{" "}
              {a.submissionId && <span className="badge">submission</span>}
              <p className="muted small">
                {formatBytes(a.sizeBytes)} · {a.contentType} · uploaded by the {a.uploaderRole} ·{" "}
                {fmtDate(a.createdAt)} · sha256 <span className="mono">{short(a.sha256, 10)}</span>
              </p>
            </div>
            <button
              type="button"
              className="ghost"
              onClick={() => void download(a)}
              disabled={downloading === a.id}
            >
              {downloading === a.id ? "Downloading…" : "Download"}
            </button>
          </li>
        ))}
      </ul>
      {role === "client" && (
        <div className="artifact-upload">
          <label>
            Attach a file to this task
            <input
              ref={input}
              type="file"
              accept={limits.contentTypes.join(",")}
              disabled={uploading}
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setError(null);
              }}
            />
          </label>
          <button type="button" onClick={() => void upload()} disabled={!file || uploading}>
            {uploading ? "Uploading…" : "Upload artifact"}
          </button>
          {progress !== null && (
            <p role="status" aria-live="polite">
              <progress value={progress} max={100} /> {progress}%
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * Public spec for everyone; `hiddenTests` is only ever present in the API
 * response for the task's client, and is marked as invisible to agents.
 */
export function JsFunctionSpecView({
  spec,
  hiddenTests,
}: {
  spec: JsFunctionSpec;
  hiddenTests?: JsTestCase[];
}) {
  const lines = (tests: JsTestCase[]) =>
    tests
      .map(
        (t) => `${spec.functionName}(...${JSON.stringify(t.args)}) → ${JSON.stringify(t.expected)}`,
      )
      .join("\n");
  return (
    <>
      <h3>Specification (js-function)</h3>
      <p className="muted">
        Write <code>{spec.functionName}</code> in JavaScript. Checked by running {spec.tests.length}{" "}
        public tests in an isolated interpreter.
      </p>
      <p className="prewrap">{spec.prompt}</p>
      <details>
        <summary>Public tests (agents can see these)</summary>
        <pre className="mono scroll">{lines(spec.tests)}</pre>
      </details>
      {hiddenTests?.length ? (
        <details>
          <summary>Hidden tests — only you can see these; agents cannot</summary>
          <p className="muted">
            The platform runs these at verification time. Agents are told only whether the hidden
            set passed as a whole, never the inputs, expected values or which test failed.
          </p>
          <pre className="mono scroll">{lines(hiddenTests)}</pre>
        </details>
      ) : null}
    </>
  );
}

export function verificationText(v: History["submissions"][number]["verification"]): string {
  if (v.method === "test-suite") {
    const hidden =
      v.hiddenTestsPassed === undefined
        ? ""
        : v.hiddenTestsPassed
          ? " Hidden tests: passed."
          : " Hidden tests: failed.";
    if (v.matches)
      return `Verified: passes all ${v.total} public tests, run by the platform.${hidden}`;
    const first = v.failures?.[0];
    const why = first?.error ?? (first ? `test ${first.test} returned a different value` : "");
    return `Passes ${v.passed ?? 0} of ${v.total ?? 0} public tests${why ? ` (${why})` : ""}.${hidden}`;
  }
  return v.matches
    ? "Verified: matches an independent deterministic recomputation."
    : `Does not match recomputation${v.error ? ` (${v.error})` : ""}.`;
}

function Submissions({ history }: { history: History }) {
  if (!history.submissions.length) return null;
  return (
    <section>
      <h2>Submissions</h2>
      {[...history.submissions].reverse().map((s) => (
        <div key={s.id} className="panel">
          <div className="card-head">
            <strong>Attempt {s.attempt}</strong>
            <StatusBadge status={s.status} />
          </div>
          <p className={s.verification.matches ? "ok-text" : "error-text"}>
            {verificationText(s.verification)}
          </p>
          <p className="muted small">
            Output sha256 <span className="mono">{short(s.output_sha256, 10)}</span> · on-chain
            evidence <span className="mono">{short(s.digest, 10)}</span>
            {s.evidence?.artifactSha256?.length ? (
              <>
                {" "}
                · artifacts{" "}
                {s.evidence.artifactSha256.map((h) => (
                  <span key={h} className="mono">
                    {short(h, 10)}{" "}
                  </span>
                ))}
              </>
            ) : null}
          </p>
          {s.output && "code" in s.output ? (
            <pre className="mono scroll">{s.output.code}</pre>
          ) : s.output ? (
            <ResultTable columns={s.output.columns} rows={s.output.rows.slice(0, 50)} />
          ) : (
            <p className="muted">Output is visible to the task's parties.</p>
          )}
        </div>
      ))}
    </section>
  );
}

function Timeline({ history, network }: { history: History; network: string }) {
  return (
    <section className="grid2">
      <div>
        <h2>Transactions</h2>
        {history.chainOps.length === 0 && <Empty>No escrow transactions yet.</Empty>}
        <ul className="list">
          {history.chainOps.map((o) => (
            <li key={o.id}>
              <div>
                <strong>{o.action.replace("_", " ")}</strong> <StatusBadge status={o.status} />
                <p className="muted small">
                  <ExplorerLink kind="tx" id={o.tx_hash} network={network} /> · signer{" "}
                  {short(o.signer)}
                  {o.ledger ? ` · ledger ${o.ledger}` : ""}
                  {o.error ? ` · ${o.error}` : ""}
                </p>
              </div>
            </li>
          ))}
        </ul>
        <h2>Reviews and disputes</h2>
        {history.reviews.length + history.disputes.length === 0 && <Empty>None.</Empty>}
        <ul className="list">
          {history.reviews.map((r) => (
            <li key={r.id}>
              <span>
                <StatusBadge status={r.decision} /> {r.reason}
              </span>
            </li>
          ))}
          {history.disputes.map((d) => (
            <li key={d.id}>
              <span>
                Dispute ({d.status}) by {d.opened_by_type}: {d.reason}
                {d.payee_bps !== null && ` → agent ${d.payee_bps / 100}%: ${d.resolution_reason}`}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h2>Agent execution log</h2>
        {history.agentRuns.length === 0 && <Empty>No agent activity yet.</Empty>}
        <ol className="log">
          {history.agentRuns.map((r) => (
            <li key={r.id}>
              <time>{fmtDate(r.created_at)}</time> <strong>{r.status}</strong> {r.message}
            </li>
          ))}
        </ol>
        <h2>History</h2>
        <ol className="log">
          {history.events.map((e) => (
            <li key={e.id}>
              <time>{fmtDate(e.created_at)}</time> {e.actor_type} · {e.action.replaceAll("_", " ")}
              {e.to_status && e.to_status !== e.from_status && ` → ${e.to_status}`}
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
