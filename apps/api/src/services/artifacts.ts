/**
 * Content-addressed file artifacts for tasks and submissions.
 *
 * Bytes are stored once in a local directory (`ARTIFACT_DIR`) in a file named
 * by their SHA-256; the `artifacts` table holds the per-task metadata. The
 * API always computes the hash itself and rejects an upload whose provided
 * hash (`x-artifact-sha256`) disagrees.
 *
 * Uploads are validated (role, size, content type, hash, per-task count)
 * before anything is written, and the file write + metadata insert happen
 * under the task row lock and a per-hash advisory lock. If the insert fails,
 * a file this upload created is removed again unless another artifact row
 * already references the same bytes — a rejected upload leaves neither a
 * file nor a row behind.
 */
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { type Artifact, DEFAULT_ARTIFACT_CONTENT_TYPES } from "@agentflow/shared";
import type { Principal } from "../auth.ts";
import type { Config } from "../config.ts";
import { type Db, withTx } from "../db/pool.ts";
import {
  ApiError,
  badRequest,
  conflict,
  forbidden,
  notFound,
  payloadTooLarge,
  unsupportedMediaType,
} from "../errors.ts";
import { getTask, lockTask, roleOn, type TaskRow } from "./tasks.ts";

interface ArtifactRow {
  id: string;
  task_id: string;
  submission_id: string | null;
  uploader_role: "client" | "agent";
  uploader_user_id: string | null;
  uploader_agent_id: string | null;
  filename: string;
  sha256: string;
  size_bytes: string;
  content_type: string;
  created_at: Date;
}

export function artifactView(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    taskId: row.task_id,
    submissionId: row.submission_id,
    uploaderRole: row.uploader_role,
    uploaderId: (row.uploader_user_id ?? row.uploader_agent_id) as string,
    filename: row.filename,
    sha256: row.sha256,
    sizeBytes: Number(row.size_bytes),
    contentType: row.content_type,
    createdAt: row.created_at.toISOString(),
  };
}

/** Content type without parameters, lower-cased; null if absent. */
export function normalizeContentType(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  const type = raw?.split(";")[0]?.trim().toLowerCase();
  return type ? type : null;
}

/**
 * A display/download filename safe to store and to put in a header: basename
 * only, no controls or quotes, length-capped. The stored file itself is
 * named by hash, so this never touches the filesystem path.
 */
export function sanitizeFilename(raw: string | string[] | undefined, sha256: string): string {
  let name = Array.isArray(raw) ? raw[0] : raw;
  if (name) {
    try {
      name = decodeURIComponent(name);
    } catch {
      // Not percent-encoded; use it as sent.
    }
    name = basename(name.replaceAll("\\", "/"))
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping controls is the point
      .replace(/[\u0000-\u001f\u007f"]/g, "")
      .trim()
      .slice(0, 200);
  }
  return name || `artifact-${sha256.slice(0, 12)}`;
}

/**
 * The content type a download is served with. Only known-inert types are
 * served as themselves; anything else (e.g. an operator allowlisted HTML or
 * SVG) is downgraded so a download can never become active content.
 */
export function safeDownloadContentType(contentType: string): string {
  return (DEFAULT_ARTIFACT_CONTENT_TYPES as readonly string[]).includes(contentType)
    ? contentType
    : "application/octet-stream";
}

export function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replaceAll('"', "_") || "artifact";
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function artifactPath(config: Config, sha256: string): string {
  // sha256 is validated hex (computed here, checked in the schema), so this
  // join cannot escape ARTIFACT_DIR.
  return join(config.ARTIFACT_DIR, sha256);
}

/** Who may see artifact metadata/bytes: the parties, plus the arbiter of a disputed task. */
function canAccess(config: Config, task: TaskRow, who: Principal): boolean {
  const role = roleOn(config, task, who);
  return (
    role === "client" || role === "agent" || (role === "arbiter" && task.status === "disputed")
  );
}

export interface ArtifactUpload {
  body: Buffer;
  contentType: string | string[] | undefined;
  filename: string | string[] | undefined;
  /** Optional client-computed hash, checked against the API's own. */
  providedSha256: string | string[] | undefined;
}

export async function uploadArtifact(
  db: Db,
  config: Config,
  who: Principal,
  taskId: string,
  upload: ArtifactUpload,
): Promise<Artifact> {
  const { body } = upload;
  if (body.length === 0) throw badRequest("artifact body is empty");
  if (body.length > config.ARTIFACT_MAX_BYTES) {
    throw payloadTooLarge(`artifacts are limited to ${config.ARTIFACT_MAX_BYTES} bytes`);
  }
  const contentType = normalizeContentType(upload.contentType);
  if (!contentType || !config.ARTIFACT_ALLOWED_CONTENT_TYPES.includes(contentType)) {
    throw unsupportedMediaType(
      `content type ${contentType ?? "(none)"} is not allowed; allowed: ${config.ARTIFACT_ALLOWED_CONTENT_TYPES.join(", ")}`,
    );
  }
  const sha256 = createHash("sha256").update(body).digest("hex");
  const provided = Array.isArray(upload.providedSha256)
    ? upload.providedSha256[0]
    : upload.providedSha256;
  if (provided !== undefined && provided.trim().toLowerCase() !== sha256) {
    throw new ApiError(400, "HASH_MISMATCH", "x-artifact-sha256 does not match the uploaded bytes");
  }
  const filename = sanitizeFilename(upload.filename, sha256);

  const client = await db.connect();
  let createdFile = false;
  try {
    await client.query("begin");
    const task = await lockTask(client, taskId);
    const role = roleOn(config, task, who);
    if (role !== "client" && role !== "agent") {
      // Drafts are private to their client; do not confirm one exists.
      if (task.status === "draft") throw notFound("task");
      throw forbidden("only the task client or its assigned agent can upload artifacts");
    }
    // Serialize uploads of identical bytes so deduplication and the
    // failure cleanup below cannot race another upload of the same file.
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 116))", [sha256]);
    const { rows: counted } = await client.query<{ count: number }>(
      "select count(*)::int as count from artifacts where task_id = $1",
      [taskId],
    );
    if ((counted[0]?.count ?? 0) >= config.ARTIFACT_MAX_PER_TASK) {
      throw conflict(
        "ARTIFACT_LIMIT",
        `a task may carry at most ${config.ARTIFACT_MAX_PER_TASK} artifacts`,
      );
    }
    createdFile = await storeBytes(config, sha256, body);
    const { rows } = await client.query<ArtifactRow>(
      `insert into artifacts (task_id, uploader_role, uploader_user_id, uploader_agent_id,
         filename, sha256, size_bytes, content_type)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
      [
        taskId,
        role,
        role === "client" ? who.id : null,
        role === "agent" ? who.id : null,
        filename,
        sha256,
        body.length,
        contentType,
      ],
    );
    await client.query("commit");
    return artifactView(rows[0] as ArtifactRow);
  } catch (e) {
    await client.query("rollback").catch(() => {});
    if (createdFile) {
      // The metadata insert (or commit) failed: do not leave the new file
      // behind unless another row already references these bytes.
      await removeIfUnreferenced(db, config, sha256).catch(() => {});
    }
    throw e;
  } finally {
    client.release();
  }
}

/** Writes `body` to its content-addressed name; false if already stored. */
async function storeBytes(config: Config, sha256: string, body: Buffer): Promise<boolean> {
  await mkdir(config.ARTIFACT_DIR, { recursive: true });
  const finalPath = artifactPath(config, sha256);
  try {
    const existing = await stat(finalPath);
    if (existing.size !== body.length) {
      throw new Error(`artifact store is corrupt: ${sha256} has the wrong size`);
    }
    return false; // equal bytes are stored once
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const tmpPath = join(config.ARTIFACT_DIR, `.tmp-${sha256}-${randomBytes(8).toString("hex")}`);
  try {
    const handle = await open(tmpPath, "wx");
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, finalPath);
  } catch (e) {
    await unlink(tmpPath).catch(() => {});
    throw e;
  }
  return true;
}

async function removeIfUnreferenced(db: Db, config: Config, sha256: string): Promise<void> {
  await withTx(db, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 116))", [sha256]);
    const { rows } = await tx.query("select 1 from artifacts where sha256 = $1 limit 1", [sha256]);
    if (!rows[0]) await unlink(artifactPath(config, sha256)).catch(() => {});
  });
}

export async function listArtifacts(
  db: Db,
  config: Config,
  who: Principal,
  taskId: string,
): Promise<Artifact[]> {
  const task = await getTask(db, taskId);
  // Unauthorized callers learn nothing, not even that artifacts exist.
  if (!canAccess(config, task, who)) throw notFound("artifact");
  const { rows } = await db.query<ArtifactRow>(
    "select * from artifacts where task_id = $1 order by created_at, id",
    [taskId],
  );
  return rows.map(artifactView);
}

export async function artifactForDownload(
  db: Db,
  config: Config,
  who: Principal,
  taskId: string,
  artifactId: string,
): Promise<{ artifact: Artifact; filePath: string }> {
  const task = await getTask(db, taskId);
  if (!canAccess(config, task, who)) throw notFound("artifact");
  const { rows } = await db.query<ArtifactRow>(
    "select * from artifacts where task_id = $1 and id = $2",
    [taskId, artifactId],
  );
  const row = rows[0];
  if (!row) throw notFound("artifact");
  const filePath = artifactPath(config, row.sha256);
  try {
    await access(filePath);
  } catch {
    throw new Error(`artifact file for ${row.sha256} is missing from the store`);
  }
  return { artifact: artifactView(row), filePath };
}
