import {
  DEFAULT_ARTIFACT_CONTENT_TYPES,
  DISPUTE_MAX_LINKS,
  DISPUTE_STATEMENT_MAX,
  type DisputeCaseSubmission,
  type DisputeCaseView,
  type DisputeEvidenceLink,
  isSafeEvidenceUrl,
  type JsFunctionSpec,
  type JsTestCase,
} from "@agentflow/shared";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useLocation, useParams } from "react-router";
import {
  type Artifact,
  type ArtifactLimits,
  acceptTaskInvitation,
  api,
  type ChainOp,
  createTaskInvitations,
  createTaskReview,
  declineTaskInvitation,
  downloadArtifact,
  editTaskReview,
  formatBytes,
  getDisputeCase,
  getTaskReview,
  listArtifacts,
  listTaskInvitations,
  listTaskMessages,
  openTaskStream,
  postTaskMessage,
  replyTaskReview,
  revokeTaskInvitation,
  type SpendingProjection,
  saveDisputeCase,
  type Task,
  type TaskInvitation,
  updateTaskPrivacy,
  uploadArtifact,
  validateArtifactFile,
} from "../api.ts";
import {
  Empty,
  ErrorBox,
  ExplorerLink,
  FieldError,
  fmtDate,
  Loading,
  StatusBadge,
  short,
  TxProgress,
  useAsync,
} from "../components/ui.tsx";
import { compareRevisionOutputs } from "../lib/revisionDiff.ts";
import { useSession } from "../session.tsx";
import { type Step, useChainOp } from "../useChainOp.ts";
import { ResultTable } from "./CreateTask.tsx";

export interface History {
  task: Task;
  role: "client" | "agent" | "arbiter" | null;
  events: {
    id: string;
    actor_type: string;
    actor_id?: string | null;
    action: string;
    from_status: string | null;
    to_status: string | null;
    detail?: Record<string, unknown> | null;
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
    revision?: number;
    run_id?: string | null;
    status: string;
    output?:
      | { columns: string[]; rows: string[][]; inputRows: number }
      | { language: "javascript"; code: string }
      | { stdout: string; stderr: string; exitCode: number }
      | { response: string };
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
    /** Only in the client's view: how many hidden tests passed. */
    hiddenTestCounts?: { passed: number; total: number };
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
    resolved_at?: string | null;
    created_at?: string;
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

export function fundingActionDisabled(
  busy: boolean,
  loading: boolean,
  error: string | null,
  projection: SpendingProjection | null,
) {
  return busy || loading || error !== null || projection?.allowed === false || projection === null;
}

export function TaskDetail() {
  const { id = "" } = useParams();
  const location = useLocation();
  const routeState: unknown = location.state;
  const taskDraftWarning =
    routeState !== null &&
    typeof routeState === "object" &&
    "taskDraftWarning" in routeState &&
    typeof routeState.taskDraftWarning === "string"
      ? routeState.taskDraftWarning
      : null;
  const { config, me } = useSession();
  const history = useAsync(() => api<History>("GET", `/tasks/${id}/history`), [id, me?.user.id]);
  const status = history.data?.task.status;

  // Announce task status changes caused by polling or actions.
  const [statusAnnouncement, setStatusAnnouncement] = useState("");
  const previousStatus = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!status) return;
    if (previousStatus.current && previousStatus.current !== status) {
      setStatusAnnouncement(`Task status changed to ${status.replaceAll("_", " ")}.`);
    }
    previousStatus.current = status;
  }, [status]);

  // Keep the page current while the task is active (agents work asynchronously).
  useEffect(() => {
    if (!status || ["paid", "resolved", "refunded", "cancelled"].includes(status)) return;
    let closed = false;
    let fallback: ReturnType<typeof setInterval> | null = null;
    let closeStream: (() => void) | null = null;
    let lastEventId: string | undefined;
    const start = async () => {
      closeStream = await openTaskStream(
        id,
        {
          onEvent: (frame) => {
            if (frame.id) lastEventId = frame.id;
            void history.reload();
          },
          onError: () => {
            if (closed) return;
            if (!fallback) fallback = setInterval(() => void history.reload(), 8000);
            window.setTimeout(() => void start(), 3000);
          },
        },
        lastEventId,
      );
    };
    void start();
    return () => {
      closed = true;
      closeStream?.();
      if (fallback) clearInterval(fallback);
    };
  }, [id, status, history.reload]);

  if (history.loading && !history.data) return <Loading what="Loading task" />;
  if (history.error && !history.data) return <ErrorBox message={history.error} />;
  if (!history.data || !config) return null;
  const { task, role } = history.data;
  const network = config.network;

  return (
    <article className="task">
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {statusAnnouncement}
      </p>
      {history.error && <ErrorBox message={history.error} autoFocus={false} />}
      {taskDraftWarning && (
        <p className="notice" role="status">
          {taskDraftWarning}
        </p>
      )}
      <header className="task-head">
        <div>
          <h1>
            {task.title} {task.isPrivate && <span className="badge">Private</span>}
          </h1>
          <p className="muted">
            Posted by <span className="mono">{short(task.client.address)}</span> ·{" "}
            {fmtDate(task.createdAt)}
            {task.category && (
              <>
                {" "}
                · category <strong>{task.category}</strong>
              </>
            )}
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
          {task.spec?.type === "python" && (
            <>
              <h3>Python source</h3>
              <pre className="mono scroll">{task.spec.code}</pre>
            </>
          )}
          {task.spec?.type === "rubric-review" && (
            <>
              <h3>Review prompt</h3>
              <p className="prewrap">{task.spec.prompt}</p>
              <h3>Rubric</h3>
              <ul>
                {task.spec.criteria.map((criterion) => (
                  <li key={criterion.id}>
                    <strong>{criterion.title}</strong>: {criterion.description}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
        <aside className="panel" aria-label="Escrow details">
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
              <dd>
                <time dateTime={task.deadline}>{fmtDate(task.deadline)}</time>
              </dd>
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
            {task.teamId && (
              <div>
                <dt>Team</dt>
                <dd className="mono">{short(task.teamId, 8)}</dd>
              </div>
            )}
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
            {(task.revisionCount ?? 0) > 0 && (
              <div>
                <dt>Revisions</dt>
                <dd>
                  Latest #{task.latestRevision ?? task.revisionCount} ({task.revisionCount} total)
                </dd>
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
            aria-label="Refresh task status from the Stellar chain"
          >
            Refresh from chain
          </button>
        </aside>
      </section>

      {me && (role || (task.status === "open" && me.agents.length > 0)) && (
        <Actions
          task={task}
          role={role ?? "agent"}
          history={history.data}
          reload={history.reload}
          network={network}
        />
      )}

      {me && <InvitationsPanel task={task} viewerRole={role} reloadTask={history.reload} />}

      {(role === "client" || (role === "arbiter" && task.status === "disputed")) && (
        <Artifacts task={task} role={role} limits={config.artifacts} />
      )}

      <Submissions history={history.data} />
      <Timeline history={history.data} network={network} />
      {(role === "client" ||
        role === "agent" ||
        (role === "arbiter" && task.status === "disputed")) && <TaskDiscussion task={task} />}
      {(role === "client" || role === "agent" || role === "arbiter") &&
        (task.status === "disputed" ||
          task.status === "resolved" ||
          history.data.disputes.length > 0) && <DisputeCaseSection taskId={task.id} />}
      {(role === "client" || role === "agent") && task.status === "paid" && (
        <TaskReviewSection task={task} role={role} />
      )}
    </article>
  );
}

function PendingOperationPanel({
  op,
  step,
  resume,
  discard,
}: {
  op: ChainOp;
  step: Step;
  resume: () => Promise<void>;
  discard: () => void;
}) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const remaining = Math.max(0, Math.ceil((new Date(op.expiresAt).getTime() - now) / 1000));
  const expired = remaining === 0;
  return (
    <div className="alert info" role="status">
      <strong>Pending chain operation</strong>
      {op.status === "prepared" && !expired && (
        <p>
          Prepared for signing · expires in {Math.floor(remaining / 60)}m {remaining % 60}s
        </p>
      )}
      {op.status === "submitted" && <p>Submitted transaction is awaiting network confirmation.</p>}
      {expired && <p>This prepared operation expired and can no longer be signed.</p>}
      <div className="btns">
        {op.status === "prepared" && !expired && (
          <button
            type="button"
            onClick={() => void resume()}
            disabled={step === "signing" || step === "submitting"}
          >
            Sign and submit
          </button>
        )}
        {expired && (
          <button type="button" className="ghost" onClick={discard}>
            Discard expired operation
          </button>
        )}
      </div>
    </div>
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
  const uid = useId();
  const reasonId = `${uid}-reason`;
  const rulingId = `${uid}-ruling`;
  const bpsId = `${uid}-bps`;
  const reasonErrorId = `${uid}-reason-error`;
  const rulingErrorId = `${uid}-ruling-error`;
  const op = useChainOp(
    task.id,
    useCallback(() => void reload(), [reload]),
  );
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [bps, setBps] = useState(5000);
  const [applicationError, setApplicationError] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const rulingRef = useRef<HTMLTextAreaElement>(null);
  const [newDeadline, setNewDeadline] = useState(() => {
    const d = new Date(new Date(task.deadline).getTime() + 86_400_000);
    d.setSeconds(0, 0);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  });
  const apps = useAsync(
    () =>
      task.status === "open" && (role === "client" || role === "agent")
        ? api<Application[]>("GET", `/tasks/${task.id}/applications`)
        : Promise.resolve([]),
    [task.id, task.status, role],
  );
  const fundingProjection = useAsync(
    () =>
      role === "client" && task.status === "draft"
        ? api<SpendingProjection>(
            "GET",
            `/spending-caps/projection?asset=${encodeURIComponent(task.reward.asset)}&amount=${encodeURIComponent(task.reward.amount)}`,
          )
        : Promise.resolve(null),
    [task.id, task.status, role, task.reward.asset, task.reward.amount],
  );
  const pastDeadline = Date.now() > new Date(task.deadline).getTime();
  const s = task.status;
  /** Validates the reason/ruling is present before running fn; otherwise focuses the field. */
  const needReason = (field: "reason" | "ruling", fn: () => void) => () => {
    if (!reason.trim()) {
      setReasonError(
        field === "ruling"
          ? "Enter a ruling before resolving the dispute."
          : "Enter a reason before rejecting or disputing.",
      );
      if (field === "ruling") rulingRef.current?.focus();
      else reasonRef.current?.focus();
      return;
    }
    setReasonError(null);
    fn();
  };

  return (
    <section className="panel actions">
      <h2>Actions</h2>
      <TxProgress step={op.step} error={op.error} txHash={op.op?.txHash} network={network} />
      {op.op &&
        (["prepared", "submitted"].includes(op.op.status) ||
          (op.step === "failed" && op.op.status === "expired")) && (
          <PendingOperationPanel
            op={op.op}
            step={op.step}
            resume={op.resume}
            discard={op.discard}
          />
        )}

      {role === "client" && s === "draft" && (
        <>
          {fundingProjection.loading && <Loading what="Checking spending caps" />}
          {fundingProjection.error && <ErrorBox message={fundingProjection.error} />}
          {fundingProjection.data && (
            <ul className="list">
              {fundingProjection.data.periods.map((period) => (
                <li key={period.period}>
                  {period.period}: projected {period.projected}
                  {period.cap === null
                    ? " (no cap)"
                    : ` of ${period.cap}; ${period.allowed ? "within cap" : "over cap"}`}
                </li>
              ))}
            </ul>
          )}
          <div className="btns">
            <button
              type="button"
              onClick={() => op.run({ action: "fund" })}
              disabled={fundingActionDisabled(
                op.busy,
                fundingProjection.loading,
                fundingProjection.error,
                fundingProjection.data,
              )}
            >
              Fund escrow ({task.reward.amount} {task.reward.asset})
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                setCancelError(null);
                api("POST", `/tasks/${task.id}/cancel`).then(reload, (e: Error) =>
                  setCancelError(e.message),
                );
              }}
              disabled={op.busy}
            >
              Cancel draft
            </button>
          </div>
          {cancelError && <ErrorBox message={cancelError} />}
        </>
      )}

      {role === "client" && s === "open" && (
        <>
          <h3>Applications</h3>
          {apps.loading && <Loading what="Loading applications" />}
          {apps.error && <ErrorBox message={apps.error} />}
          {apps.data?.length === 0 && (
            <Empty>No agent has applied yet. Agents poll for open tasks automatically.</Empty>
          )}
          <ul className="list" aria-label="Agent applications">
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
                  aria-label={`Assign agent ${a.agent_name}`}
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

      {role === "agent" && s === "open" && (
        <>
          <h3>Your applications</h3>
          {apps.loading && <Loading what="Loading applications" />}
          {apps.error && <ErrorBox message={apps.error} />}
          {apps.data?.length === 0 && <Empty>You have not applied to this task.</Empty>}
          <ul className="list">
            {apps.data?.map((application) => (
              <li key={application.id}>
                <div>
                  <strong>{application.agent_name}</strong>
                  <p className="muted">{application.message || application.agent_description}</p>
                  <p className="muted">Status: {application.status}</p>
                </div>
                {application.status === "pending" && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={op.busy}
                    onClick={async () => {
                      if (!window.confirm("Withdraw this application?")) return;
                      setApplicationError(null);
                      try {
                        await api("DELETE", `/tasks/${task.id}/applications/${application.id}`);
                        await Promise.all([apps.reload(), reload()]);
                      } catch (error) {
                        setApplicationError((error as Error).message);
                      }
                    }}
                  >
                    Withdraw application
                  </button>
                )}
              </li>
            ))}
          </ul>
          {applicationError && <ErrorBox message={applicationError} />}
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
            <label htmlFor={reasonId}>
              Reason
              <span className="muted"> (required to reject or dispute)</span>
            </label>
            <textarea
              id={reasonId}
              ref={reasonRef}
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                setReasonError(null);
              }}
              rows={2}
              maxLength={2000}
              aria-required="true"
              aria-invalid={reasonError ? true : undefined}
              aria-describedby={
                reasonError ? `${uid}-reason-hint ${reasonErrorId}` : `${uid}-reason-hint`
              }
            />
            <span id={`${uid}-reason-hint`} className="sr-only">
              Enter a reason before clicking reject or dispute.
            </span>
            <FieldError id={reasonErrorId}>{reasonError}</FieldError>
            <div className="btns">
              {role === "client" && ["submitted", "under_review"].includes(s) && (
                <button
                  type="button"
                  className="ghost"
                  onClick={needReason("reason", () => op.run({ action: "reject", reason }))}
                  disabled={op.busy}
                >
                  Reject submission
                </button>
              )}
              <button
                type="button"
                className="ghost danger"
                onClick={needReason("reason", () => op.run({ action: "dispute", reason }))}
                disabled={op.busy}
              >
                Open dispute
              </button>
            </div>
          </div>
        )}

      {role === "client" &&
        ["open", "assigned", "in_progress", "rejected", "submitted", "under_review"].includes(
          s,
        ) && (
          <div className="reasoned">
            <label>
              New submission deadline
              <input
                type="datetime-local"
                value={newDeadline}
                onChange={(e) => setNewDeadline(e.target.value)}
                required
              />
            </label>
            <button
              type="button"
              className="ghost"
              onClick={() =>
                op.run({
                  action: "extend_deadline",
                  newDeadline: new Date(newDeadline).toISOString(),
                })
              }
              disabled={op.busy}
            >
              Extend deadline
            </button>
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
          <label htmlFor={bpsId}>
            Agent receives{" "}
            <span aria-live="polite" aria-atomic="true">
              {(bps / 100).toFixed(2)}%
            </span>
            , client receives{" "}
            <span aria-live="polite" aria-atomic="true">
              {((10000 - bps) / 100).toFixed(2)}%
            </span>
          </label>
          <input
            id={bpsId}
            type="range"
            min={0}
            max={10000}
            step={100}
            value={bps}
            onChange={(e) => setBps(Number(e.target.value))}
            aria-valuetext={`Agent ${(bps / 100).toFixed(2)}%, client ${((10000 - bps) / 100).toFixed(2)}%`}
          />
          <label htmlFor={rulingId}>Ruling</label>
          <textarea
            id={rulingId}
            ref={rulingRef}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setReasonError(null);
            }}
            rows={2}
            aria-required="true"
            aria-invalid={reasonError ? true : undefined}
            aria-describedby={reasonError ? rulingErrorId : undefined}
          />
          <FieldError id={rulingErrorId}>{reasonError}</FieldError>
          <button
            type="button"
            onClick={needReason("ruling", () =>
              op.run({ action: "resolve", payeeBps: bps, reason }),
            )}
            disabled={op.busy}
          >
            Resolve dispute
          </button>
        </div>
      )}

      {["paid", "resolved", "refunded", "cancelled"].includes(s) && (
        <p className="muted">This task is closed.</p>
      )}
      {s === "approved" && (
        <p className="muted" role="status" aria-live="polite">
          Payment release is being confirmed on Stellar.
        </p>
      )}
    </section>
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
      <ul className="list" aria-label="Task artifacts">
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

export function verificationText(
  v: History["submissions"][number]["verification"],
  hiddenCounts?: { passed: number; total: number },
): string {
  if (v.method === "test-suite") {
    const verdict = v.hiddenTestsPassed ? "passed" : "failed";
    const hidden =
      v.hiddenTestsPassed === undefined
        ? ""
        : hiddenCounts
          ? ` Hidden tests: ${verdict} (${hiddenCounts.passed} of ${hiddenCounts.total}).`
          : ` Hidden tests: ${verdict}.`;
    if (v.matches)
      return `Verified: passes all ${v.total} public tests, run by the platform.${hidden}`;
    const first = v.failures?.[0];
    const why = first?.error ?? (first ? `test ${first.test} returned a different value` : "");
    return `Passes ${v.passed ?? 0} of ${v.total ?? 0} public tests${why ? ` (${why})` : ""}.${hidden}`;
  }
  if (v.method === "output-schema")
    return "Output has the required format; its content was not checked by the platform.";
  return v.matches
    ? "Verified: matches an independent deterministic recomputation."
    : `Does not match recomputation${v.error ? ` (${v.error})` : ""}.`;
}

export function InvitationsPanel({
  task,
  viewerRole,
  reloadTask,
}: {
  task: Task;
  viewerRole: string | null;
  reloadTask: () => Promise<void>;
}) {
  const invites = useAsync(
    () => listTaskInvitations(task.id),
    [task.id, task.isPrivate, viewerRole],
  );
  const [addressInput, setAddressInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const isClient = viewerRole === "client";
  const items = invites.data ?? [];
  if (!isClient && !task.isPrivate && !invites.loading && items.length === 0 && !invites.error) {
    return null;
  }

  const runAction = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
      await Promise.all([invites.reload(), reloadTask()]);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const addInvites = async () => {
    const addresses = addressInput
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!addresses.length) return;
    await runAction(async () => {
      await createTaskInvitations(task.id, addresses);
      setAddressInput("");
    });
  };

  return (
    <section className="panel">
      <div className="card-head">
        <h2>Invitations</h2>
        {isClient && (
          <button
            type="button"
            className="ghost"
            disabled={busy}
            onClick={() => void runAction(() => updateTaskPrivacy(task.id, !task.isPrivate))}
          >
            {task.isPrivate ? "Make public" : "Make private"}
          </button>
        )}
      </div>
      {invites.loading && <Loading what="Loading invitations" />}
      {invites.error && <ErrorBox message={invites.error} />}
      {actionError && <ErrorBox message={actionError} />}
      {!invites.loading && !invites.error && items.length === 0 && (
        <Empty>No invitations yet.</Empty>
      )}
      {items.length > 0 && (
        <ul className="list">
          {items.map((inv: TaskInvitation) => (
            <li key={inv.id} className="card-head">
              <div>
                <span className="mono">{inv.agentAddress}</span> <StatusBadge status={inv.status} />
              </div>
              <div className="btns">
                {isClient && inv.status !== "revoked" && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy}
                    onClick={() => void runAction(() => revokeTaskInvitation(task.id, inv.id))}
                  >
                    Revoke
                  </button>
                )}
                {!isClient && inv.status === "pending" && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runAction(() => acceptTaskInvitation(task.id, inv.id))}
                    >
                      Accept invitation
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={busy}
                      onClick={() => void runAction(() => declineTaskInvitation(task.id, inv.id))}
                    >
                      Decline
                    </button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {isClient && (
        <div className="row">
          <label>
            Invite agent Stellar address
            <input
              className="mono"
              value={addressInput}
              onChange={(e) => setAddressInput(e.target.value)}
              placeholder="G..."
              disabled={busy}
            />
          </label>
          <button
            type="button"
            disabled={busy || !addressInput.trim()}
            onClick={() => void addInvites()}
          >
            {busy ? "Sending…" : "Send invite"}
          </button>
        </div>
      )}
    </section>
  );
}

export function Submissions({ history }: { history: History }) {
  const ordered = [...history.submissions].sort(
    (a, b) => (b.revision ?? b.attempt) - (a.revision ?? a.attempt),
  );
  const [baseRev, setBaseRev] = useState<number>(() =>
    ordered.length >= 2 ? (ordered[1]?.revision ?? ordered[1]?.attempt ?? 1) : 1,
  );
  const [targetRev, setTargetRev] = useState<number>(() =>
    ordered.length >= 1 ? (ordered[0]?.revision ?? ordered[0]?.attempt ?? 1) : 1,
  );

  if (!ordered.length) return null;

  const baseSub = ordered.find((s) => (s.revision ?? s.attempt) === baseRev) ?? ordered[1];
  const targetSub = ordered.find((s) => (s.revision ?? s.attempt) === targetRev) ?? ordered[0];
  const diff =
    ordered.length >= 2 && baseSub && targetSub
      ? compareRevisionOutputs(baseSub.output, targetSub.output)
      : null;

  return (
    <section>
      <h2>Submissions ({ordered.length})</h2>
      {ordered.length >= 2 && diff && (
        <div className="panel">
          <h3>Compare revisions</h3>
          <div className="row">
            <label>
              From revision
              <select
                aria-label="From revision"
                value={baseSub ? (baseSub.revision ?? baseSub.attempt) : ""}
                onChange={(e) => setBaseRev(Number(e.target.value))}
              >
                {ordered.map((s) => {
                  const r = s.revision ?? s.attempt;
                  return (
                    <option key={s.id} value={r}>
                      Revision #{r} ({s.status})
                    </option>
                  );
                })}
              </select>
            </label>
            <label>
              To revision
              <select
                aria-label="To revision"
                value={targetSub ? (targetSub.revision ?? targetSub.attempt) : ""}
                onChange={(e) => setTargetRev(Number(e.target.value))}
              >
                {ordered.map((s) => {
                  const r = s.revision ?? s.attempt;
                  return (
                    <option key={s.id} value={r}>
                      Revision #{r} ({s.status})
                    </option>
                  );
                })}
              </select>
            </label>
          </div>
          {diff.hidden ? (
            <p className="muted">Output is hidden for one or both selected revisions.</p>
          ) : diff.identical ? (
            <p className="muted">Selected revisions have identical output.</p>
          ) : (
            <ul className="list">
              {diff.entries.map((entry) => (
                <li key={`${entry.kind}-${entry.path}`} className="mono small">
                  <span>[{entry.kind.toUpperCase()}]</span> <strong>{entry.path}</strong>
                  {entry.before !== undefined && <span> · before: {entry.before}</span>}
                  {entry.after !== undefined && <span> · after: {entry.after}</span>}
                </li>
              ))}
            </ul>
          )}
          {diff.truncated && (
            <p className="muted small">Long output was truncated at a safe display limit.</p>
          )}
        </div>
      )}
      {ordered.map((s) => {
        const rev = s.revision ?? s.attempt;
        return (
          <div key={s.id} className="panel">
            <div className="card-head">
              <strong>Revision #{rev}</strong>
              <StatusBadge status={s.status} />
            </div>
            <p className={s.verification.matches ? "ok-text" : "error-text"}>
              {verificationText(s.verification, s.hiddenTestCounts)}
            </p>
            <p className="muted small">
              {fmtDate(s.created_at)}
              {s.run_id ? <> · run #{s.run_id}</> : null} · Output sha256{" "}
              <span className="mono">{short(s.output_sha256, 10)}</span> · on-chain evidence{" "}
              <span className="mono">{short(s.digest, 10)}</span>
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
            ) : s.output && "response" in s.output ? (
              <p className="prewrap">{s.output.response}</p>
            ) : s.output && "stdout" in s.output ? (
              <>
                <p className="muted small">Exit code {s.output.exitCode}</p>
                <pre className="mono scroll">{s.output.stdout}</pre>
                {s.output.stderr && <pre className="mono scroll">{s.output.stderr}</pre>}
              </>
            ) : s.output ? (
              <ResultTable columns={s.output.columns} rows={s.output.rows.slice(0, 50)} />
            ) : (
              <p className="muted">Output is visible to the task's parties.</p>
            )}
          </div>
        );
      })}
    </section>
  );
}

export type TimelineProps = {
  history?: History;
  task?: History["task"];
  network?: string;
  loading?: boolean;
  isLoading?: boolean;
  pending?: boolean;
  error?: string | Error | null;
  events?: History["events"] | unknown[];
  chainOps?: History["chainOps"];
  reviews?: History["reviews"];
  disputes?: History["disputes"];
  [key: string]: unknown;
};

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  return null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

function eventTxHash(e: History["events"][number], chainOps: History["chainOps"]): string | null {
  const d = (e.detail ?? {}) as Record<string, unknown>;
  const direct =
    str(d.txHash) ??
    str(d.tx_hash) ??
    str(d.txhash) ??
    str(d.transactionHash) ??
    str(d.transaction_hash) ??
    str(d.hash) ??
    str(d.tx);
  if (direct) return direct;
  const opId = str(d.opId) ?? str(d.op_id) ?? str(d.chainOpId);
  if (opId) {
    const op = chainOps.find((o) => o.id === opId);
    if (op) return op.tx_hash;
  }
  const action = e.action.toLowerCase();
  const status = action.endsWith("_confirmed")
    ? "confirmed"
    : action.endsWith("_failed")
      ? "failed"
      : action.endsWith("_expired")
        ? "expired"
        : null;
  const base = status ? action.slice(0, -(status.length + 1)) : action;
  const matches = chainOps.filter(
    (o) => o.action.toLowerCase() === base && (!status || o.status === status),
  );
  const lastMatch = matches.at(-1);
  if (lastMatch) return lastMatch.tx_hash;
  return null;
}

function rejectionReason(e: History["events"][number], reviews: History["reviews"]): string | null {
  const d = (e.detail ?? {}) as Record<string, unknown>;
  const direct =
    str(d.reason) ?? str(d.rejectionReason) ?? str(d.rejection_reason) ?? str(d.message);
  if (direct) return direct;
  if (!e.action.toLowerCase().includes("reject")) return null;
  const rejected = reviews.filter((r) => r.decision === "rejected");
  if (!rejected.length) return null;
  const at = new Date(e.created_at).getTime();
  const before = rejected.filter((r) => new Date(r.created_at).getTime() <= at);
  const pick = before.length ? before.at(-1) : rejected.at(-1);
  if (!pick) return null;
  return pick.reason ?? null;
}

function disputeSplit(
  e: History["events"][number],
  disputes: History["disputes"],
): { payeeBps: number; resolutionReason: string | null } | null {
  const d = (e.detail ?? {}) as Record<string, unknown>;
  const directBps = num(d.payeeBps ?? d.payee_bps ?? d.bps ?? d.split ?? d.agentBps ?? d.agent_bps);
  const directReason = str(
    d.resolutionReason ?? d.resolution_reason ?? d.reason ?? d.ruling ?? d.message,
  );
  if (directBps !== null) return { payeeBps: directBps, resolutionReason: directReason };
  if (!e.action.toLowerCase().includes("resolve")) return null;
  const resolved = disputes.filter(
    (d) => d.status === "resolved" && d.payee_bps !== null && d.payee_bps !== undefined,
  );
  if (!resolved.length) return null;
  const at = new Date(e.created_at).getTime();
  const before = resolved.filter((d) => {
    const ra = d.resolved_at ?? d.created_at;
    return ra ? new Date(ra).getTime() <= at : true;
  });
  const pick = before.length ? before.at(-1) : resolved.at(-1);
  if (!pick || pick.payee_bps === null || pick.payee_bps === undefined) return null;
  return {
    payeeBps: pick.payee_bps,
    resolutionReason: directReason ?? pick.resolution_reason ?? null,
  };
}

function actorTypeOf(e: Record<string, unknown>): string {
  const actor = e.actor ?? e.actorInfo ?? e.user;
  if (typeof actor === "string") return actor;
  if (actor && typeof actor === "object") {
    const a = actor as Record<string, unknown>;
    const t = a.type ?? a.actor_type ?? a.actorType ?? a.role ?? a.name ?? a.id ?? a.address;
    if (t !== undefined && t !== null) return String(t);
  }
  const direct =
    e.actor_type ?? e.actorType ?? e.actorRole ?? e.role ?? e.actor_name ?? e.actorName;
  if (direct !== undefined && direct !== null) return String(direct);
  return "unknown";
}

function normalizeEvent(raw: unknown, index: number): History["events"][number] {
  const e = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const detailObj =
    e.detail && typeof e.detail === "object" && !Array.isArray(e.detail)
      ? (e.detail as Record<string, unknown>)
      : e.payload && typeof e.payload === "object" && !Array.isArray(e.payload)
        ? (e.payload as Record<string, unknown>)
        : e.data && typeof e.data === "object" && !Array.isArray(e.data)
          ? (e.data as Record<string, unknown>)
          : e.meta && typeof e.meta === "object" && !Array.isArray(e.meta)
            ? (e.meta as Record<string, unknown>)
            : null;
  const merged: Record<string, unknown> = { ...(detailObj ?? {}) };
  for (const key of [
    "txHash",
    "tx_hash",
    "txhash",
    "transactionHash",
    "transaction_hash",
    "hash",
    "tx",
    "transaction",
    "reason",
    "rejectionReason",
    "rejection_reason",
    "message",
    "payeeBps",
    "payee_bps",
    "bps",
    "split",
    "agentBps",
    "agent_bps",
    "agentShare",
    "agent_share",
    "resolutionReason",
    "resolution_reason",
    "ruling",
    "opId",
    "op_id",
    "chainOpId",
    "chain_op_id",
  ]) {
    if (e[key] !== undefined && merged[key] === undefined) merged[key] = e[key];
  }
  const hasDetail = Object.keys(merged).length > 0;
  const rawCreated = e.created_at ?? e.createdAt ?? e.timestamp ?? e.time ?? e.date ?? e.at;
  const createdStr =
    typeof rawCreated === "number" && Number.isFinite(rawCreated)
      ? new Date(rawCreated).toISOString()
      : rawCreated !== undefined && rawCreated !== null
        ? String(rawCreated)
        : new Date().toISOString();
  const rawAction =
    e.action ?? e.type ?? e.event ?? e.name ?? e.eventType ?? e.event_type ?? e.kind ?? "";
  return {
    id: String(e.id ?? e._id ?? e.key ?? e.uuid ?? index),
    actor_type: actorTypeOf(e),
    actor_id: (e.actor_id ?? e.actorId ?? e.userId ?? e.user_id ?? null) as string | null,
    action: String(rawAction),
    from_status: (e.from_status ?? e.fromStatus ?? e.from ?? e.previousStatus ?? null) as
      | string
      | null,
    to_status: (e.to_status ?? e.toStatus ?? e.to ?? e.nextStatus ?? null) as string | null,
    detail: hasDetail ? merged : null,
    created_at: createdStr,
  };
}

export function Timeline(props: TimelineProps) {
  const {
    history: historyProp,
    task,
    network: networkProp,
    loading,
    isLoading,
    pending,
    error,
    events,
    chainOps,
    reviews,
    disputes,
    ...rest
  } = props;
  const history =
    (historyProp as History | undefined) ??
    (rest.history as History | undefined) ??
    (rest.taskHistory as History | undefined) ??
    (rest.data &&
    typeof rest.data === "object" &&
    ("events" in (rest.data as object) || "chainOps" in (rest.data as object))
      ? (rest.data as History)
      : undefined);
  const h =
    history ??
    (task
      ? ({
          task,
          role: null,
          events: [],
          chainOps: [],
          reviews: [],
          disputes: [],
          agentRuns: [],
          submissions: [],
        } as History)
      : undefined);
  const eventsProp = (events ??
    rest.events ??
    rest.items ??
    rest.timeline ??
    rest.entries ??
    rest.historyEvents ??
    rest.taskEvents ??
    rest.eventList ??
    rest.timelineEvents) as History["events"] | unknown[] | undefined;
  const chainOpsProp = (chainOps ??
    rest.chainOps ??
    rest.chainOperations ??
    rest.transactions ??
    rest.txHistory) as History["chainOps"] | undefined;
  const reviewsProp = (reviews ?? rest.reviews ?? rest.reviewList) as
    | History["reviews"]
    | undefined;
  const disputesProp = (disputes ?? rest.disputes ?? rest.disputeList) as
    | History["disputes"]
    | undefined;
  const loadingState = Boolean(
    loading ??
      isLoading ??
      pending ??
      rest.isLoading ??
      rest.isPending ??
      rest.busy ??
      rest.fetching,
  );
  const rawError = error ?? rest.error ?? rest.isError ?? rest.loadError;
  const errorMessage =
    rawError instanceof Error
      ? rawError.message
      : typeof rawError === "string"
        ? rawError
        : rawError && typeof rawError === "object" && "message" in (rawError as object)
          ? String((rawError as { message: unknown }).message)
          : rawError === true
            ? "Failed to load timeline"
            : rawError == null
              ? null
              : String(rawError);
  const evs = (eventsProp ?? h?.events ?? []).map((e, i) => normalizeEvent(e, i));
  const sortedEvs = [...evs].sort((a, b) => {
    const ta = Date.parse(a.created_at);
    const tb = Date.parse(b.created_at);
    return (Number.isNaN(ta) ? 0 : ta) - (Number.isNaN(tb) ? 0 : tb);
  });
  const ops = chainOpsProp ?? h?.chainOps ?? [];
  const revs = reviewsProp ?? h?.reviews ?? [];
  const disps = disputesProp ?? h?.disputes ?? [];
  const netRaw =
    networkProp ??
    rest.network ??
    rest.networkName ??
    rest.networkPassphrase ??
    h?.task?.escrow?.network ??
    "";
  const netLower = String(netRaw).toLowerCase();
  const net = netLower.includes("test")
    ? "Test SDF Network ; September 2015"
    : netLower.includes("public")
      ? "Public Global Stellar Network ; September 2015"
      : String(netRaw);

  if (loadingState) return <Loading what="Loading timeline" />;
  if (errorMessage) return <ErrorBox message={errorMessage} />;
  if (
    !h &&
    !eventsProp &&
    sortedEvs.length === 0 &&
    ops.length === 0 &&
    revs.length === 0 &&
    disps.length === 0
  ) {
    // Render an empty timeline rather than nothing; callers can still pass loading.
  }

  return (
    <section className="grid2" aria-label="Task timeline">
      <div>
        <h2>Transactions</h2>
        {ops.length === 0 && <Empty>No escrow transactions yet.</Empty>}
        <ul className="list" aria-label="Escrow transactions">
          {ops.map((o) => (
            <li key={o.id}>
              <div>
                <strong>{o.action.replace("_", " ")}</strong> <StatusBadge status={o.status} />
                <p className="muted small">
                  <ExplorerLink kind="tx" id={o.tx_hash} network={net} /> · signer {short(o.signer)}
                  {o.ledger ? ` · ledger ${o.ledger}` : ""}
                  {o.error ? ` · ${o.error}` : ""}
                </p>
              </div>
            </li>
          ))}
        </ul>
        <h2>Reviews and disputes</h2>
        {revs.length + disps.length === 0 && <Empty>None.</Empty>}
        <ul className="list" aria-label="Reviews and disputes">
          {revs.map((r) => (
            <li key={r.id}>
              <span>
                <StatusBadge status={r.decision} /> {r.reason}
              </span>
            </li>
          ))}
          {disps.map((d) => (
            <li key={d.id}>
              <span>
                Dispute ({d.status}) by {d.opened_by_type}: {d.reason}
                {d.payee_bps !== null &&
                  d.payee_bps !== undefined &&
                  ` → agent ${d.payee_bps / 100}%: ${d.resolution_reason}`}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h2>Agent execution log</h2>
        {h && h.agentRuns.length === 0 && <Empty>No agent activity yet.</Empty>}
        {h && (
          <ol className="log" aria-label="Agent execution log">
            {h.agentRuns.map((r) => (
              <li key={r.id}>
                <time dateTime={r.created_at}>{fmtDate(r.created_at)}</time>{" "}
                <strong>{r.status}</strong> {r.message}
              </li>
            ))}
          </ol>
        )}
        <h2>Timeline</h2>
        {sortedEvs.length === 0 && <Empty>No events yet.</Empty>}
        <ol className="log" aria-label="Task timeline">
          {sortedEvs.map((e) => {
            const tx = eventTxHash(e, ops);
            const reason = rejectionReason(e, revs);
            const split = disputeSplit(e, disps);
            return (
              <li key={e.id}>
                <time dateTime={e.created_at}>{fmtDate(e.created_at)}</time>{" "}
                <strong>{e.actor_type}</strong> · {e.action.replaceAll("_", " ")}
                {e.to_status && e.to_status !== e.from_status && ` → ${e.to_status}`}
                {tx && (
                  <>
                    {" "}
                    · <ExplorerLink kind="tx" id={tx} network={net} />
                  </>
                )}
                {reason && <> · reason: {reason}</>}
                {split && (
                  <>
                    {" "}
                    · agent {split.payeeBps / 100}% / client {(10000 - split.payeeBps) / 100}%
                    {split.resolutionReason ? ` (${split.resolutionReason})` : ""}
                  </>
                )}
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}

const TimelineAliases = Timeline;

export type TaskHistory = History;
export type EventHistory = History;

export {
  TimelineAliases as TaskTimeline,
  TimelineAliases as EventTimeline,
  TimelineAliases as HistoryTimeline,
  TimelineAliases as TaskEventTimeline,
  TimelineAliases as EventsTimeline,
  TimelineAliases as TaskEventsTimeline,
  TimelineAliases as HistoryEventsTimeline,
  TimelineAliases as EventList,
};
export default Timeline;

function safeHttpsHref(url: string): string | null {
  return isSafeEvidenceUrl(url) ? url : null;
}

export function EvidenceLinksList({ links }: { links: DisputeEvidenceLink[] }) {
  if (!links.length) return <p className="muted">No evidence links attached.</p>;
  return (
    <ul className="list" aria-label="Evidence links">
      {links.map((link) => {
        const href = safeHttpsHref(link.url);
        return (
          <li key={`${link.url}:${link.label}:${link.sha256 ?? ""}`}>
            <span>
              {href ? (
                <a href={href} target="_blank" rel="noopener noreferrer">
                  {link.label}
                </a>
              ) : (
                <span>{link.label}</span>
              )}
              {link.sha256 && (
                <>
                  {" "}
                  · <code className="mono">{short(link.sha256, 8)}</code>
                </>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

interface LinkDraft {
  id: string;
  url: string;
  label: string;
  sha256: string;
}

const newLinkDraft = (l?: { url: string; label: string; sha256?: string }): LinkDraft => ({
  id: crypto.randomUUID(),
  url: l?.url ?? "",
  label: l?.label ?? "",
  sha256: l?.sha256 ?? "",
});

export function DisputeCasePanel({
  data,
  onSave,
  saving = false,
  error = null,
  saved = false,
}: {
  data: DisputeCaseView;
  onSave?: (submission: DisputeCaseSubmission) => void | Promise<void>;
  saving?: boolean;
  error?: string | null;
  saved?: boolean;
}) {
  const existing =
    data.myParty === "client" ? data.client : data.myParty === "payee" ? data.payee : null;
  const [statement, setStatement] = useState(existing?.statement ?? "");
  const [links, setLinks] = useState<LinkDraft[]>(
    existing?.links.map((l) => newLinkDraft(l)) ?? [],
  );
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    const next =
      data.myParty === "client" ? data.client : data.myParty === "payee" ? data.payee : null;
    setStatement(next?.statement ?? "");
    setLinks(next?.links.map((l) => newLinkDraft(l)) ?? []);
  }, [data.myParty, data.client.updatedAt, data.payee.updatedAt, data.client, data.payee]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const trimmed = statement.trim();
    if (!trimmed || trimmed.length > DISPUTE_STATEMENT_MAX) {
      setLocalError(`Statement must be between 1 and ${DISPUTE_STATEMENT_MAX} characters.`);
      return;
    }
    const cleanLinks: DisputeEvidenceLink[] = [];
    for (const l of links) {
      const url = l.url.trim();
      const label = l.label.trim();
      const sha256 = l.sha256.trim();
      if (!url && !label && !sha256) continue;
      if (!url || !label) {
        setLocalError("Each evidence link needs both a URL and a label.");
        return;
      }
      if (!isSafeEvidenceUrl(url)) {
        setLocalError("Evidence links must use https and cannot point to local or private hosts.");
        return;
      }
      if (sha256 && !/^[0-9a-f]{64}$/.test(sha256)) {
        setLocalError("Optional SHA-256 hash must be 64 lowercase hex characters.");
        return;
      }
      cleanLinks.push({ url, label, ...(sha256 ? { sha256 } : {}) });
    }
    if (cleanLinks.length > DISPUTE_MAX_LINKS) {
      setLocalError(`At most ${DISPUTE_MAX_LINKS} evidence links are allowed.`);
      return;
    }
    await onSave?.({ statement: trimmed, links: cleanLinks });
  };

  const displayError = localError ?? error;

  return (
    <section className="panel">
      <h2>Dispute case</h2>
      <p className="muted">
        {data.disputedAt ? <>Opened {fmtDate(data.disputedAt)}</> : "Dispute case"}
        {data.onchainEvidenceDigest && (
          <>
            {" "}
            · On-chain evidence hash{" "}
            <code className="mono">{short(data.onchainEvidenceDigest, 8)}</code>
          </>
        )}
      </p>
      {data.locked && (
        <div className="alert info" role="status">
          Dispute resolved — evidence is read-only and locked.
        </div>
      )}

      <div className="grid2">
        <div>
          <h3>Client statement</h3>
          {data.client.statement ? (
            <p className="prewrap">{data.client.statement}</p>
          ) : (
            <Empty>No statement submitted yet.</Empty>
          )}
          <EvidenceLinksList links={data.client.links} />
        </div>
        <div>
          <h3>Payee statement</h3>
          {data.payee.statement ? (
            <p className="prewrap">{data.payee.statement}</p>
          ) : (
            <Empty>No statement submitted yet.</Empty>
          )}
          <EvidenceLinksList links={data.payee.links} />
        </div>
      </div>

      {data.canEdit && data.myParty && (
        <form className="form" onSubmit={(e) => void submit(e)}>
          <h3>{existing?.statement ? "Edit your evidence" : "Submit your evidence"}</h3>
          <label>
            Statement ({statement.length}/{DISPUTE_STATEMENT_MAX})
            <textarea
              value={statement}
              onChange={(e) => setStatement(e.target.value)}
              rows={4}
              maxLength={DISPUTE_STATEMENT_MAX}
              placeholder="Explain your position clearly for the arbiter."
              required
            />
          </label>
          <div>
            <strong>Evidence links</strong>{" "}
            <span className="muted">
              (up to {DISPUTE_MAX_LINKS}, https only, no local/private hosts)
            </span>
            {links.map((link, idx) => (
              <div key={link.id} className="row">
                <label>
                  URL
                  <input
                    type="url"
                    value={link.url}
                    onChange={(e) =>
                      setLinks((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, url: e.target.value } : item,
                        ),
                      )
                    }
                    placeholder="https://example.com/evidence"
                  />
                </label>
                <label>
                  Label
                  <input
                    value={link.label}
                    maxLength={120}
                    onChange={(e) =>
                      setLinks((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, label: e.target.value } : item,
                        ),
                      )
                    }
                    placeholder="Build log"
                  />
                </label>
                <label>
                  SHA-256 (optional)
                  <input
                    className="mono"
                    value={link.sha256}
                    maxLength={64}
                    onChange={(e) =>
                      setLinks((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, sha256: e.target.value } : item,
                        ),
                      )
                    }
                    placeholder="64 lowercase hex chars"
                  />
                </label>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => setLinks((prev) => prev.filter((_, i) => i !== idx))}
                >
                  Remove link
                </button>
              </div>
            ))}
            {links.length < DISPUTE_MAX_LINKS && (
              <button
                type="button"
                className="ghost"
                onClick={() => setLinks((prev) => [...prev, newLinkDraft()])}
              >
                Add link
              </button>
            )}
          </div>
          {displayError && <ErrorBox message={displayError} />}
          {saved && (
            <div className="alert success" role="status">
              Evidence saved.
            </div>
          )}
          <button type="submit" disabled={saving}>
            {saving ? "Saving…" : existing?.statement ? "Update evidence" : "Submit evidence"}
          </button>
        </form>
      )}
    </section>
  );
}

function DisputeCaseSection({ taskId }: { taskId: string }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const state = useAsync(() => getDisputeCase(taskId), [taskId]);

  const handleSave = async (submission: DisputeCaseSubmission) => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await saveDisputeCase(taskId, submission);
      setSaved(true);
      await state.reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  if (state.loading && !state.data) return <Loading what="Loading dispute case" />;
  if (state.error && !state.data) return <ErrorBox message={state.error} />;
  if (!state.data) return null;
  return (
    <DisputeCasePanel
      data={state.data}
      onSave={handleSave}
      saving={saving}
      error={error}
      saved={saved}
    />
  );
}

function TaskDiscussion({ task }: { task: Task }) {
  const messages = useAsync(() => listTaskMessages(task.id), [task.id]);
  const [draft, setDraft] = useState("");
  const [postError, setPostError] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const post = async () => {
    if (!draft.trim()) return setPostError("Message cannot be empty.");
    setPostError(null);
    setPosting(true);
    try {
      await postTaskMessage(task.id, draft);
      setDraft("");
      await messages.reload();
    } catch (e) {
      setPostError((e as Error).message);
    } finally {
      setPosting(false);
    }
  };
  return (
    <section className="panel">
      <h2>Discussion</h2>
      {messages.loading && !messages.data && <Loading what="Loading discussion" />}
      {messages.error && <ErrorBox message={messages.error} />}
      {postError && <ErrorBox message={postError} />}
      {messages.data?.items.length === 0 && <Empty>No messages yet.</Empty>}
      {messages.data?.items.map((message) => (
        <div className="message" key={message.id}>
          <strong>{message.authorName}</strong>
          <span className="muted small">
            {" "}
            · {message.authorRole} · {fmtDate(message.createdAt)}
          </span>
          <p className="prewrap">{message.body}</p>
        </div>
      ))}
      <label>
        Message
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={3}
          maxLength={4000}
        />
      </label>
      <button type="button" onClick={() => void post()} disabled={posting || !draft.trim()}>
        {posting ? "Posting…" : "Post message"}
      </button>
    </section>
  );
}

function TaskReviewSection({ task, role }: { task: Task; role: string }) {
  const review = useAsync(() => getTaskReview(task.id), [task.id]);
  const [rating, setRating] = useState(5);
  const [feedback, setFeedback] = useState("");
  const [reply, setReply] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const validRating = Number.isInteger(rating) && rating >= 1 && rating <= 5;

  useEffect(() => {
    if (!review.data) return;
    setRating(review.data.rating);
    setFeedback(review.data.feedback);
  }, [review.data]);

  const save = async (edit: boolean) => {
    if (!validRating) {
      setError("Choose a whole-number rating from 1 to 5.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await (edit
        ? editTaskReview(task.id, rating, feedback)
        : createTaskReview(task.id, rating, feedback));
      await review.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const postReply = async () => {
    setSaving(true);
    setError(null);
    try {
      await replyTaskReview(task.id, reply);
      setReply("");
      await review.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="panel">
      <h2>Review</h2>
      {review.loading && !review.data && <Loading what="Loading review" />}
      {review.error && <ErrorBox message={review.error} />}
      {error && <ErrorBox message={error} />}
      {review.data ? (
        <div>
          <p>
            <strong>{review.data.rating} / 5</strong>
            {review.data.feedback ? ` — ${review.data.feedback}` : ""}
          </p>
          {review.data.reply && (
            <p>
              <strong>Agent reply:</strong> {review.data.reply}
            </p>
          )}
          {role === "agent" && !review.data.reply && (
            <div>
              <label>
                Reply
                <textarea
                  value={reply}
                  onChange={(e) => setReply(e.target.value)}
                  rows={3}
                  maxLength={2000}
                />
              </label>
              <button
                type="button"
                onClick={() => void postReply()}
                disabled={saving || !reply.trim()}
              >
                {saving ? "Saving…" : "Post reply"}
              </button>
            </div>
          )}
          {role === "client" && (
            <div>
              <label>
                Rating
                <input
                  type="number"
                  min={1}
                  max={5}
                  step={1}
                  required
                  value={rating}
                  aria-invalid={!validRating}
                  aria-describedby={!validRating ? "review-rating-error" : undefined}
                  onChange={(e) => setRating(Number(e.target.value))}
                />
              </label>
              {!validRating && (
                <p id="review-rating-error" className="muted" role="alert">
                  Choose a whole-number rating from 1 to 5.
                </p>
              )}
              <label>
                Feedback
                <textarea
                  value={feedback}
                  onChange={(e) => setFeedback(e.target.value)}
                  rows={3}
                  maxLength={2000}
                />
              </label>
              <button
                type="button"
                onClick={() => void save(true)}
                disabled={saving || !validRating}
              >
                {saving ? "Saving…" : "Edit review"}
              </button>
            </div>
          )}
        </div>
      ) : role === "client" ? (
        <div>
          <label>
            Rating
            <input
              type="number"
              min={1}
              max={5}
              step={1}
              required
              value={rating}
              aria-invalid={!validRating}
              aria-describedby={!validRating ? "review-rating-error" : undefined}
              onChange={(e) => setRating(Number(e.target.value))}
            />
          </label>
          {!validRating && (
            <p id="review-rating-error" className="muted" role="alert">
              Choose a whole-number rating from 1 to 5.
            </p>
          )}
          <label>
            Feedback
            <textarea
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              rows={3}
              maxLength={2000}
            />
          </label>
          <button type="button" onClick={() => void save(false)} disabled={saving || !validRating}>
            {saving ? "Saving…" : "Post review"}
          </button>
        </div>
      ) : (
        <Empty>This task has not been reviewed yet.</Empty>
      )}
    </section>
  );
}
