import type { Artifact, CreateTaskRequest, JsTestCase, TaskSpec } from "@agentflow/shared";

export type { Artifact };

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
  assignedAgent: { id: string; name: string; payoutAddress: string } | null;
  rejections: number;
  reviewWindowSeconds: number | null;
  submittedAt: string | null;
  escrow: { contractId: string; network: string };
  createdAt: string;
  updatedAt: string;
}

export interface ChainOp {
  id: string;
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

export function createTask(body: CreateTaskRequest): Promise<Task> {
  return api<Task>("POST", "/tasks", body);
}

/**
 * Extracts per-field error messages from an `ApiError` carrying Zod issue
 * details (`[{ path, message }]`), mapping both exact paths (e.g. `title`,
 * `spec.functionName`) and parent array paths (e.g. `spec.tests.0.args` -> `spec.tests`).
 */
export function extractFieldErrors(err: unknown): Record<string, string> {
  if (!(err instanceof ApiError) || !Array.isArray(err.details)) return {};
  const map: Record<string, string[]> = {};
  const add = (key: string, msg: string) => {
    if (!key) return;
    const list = map[key] ?? [];
    if (!list.includes(msg)) list.push(msg);
    map[key] = list;
  };
  for (const raw of err.details) {
    if (!raw || typeof raw !== "object") continue;
    const path =
      typeof (raw as { path?: unknown }).path === "string" ? (raw as { path: string }).path : "";
    const message =
      typeof (raw as { message?: unknown }).message === "string"
        ? (raw as { message: string }).message
        : "";
    if (!path || !message) continue;
    add(path, message);
    const arrayParent = path.match(/^([^.]+\.[^.]+)\.\d+/)?.[1];
    if (arrayParent) add(arrayParent, message);
  }
  return Object.fromEntries(Object.entries(map).map(([k, msgs]) => [k, msgs.join(" · ")]));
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
  createdAt: string;
  updatedAt: string;
}
