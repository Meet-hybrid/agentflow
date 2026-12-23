import type {
  Artifact,
  DisputeCaseSubmission,
  DisputeCaseView,
  DisputeEvidenceLink,
  JsTestCase,
  TaskSpec,
  TeamDetail,
  TeamMemberView,
  TeamRole,
  TeamSummary,
} from "@agentflow/shared";

export type {
  Artifact,
  DisputeCaseSubmission,
  DisputeCaseView,
  DisputeEvidenceLink,
  TeamDetail,
  TeamMemberView,
  TeamRole,
  TeamSummary,
};

/** Fetch wrapper for the AgentFlow API. */
const BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? "http://127.0.0.1:8787";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

let token: string | null = null;
export const setToken = (t: string | null) => {
  token = t;
};

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, "NETWORK", `cannot reach the AgentFlow API at ${BASE}`);
  }
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new ApiError(
      res.status,
      json.error?.code ?? "HTTP",
      json.error?.message ?? res.statusText,
      json.error?.details,
    );
  }
  if (method !== "GET" && typeof window !== "undefined")
    window.dispatchEvent(new Event("agentflow:changed"));
  return json as T;
}

export interface Task {
  id: string;
  onchainId: string;
  title: string;
  description: string;
  acceptanceCriteria: string;
  taskType: string;
  spec?: TaskSpec;
  /** js-function hidden tests; the API only returns these to the client. */
  hiddenTests?: JsTestCase[];
  specSha256: string;
  status: string;
  reward: { asset: string; assetContract: string; amount: string; baseUnits: string };
  deadline: string;
  constraints: { maxDurationSeconds: number };
  client: { id: string; address: string };
  teamId?: string | null;
  assignedAgent: { id: string; name: string; payoutAddress: string } | null;
  rejections: number;
  reviewWindowSeconds: number | null;
  submittedAt: string | null;
  isPrivate?: boolean;
  latestRevision?: number | null;
  revisionCount?: number;
  escrow: { contractId: string; network: string };
  createdAt: string;
  updatedAt: string;
}

export interface ChainOp {
  id: string;
  taskId: string;
  action: string;
  status: "prepared" | "submitted" | "confirmed" | "failed" | "expired" | "superseded";
  signer: string;
  txHash: string;
  xdr?: string;
  expiresAt: string;
  error: string | null;
}

export interface ArtifactLimits {
  maxBytes: number;
  maxPerTask: number;
  contentTypes: string[];
}

export interface AppConfig {
  network: string;
  rpcUrl: string;
  escrowContractId: string;
  arbiter: string;
  assets: { code: string; contractId: string; decimals: number }[];
  artifacts: ArtifactLimits;
}

// ----- Artifacts --------------------------------------------------------------

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** A clear, pre-upload error for a file the API would reject, or null. */
export function validateArtifactFile(
  file: { name: string; size: number; type: string },
  limits: ArtifactLimits,
): string | null {
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > limits.maxBytes) {
    return `${file.name} is ${formatBytes(file.size)}; artifacts are limited to ${formatBytes(limits.maxBytes)}.`;
  }
  if (!limits.contentTypes.includes(file.type)) {
    return `${file.name} has type ${file.type || "unknown"}; allowed types: ${limits.contentTypes.join(", ")}.`;
  }
  return null;
}

export function artifactFilenameFromDisposition(
  disposition: string | null,
  fallback: string,
): string {
  const encoded = disposition?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      // fall through to the plain filename
    }
  }
  return disposition?.match(/filename="([^"]+)"/)?.[1] ?? fallback;
}

export function listArtifacts(taskId: string): Promise<Artifact[]> {
  return api<Artifact[]>("GET", `/tasks/${taskId}/artifacts`);
}

/**
 * Uploads raw file bytes with progress. XMLHttpRequest is used because fetch
 * cannot report upload progress; the SHA-256 is computed locally and sent so
 * the API can reject any corruption in transit.
 */
export async function uploadArtifact(
  taskId: string,
  file: File,
  onProgress: (percent: number) => void,
): Promise<Artifact> {
  let sha256: string | undefined;
  try {
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    sha256 = undefined; // the API computes the hash itself regardless
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${BASE}/tasks/${taskId}/artifacts`);
    if (token) xhr.setRequestHeader("authorization", `Bearer ${token}`);
    xhr.setRequestHeader("content-type", file.type);
    xhr.setRequestHeader("x-artifact-filename", encodeURIComponent(file.name));
    if (sha256) xhr.setRequestHeader("x-artifact-sha256", sha256);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let json: { error?: { code?: string; message?: string; details?: unknown } } = {};
      try {
        json = xhr.responseText ? JSON.parse(xhr.responseText) : {};
      } catch {
        // handled by the status check below
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100);
        resolve(json as Artifact);
      } else {
        reject(
          new ApiError(
            xhr.status,
            json.error?.code ?? "HTTP",
            json.error?.message ?? `upload failed (${xhr.status})`,
            json.error?.details,
          ),
        );
      }
    };
    xhr.onerror = () =>
      reject(new ApiError(0, "NETWORK", `cannot reach the AgentFlow API at ${BASE}`));
    xhr.send(file);
  });
}

/** Downloads through fetch so the session token is sent; saves via a blob URL. */
export async function downloadArtifact(taskId: string, artifact: Artifact): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/tasks/${taskId}/artifacts/${artifact.id}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  } catch {
    throw new ApiError(0, "NETWORK", `cannot reach the AgentFlow API at ${BASE}`);
  }
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string };
    };
    throw new ApiError(
      res.status,
      json.error?.code ?? "HTTP",
      json.error?.message ?? `download failed (${res.status})`,
    );
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = artifactFilenameFromDisposition(
    res.headers.get("content-disposition"),
    artifact.filename,
  );
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface TaskTemplate {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string;
  taskType: string;
  spec: TaskSpec;
  reward: { asset: string; amount: string };
  deadlineLengthSeconds: number;
  variables: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ChainOpPage {
  items: ChainOp[];
  nextCursor: string | null;
}

export function listChainOps(taskId?: string, status?: string[]): Promise<ChainOpPage> {
  const params = new URLSearchParams();
  if (taskId) params.set("taskId", taskId);
  if (status?.length) params.set("status", status.join(","));
  params.set("limit", "100");
  return api<ChainOpPage>("GET", `/chain-ops?${params.toString()}`);
}

export interface TaskReview {
  id: string;
  rating: number;
  feedback: string;
  reply?: string;
  replyAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskMessage {
  id: string;
  authorRole: "client" | "agent" | "arbiter";
  authorName: string;
  body: string;
  createdAt: string;
}

export interface TaskMessagePage {
  items: TaskMessage[];
  nextCursor: string | null;
}

export interface AgentReputation {
  ratingCount: number;
  averageRating: number;
  distribution: Record<string, number>;
  reviews: TaskReview[];
  nextCursor: string | null;
}

export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

export function parseSseFrames(buffer: string): { frames: SseFrame[]; remainder: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const remainder = blocks.pop() ?? "";
  const frames: SseFrame[] = [];
  for (const block of blocks) {
    if (!block || block.startsWith(":")) continue;
    let id: string | undefined;
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (data.length) frames.push({ id, event, data: data.join("\n") });
  }
  return { frames, remainder };
}

export async function openTaskStream(
  taskId: string,
  handlers: { onEvent(event: SseFrame): void; onError(error: Error): void },
  lastEventId?: string,
): Promise<() => void> {
  const controller = new AbortController();
  void (async () => {
    try {
      const res = await fetch(`${BASE}/tasks/${taskId}/events`, {
        headers: {
          accept: "text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
        },
        signal: controller.signal,
      });
      if (!res.ok) throw new ApiError(res.status, "HTTP", `stream failed (${res.status})`);
      if (!res.body) throw new ApiError(0, "NETWORK", "stream has no response body");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) throw new ApiError(0, "NETWORK", "task stream closed");
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseFrames(buffer);
        buffer = parsed.remainder;
        for (const frame of parsed.frames) handlers.onEvent(frame);
      }
    } catch (e) {
      if (!controller.signal.aborted) handlers.onError(e as Error);
    }
  })();
  return () => controller.abort();
}

export function getTaskReview(taskId: string): Promise<TaskReview | null> {
  return api<TaskReview | null>("GET", `/tasks/${taskId}/review`);
}
export function createTaskReview(
  taskId: string,
  rating: number,
  feedback: string,
): Promise<TaskReview> {
  return api<TaskReview>("POST", `/tasks/${taskId}/review`, { rating, feedback });
}
export function editTaskReview(
  taskId: string,
  rating: number,
  feedback: string,
): Promise<TaskReview> {
  return api<TaskReview>("PATCH", `/tasks/${taskId}/review`, { rating, feedback });
}
export function replyTaskReview(taskId: string, reply: string): Promise<TaskReview> {
  return api<TaskReview>("POST", `/tasks/${taskId}/review/reply`, { reply });
}
export function listTaskMessages(taskId: string, cursor?: number): Promise<TaskMessagePage> {
  const params = new URLSearchParams({ limit: "50" });
  if (cursor) params.set("cursor", String(cursor));
  return api<TaskMessagePage>("GET", `/tasks/${taskId}/messages?${params.toString()}`);
}
export function postTaskMessage(taskId: string, body: string): Promise<TaskMessage> {
  return api<TaskMessage>("POST", `/tasks/${taskId}/messages`, { body });
}
export function getAgentReputation(agentId: string, cursor?: string): Promise<AgentReputation> {
  const params = new URLSearchParams({ limit: "10" });
  if (cursor) params.set("cursor", cursor);
  return api<AgentReputation>("GET", `/agents/${agentId}/reviews?${params.toString()}`);
}

export interface TaskInvitation {
  id: string;
  taskId: string;
  agentAddress: string;
  status: "pending" | "accepted" | "declined" | "revoked";
  createdAt: string;
  updatedAt: string;
}

export function listTaskInvitations(taskId: string): Promise<TaskInvitation[]> {
  return api<TaskInvitation[]>("GET", `/tasks/${taskId}/invitations`);
}

export function createTaskInvitations(
  taskId: string,
  addresses: string[],
): Promise<TaskInvitation[]> {
  return api<TaskInvitation[]>("POST", `/tasks/${taskId}/invitations`, { addresses });
}

export function acceptTaskInvitation(taskId: string, inviteId: string): Promise<TaskInvitation> {
  return api<TaskInvitation>("POST", `/tasks/${taskId}/invitations/${inviteId}/accept`);
}

export function declineTaskInvitation(taskId: string, inviteId: string): Promise<TaskInvitation> {
  return api<TaskInvitation>("POST", `/tasks/${taskId}/invitations/${inviteId}/decline`);
}

export function revokeTaskInvitation(taskId: string, inviteId: string): Promise<TaskInvitation> {
  return api<TaskInvitation>("POST", `/tasks/${taskId}/invitations/${inviteId}/revoke`);
}

export function updateTaskPrivacy(taskId: string, isPrivate: boolean): Promise<Task> {
  return api<Task>("PATCH", `/tasks/${taskId}/privacy`, { isPrivate });
}

export interface SubmissionRevision {
  id: string;
  task_id: string;
  agent_id: string;
  attempt: number;
  revision: number;
  run_id?: string | null;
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
    passed?: number;
    total?: number;
    hiddenTestsPassed?: boolean;
    failures?: { test: number; error?: string; actual?: unknown; expected?: unknown }[];
  };
  created_at: string;
}

export function listSubmissionRevisions(taskId: string): Promise<SubmissionRevision[]> {
  return api<SubmissionRevision[]>("GET", `/tasks/${taskId}/submissions`);
}

export function getSubmissionRevision(
  taskId: string,
  revision: number,
): Promise<SubmissionRevision> {
  return api<SubmissionRevision>("GET", `/tasks/${taskId}/submissions/${revision}`);
}

export function getDisputeCase(taskId: string): Promise<DisputeCaseView> {
  return api<DisputeCaseView>("GET", `/tasks/${taskId}/dispute-case`);
}

export function saveDisputeCase(
  taskId: string,
  body: DisputeCaseSubmission,
): Promise<DisputeCaseView> {
  return api<DisputeCaseView>("PUT", `/tasks/${taskId}/dispute-case`, body);
}

export interface TeamAgent {
  id: string;
  name: string;
  description: string;
  payout_address: string;
  status: string;
  team_id: string | null;
  operator: string;
  created_at: string;
}

export function listTeams(): Promise<TeamSummary[]> {
  return api<TeamSummary[]>("GET", "/teams");
}

export function createTeam(body: { name: string; description?: string }): Promise<TeamDetail> {
  return api<TeamDetail>("POST", "/teams", body);
}

export function getTeam(teamId: string): Promise<TeamDetail> {
  return api<TeamDetail>("GET", `/teams/${teamId}`);
}

export function updateTeam(
  teamId: string,
  body: { name?: string; description?: string },
): Promise<TeamDetail> {
  return api<TeamDetail>("PATCH", `/teams/${teamId}`, body);
}

export function deleteTeam(teamId: string): Promise<{ deleted: boolean }> {
  return api<{ deleted: boolean }>("DELETE", `/teams/${teamId}`);
}

export function addTeamMember(
  teamId: string,
  body: { address: string; role: TeamRole },
): Promise<TeamMemberView[]> {
  return api<TeamMemberView[]>("POST", `/teams/${teamId}/members`, body);
}

export function acceptTeamMembership(teamId: string): Promise<TeamDetail> {
  return api<TeamDetail>("POST", `/teams/${teamId}/accept`, {});
}

export function updateTeamMemberRole(
  teamId: string,
  userId: string,
  role: TeamRole,
): Promise<TeamMemberView[]> {
  return api<TeamMemberView[]>("PATCH", `/teams/${teamId}/members/${userId}`, { role });
}

export function removeTeamMember(teamId: string, userId: string): Promise<{ removed: boolean }> {
  return api<{ removed: boolean }>("DELETE", `/teams/${teamId}/members/${userId}`);
}

export function leaveTeam(teamId: string): Promise<{ removed: boolean }> {
  return api<{ removed: boolean }>("DELETE", `/teams/${teamId}/members/me`);
}

export function transferTeamOwnership(
  teamId: string,
  body: { userId?: string; address?: string },
): Promise<TeamDetail> {
  return api<TeamDetail>("POST", `/teams/${teamId}/transfer`, body);
}

export function listTeamTasks(teamId: string): Promise<Task[]> {
  return api<Task[]>("GET", `/teams/${teamId}/tasks`);
}

export function listTeamAgents(teamId: string): Promise<TeamAgent[]> {
  return api<TeamAgent[]>("GET", `/teams/${teamId}/agents`);
}

export interface RubricCriterion {
  id: string;
  title: string;
  description: string;
  maxScore: number;
  position: number;
}

export interface RubricReviewSummary {
  taskId: string;
  minReviewers: number;
  isComplete: boolean;
  overallMeanScore: number | null;
  criteria: RubricCriterion[];
  reviews: Array<{
    id: string;
    reviewerAddress: string;
    status: "pending" | "completed";
    meanScore: number | null;
    completedAt: string | null;
    scores: Array<{ criterionId: string; score: number; comment: string }>;
  }>;
}

export function getTaskRubric(taskId: string): Promise<RubricReviewSummary> {
  return api<RubricReviewSummary>("GET", `/tasks/${taskId}/rubric`);
}

export function assignRubricReviewer(
  taskId: string,
  reviewerAddress: string,
): Promise<{ id: string; reviewerAddress: string; status: string }> {
  return api("POST", `/tasks/${taskId}/rubric/reviewers`, { reviewerAddress });
}

export function submitRubricScores(
  taskId: string,
  scores: Array<{ criterionId: string; score: number; comment?: string }>,
): Promise<{ reviewId: string; meanScore: number; reviewComplete: boolean }> {
  return api("POST", `/tasks/${taskId}/rubric/scores`, { scores });
}

export interface FeeSponsor {
  id: string;
  sponsorAddress: string;
  label: string;
  budgetStroops: string;
  spentStroops: string;
  remainingStroops: string;
  maxFeePerTxStroops: string;
  active: boolean;
  createdAt: string;
}

export interface FeeLedgerEntry {
  id: string;
  sponsorId: string;
  taskId: string | null;
  chainOpId: string | null;
  beneficiaryAddress: string;
  txHash: string;
  feeStroops: string;
  createdAt: string;
}

export function listFeeSponsors(): Promise<{ sponsors: FeeSponsor[] }> {
  return api("GET", "/sponsors");
}

export function createFeeSponsor(body: {
  sponsorAddress: string;
  label?: string;
  budgetStroops: string;
  maxFeePerTxStroops?: string;
}): Promise<FeeSponsor> {
  return api("POST", "/sponsors", body);
}

export function listSponsorLedger(sponsorId: string): Promise<{ entries: FeeLedgerEntry[] }> {
  return api("GET", `/sponsors/${sponsorId}/ledger`);
}
