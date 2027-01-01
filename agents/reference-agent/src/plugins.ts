/**
 * External executor plugin loader and process-isolated runner.
 *
 * A plugin lives in a directory containing a `plugin.json` manifest and an
 * executable entry inside that directory. Each execution spawns a fresh child
 * process inside Bubblewrap with:
 *  - an empty environment and isolated process, network, and filesystem
 *    namespaces;
 *  - a read-only plugin directory and an isolated temporary directory;
 *  - Node's permission model (`--permission`, read-only access to the plugin
 *    directory) for Node plugins when supported by the host runtime;
 *  - its own POSIX process group (`detached: true`) so timeouts and agent
 *    shutdown terminate the plugin and any descendant processes;
 *  - bounded JSON stdin request, bounded JSON stdout reply with an explicit
 *    `protocolVersion`, and stderr reserved for plugin logs.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { hashJson } from "@agentflow/shared";
import { z } from "zod";
import type {
  Evaluation,
  EvaluationLimits,
  ExecutionResult,
  TaskExecutor,
} from "./executors/index.ts";
import { killProcessGroup, SandboxError, supportsNodePermissionModel } from "./sandbox.ts";

export const PLUGIN_PROTOCOL_VERSION = 1 as const;
export const PLUGIN_MANIFEST_FILE = "plugin.json";

export const DEFAULT_MAX_PLUGIN_INPUT_BYTES = 1 * 1024 * 1024;
export const MAX_PLUGIN_INPUT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_PLUGIN_OUTPUT_BYTES = 4 * 1024 * 1024;
export const MAX_PLUGIN_OUTPUT_BYTES = 8 * 1024 * 1024;
export const MAX_PLUGIN_TIMEOUT_MS = 600_000;
export const DEFAULT_PLUGIN_MAX_HEAP_MB = 64;
export const MAX_PLUGIN_HEAP_MB = 512;
export const MAX_PLUGIN_STDERR_BYTES = 4096;
const BWRAP_PATHS = ["/usr/bin/bwrap", "/bin/bwrap"];

const NODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts"]);

export const pluginManifestSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "must be 1-64 lowercase alphanumerics, ., _, or -"),
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "must be a semantic version like 1.0.0"),
  taskType: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be a kebab-case task type name"),
  inputFormatVersion: z.number().int().positive(),
  timeoutMs: z.number().int().positive().max(MAX_PLUGIN_TIMEOUT_MS),
  command: z.string().min(1).max(256),
  args: z.array(z.string().max(512)).max(32).optional(),
  runtime: z.enum(["node", "executable"]).optional(),
  maxInputBytes: z.number().int().positive().max(MAX_PLUGIN_INPUT_BYTES).optional(),
  maxOutputBytes: z.number().int().positive().max(MAX_PLUGIN_OUTPUT_BYTES).optional(),
  maxHeapMb: z.number().int().min(16).max(MAX_PLUGIN_HEAP_MB).optional(),
  description: z.string().min(1).max(256).optional(),
  verifiedClaim: z.string().min(1).max(256).optional(),
});

export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export interface LoadedPlugin {
  readonly manifest: PluginManifest;
  readonly dir: string;
  readonly commandPath: string;
  readonly sandboxPath: string;
  readonly runtime: "node" | "executable";
  readonly maxInputBytes: number;
  readonly maxOutputBytes: number;
  readonly maxHeapMb: number;
}

export interface PluginRequestEnvelope {
  readonly protocolVersion: typeof PLUGIN_PROTOCOL_VERSION;
  readonly taskType: string;
  readonly spec: unknown;
  readonly limits: {
    readonly timeoutMs: number;
  };
}

export class PluginManifestError extends Error {
  override name = "PluginManifestError";
}

export class PluginExecutionError extends SandboxError {
  override name = "PluginExecutionError";
}

export interface LoadPluginsOptions {
  /** Base directory for resolving relative plugin directory paths. */
  baseDir?: string;
  /** Optional hook receiving bounded stderr text emitted by a plugin. */
  onStderr?: (pluginName: string, stderr: string) => void;
}

function isInsideDir(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveRuntime(manifest: PluginManifest, commandPath: string): "node" | "executable" {
  if (manifest.runtime) return manifest.runtime;
  return NODE_EXTENSIONS.has(extname(commandPath).toLowerCase()) ? "node" : "executable";
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function findBubblewrap(): Promise<string> {
  if (process.platform !== "linux") {
    throw new PluginManifestError("external plugins require Linux with Bubblewrap isolation");
  }
  for (const path of BWRAP_PATHS) {
    try {
      await access(path, fsConstants.X_OK);
      return path;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EACCES") throw error;
    }
  }
  throw new PluginManifestError(
    "external plugins require the Bubblewrap executable at /usr/bin/bwrap or /bin/bwrap",
  );
}

/**
 * Loads and validates a single plugin directory containing `plugin.json`.
 */
export async function loadPluginFromDir(pluginDir: string): Promise<LoadedPlugin> {
  let canonicalDir: string;
  try {
    const dirStat = await stat(pluginDir);
    if (!dirStat.isDirectory()) {
      throw new PluginManifestError(`plugin path is not a directory: ${pluginDir}`);
    }
    canonicalDir = await realpath(pluginDir);
  } catch (e) {
    if (e instanceof PluginManifestError) throw e;
    throw new PluginManifestError(
      `cannot access plugin directory ${pluginDir}: ${(e as Error).message}`,
    );
  }

  const manifestPath = join(canonicalDir, PLUGIN_MANIFEST_FILE);
  let rawText: string;
  try {
    rawText = await readFile(manifestPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new PluginManifestError(`missing plugin manifest: ${manifestPath}`);
    }
    throw new PluginManifestError(
      `cannot read plugin manifest ${manifestPath}: ${(error as Error).message}`,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (e) {
    throw new PluginManifestError(
      `invalid JSON in plugin manifest ${manifestPath}: ${(e as Error).message}`,
    );
  }

  const parsed = pluginManifestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new PluginManifestError(`invalid plugin manifest ${manifestPath}: ${issues}`);
  }
  const manifest = parsed.data;

  if (manifest.inputFormatVersion !== PLUGIN_PROTOCOL_VERSION) {
    throw new PluginManifestError(
      `unsupported inputFormatVersion ${manifest.inputFormatVersion} in ${manifestPath}; ` +
        `supported version is ${PLUGIN_PROTOCOL_VERSION}`,
    );
  }

  if (isAbsolute(manifest.command)) {
    throw new PluginManifestError(
      `plugin "${manifest.name}" command must be a relative path inside the plugin directory`,
    );
  }

  const resolvedCommand = resolve(canonicalDir, manifest.command);
  if (!isInsideDir(canonicalDir, resolvedCommand)) {
    throw new PluginManifestError(`plugin "${manifest.name}" command escapes the plugin directory`);
  }

  let canonicalCommand: string;
  try {
    const cmdStat = await stat(resolvedCommand);
    if (!cmdStat.isFile()) {
      throw new PluginManifestError(
        `plugin "${manifest.name}" command is not a regular file: ${manifest.command}`,
      );
    }
    canonicalCommand = await realpath(resolvedCommand);
  } catch (e) {
    if (e instanceof PluginManifestError) throw e;
    throw new PluginManifestError(
      `plugin "${manifest.name}" command not found: ${manifest.command}`,
    );
  }

  if (!isInsideDir(canonicalDir, canonicalCommand)) {
    throw new PluginManifestError(
      `plugin "${manifest.name}" command symlink escapes the plugin directory`,
    );
  }

  const runtime = resolveRuntime(manifest, canonicalCommand);
  const sandboxPath = await findBubblewrap();
  if (runtime === "executable" && process.platform !== "win32") {
    try {
      await access(canonicalCommand, fsConstants.X_OK);
    } catch {
      throw new PluginManifestError(
        `plugin "${manifest.name}" command is not executable: ${manifest.command}`,
      );
    }
  }

  return {
    manifest,
    dir: canonicalDir,
    commandPath: canonicalCommand,
    sandboxPath,
    runtime,
    maxInputBytes: manifest.maxInputBytes ?? DEFAULT_MAX_PLUGIN_INPUT_BYTES,
    maxOutputBytes: manifest.maxOutputBytes ?? DEFAULT_MAX_PLUGIN_OUTPUT_BYTES,
    maxHeapMb: manifest.maxHeapMb ?? DEFAULT_PLUGIN_MAX_HEAP_MB,
  };
}

/**
 * Discovers and validates external plugins from the configured directories.
 *
 * Each configured path may be either a single plugin directory (containing
 * `plugin.json`) or a parent directory whose immediate subdirectories are
 * plugins. Any missing, invalid, unsupported, or duplicate manifest fails
 * fast at load time.
 */
export async function loadExternalPlugins(
  pluginDirs: readonly string[],
  opts: LoadPluginsOptions = {},
): Promise<LoadedPlugin[]> {
  const baseDir = opts.baseDir ?? process.cwd();
  const discoveredDirs: string[] = [];

  for (const rawDir of pluginDirs) {
    const resolvedDir = resolve(baseDir, rawDir);
    let dirStat: Awaited<ReturnType<typeof stat>>;
    try {
      dirStat = await stat(resolvedDir);
    } catch (e) {
      throw new PluginManifestError(
        `configured plugin directory not found: ${rawDir} (${(e as Error).message})`,
      );
    }
    if (!dirStat.isDirectory()) {
      throw new PluginManifestError(`configured plugin path is not a directory: ${rawDir}`);
    }

    if (await fileExists(join(resolvedDir, PLUGIN_MANIFEST_FILE))) {
      discoveredDirs.push(resolvedDir);
      continue;
    }

    const entries = (await readdir(resolvedDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    if (entries.length === 0) {
      throw new PluginManifestError(
        `plugin directory ${rawDir} has no ${PLUGIN_MANIFEST_FILE} and no plugin subdirectories`,
      );
    }

    for (const entry of entries) {
      discoveredDirs.push(join(resolvedDir, entry.name));
    }
  }

  const plugins: LoadedPlugin[] = [];
  const seenNames = new Set<string>();
  const seenTaskTypes = new Set<string>();

  for (const dir of discoveredDirs) {
    const loaded = await loadPluginFromDir(dir);
    if (seenNames.has(loaded.manifest.name)) {
      throw new PluginManifestError(`duplicate plugin name "${loaded.manifest.name}"`);
    }
    if (seenTaskTypes.has(loaded.manifest.taskType)) {
      throw new PluginManifestError(
        `duplicate plugin taskType "${loaded.manifest.taskType}" (plugin "${loaded.manifest.name}")`,
      );
    }
    seenNames.add(loaded.manifest.name);
    seenTaskTypes.add(loaded.manifest.taskType);
    plugins.push(loaded);
  }

  return plugins;
}

interface ParsedPluginReply {
  ok: boolean;
  output?: unknown;
  error?: string;
  summary?: string;
}

function parsePluginReply(stdout: string, pluginName: string): ParsedPluginReply {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new PluginExecutionError(
      "invalid_output",
      `plugin "${pluginName}" returned invalid JSON`,
    );
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PluginExecutionError(
      "invalid_output",
      `plugin "${pluginName}" reply must be a JSON object`,
    );
  }

  const obj = raw as Record<string, unknown>;
  if (obj.protocolVersion !== PLUGIN_PROTOCOL_VERSION) {
    throw new PluginExecutionError(
      "invalid_output",
      `plugin "${pluginName}" protocolVersion mismatch: expected ${PLUGIN_PROTOCOL_VERSION}, got ${String(obj.protocolVersion)}`,
    );
  }

  if (typeof obj.ok !== "boolean") {
    throw new PluginExecutionError(
      "invalid_output",
      `plugin "${pluginName}" reply is missing boolean "ok"`,
    );
  }

  if (obj.ok) {
    if (!Object.hasOwn(obj, "output") || obj.output === undefined) {
      throw new PluginExecutionError(
        "invalid_output",
        `plugin "${pluginName}" ok reply is missing "output"`,
      );
    }
    if (obj.summary !== undefined && typeof obj.summary !== "string") {
      throw new PluginExecutionError(
        "invalid_output",
        `plugin "${pluginName}" reply "summary" must be a string when present`,
      );
    }
    return {
      ok: true,
      output: obj.output,
      summary: obj.summary as string | undefined,
    };
  }

  if (typeof obj.error !== "string" || obj.error.trim().length === 0) {
    throw new PluginExecutionError(
      "invalid_output",
      `plugin "${pluginName}" error reply must include a non-empty "error" string`,
    );
  }

  return { ok: false, error: obj.error.slice(0, 1000) };
}

/**
 * TaskExecutor backed by an external isolated plugin process.
 */
export class ExternalPluginExecutor implements TaskExecutor {
  readonly plugin: LoadedPlugin;
  readonly taskType: string;
  readonly id: string;
  readonly description: string;
  readonly verifiedClaim: string;
  private readonly onStderr?: (pluginName: string, stderr: string) => void;
  private readonly activeChildren = new Set<ChildProcess>();
  private shuttingDown = false;
  private lastSummary?: string;

  constructor(
    plugin: LoadedPlugin,
    opts: { onStderr?: (pluginName: string, stderr: string) => void } = {},
  ) {
    this.plugin = plugin;
    this.taskType = plugin.manifest.taskType;
    this.id = `plugin/${plugin.manifest.name}@${plugin.manifest.version}`;
    this.description =
      plugin.manifest.description ??
      `external executor plugin ${plugin.manifest.name}@${plugin.manifest.version}`;
    this.verifiedClaim =
      plugin.manifest.verifiedClaim ??
      `passed verification via plugin ${plugin.manifest.name}@${plugin.manifest.version}`;
    this.onStderr = opts.onStderr;
  }

  evaluate(spec: unknown, limits: EvaluationLimits): Evaluation {
    const reasons: string[] = [];
    const serialized = JSON.stringify(spec ?? null);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > this.plugin.maxInputBytes) {
      reasons.push(
        `input size ${bytes} bytes exceeds plugin "${this.plugin.manifest.name}" limit of ${this.plugin.maxInputBytes} bytes`,
      );
    }
    if (limits.maxDurationSeconds !== undefined && limits.maxDurationSeconds <= 0) {
      reasons.push("task maxDurationSeconds must be positive");
    }
    return { accept: reasons.length === 0, reasons };
  }

  async execute(spec: unknown, opts: { timeoutMs: number }): Promise<ExecutionResult> {
    if (this.shuttingDown) {
      throw new PluginExecutionError(
        "crashed",
        `plugin "${this.plugin.manifest.name}" is shutting down`,
      );
    }

    const effectiveTimeoutMs = Math.max(
      1,
      Math.min(opts.timeoutMs, this.plugin.manifest.timeoutMs),
    );
    const requestEnvelope: PluginRequestEnvelope = {
      protocolVersion: PLUGIN_PROTOCOL_VERSION,
      taskType: this.taskType,
      spec,
      limits: { timeoutMs: effectiveTimeoutMs },
    };

    const requestJson = JSON.stringify(requestEnvelope);
    const inputBytes = Buffer.byteLength(requestJson, "utf8");
    if (inputBytes > this.plugin.maxInputBytes) {
      throw new PluginExecutionError(
        "task_error",
        `plugin "${this.plugin.manifest.name}" input ${inputBytes} bytes exceeds maxInputBytes ${this.plugin.maxInputBytes}`,
      );
    }

    const started = new Date();
    const reply = await this.runChild(requestJson, effectiveTimeoutMs);
    const finished = new Date();

    if (!reply.ok) {
      throw new PluginExecutionError("task_error", reply.error ?? "plugin task failed");
    }

    this.lastSummary = reply.summary;
    return {
      output: reply.output,
      evidence: {
        executor: this.id,
        specSha256: await hashJson(spec ?? null),
        outputSha256: await hashJson(reply.output),
        startedAt: started.toISOString(),
        finishedAt: finished.toISOString(),
        durationMs: finished.getTime() - started.getTime(),
      },
    };
  }

  summarize(_output: unknown): string {
    return (
      this.lastSummary ??
      `completed via plugin ${this.plugin.manifest.name}@${this.plugin.manifest.version}`
    );
  }

  /**
   * Stops any in-flight child processes for this plugin and kills their
   * process groups cleanly.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const children = Array.from(this.activeChildren);
    if (children.length === 0) return;
    await Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolveExit) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              this.activeChildren.delete(child);
              resolveExit();
              return;
            }
            const done = () => {
              this.activeChildren.delete(child);
              clearTimeout(fallbackTimer);
              resolveExit();
            };
            const fallbackTimer = setTimeout(done, 1000);
            fallbackTimer.unref?.();
            child.once("close", done);
            killProcessGroup(child, "SIGKILL");
          }),
      ),
    );
  }

  private buildSpawnCommand(): { command: string; args: string[] } {
    const manifestArgs = this.plugin.manifest.args ?? [];
    const commandPath = `/plugin/${relative(this.plugin.dir, this.plugin.commandPath)}`;
    let runtimeCommand = commandPath;
    let runtimeArgs = manifestArgs;
    const mounts: string[] = [];
    if (this.plugin.runtime === "node") {
      const nodeArgs: string[] = [];
      if (supportsNodePermissionModel()) {
        nodeArgs.push("--permission", "--allow-fs-read=/plugin");
      }
      nodeArgs.push(
        `--max-old-space-size=${this.plugin.maxHeapMb}`,
        "--disable-warning=ExperimentalWarning",
        commandPath,
        ...manifestArgs,
      );
      runtimeCommand = "/runtime/node";
      runtimeArgs = nodeArgs;
      mounts.push("--dir", "/runtime", "--ro-bind", process.execPath, runtimeCommand);
    }
    return {
      command: this.plugin.sandboxPath,
      args: [
        "--die-with-parent",
        "--unshare-user-try",
        "--unshare-ipc",
        "--unshare-pid",
        "--unshare-net",
        "--unshare-uts",
        "--cap-drop",
        "ALL",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--ro-bind-try",
        "/usr",
        "/usr",
        "--ro-bind-try",
        "/bin",
        "/bin",
        "--ro-bind-try",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        ...mounts,
        "--ro-bind",
        this.plugin.dir,
        "/plugin",
        "--chdir",
        "/plugin",
        "--clearenv",
        "--",
        runtimeCommand,
        ...runtimeArgs,
      ],
    };
  }

  private runChild(requestJson: string, timeoutMs: number): Promise<ParsedPluginReply> {
    return new Promise((resolveRun, rejectRun) => {
      const { command, args } = this.buildSpawnCommand();
      const child = spawn(command, args, {
        cwd: this.plugin.dir,
        env: {},
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.activeChildren.add(child);

      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrText = "";
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeChildren.delete(child);
        // Defensively terminate the entire process group so no detached
        // grandchild can survive after the plugin finishes, errors, or times out.
        killProcessGroup(child, "SIGKILL");
        fn();
      };

      const timer = setTimeout(() => {
        finish(() =>
          rejectRun(
            new PluginExecutionError(
              "timeout",
              `plugin "${this.plugin.manifest.name}" exceeded ${timeoutMs} ms`,
            ),
          ),
        );
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > this.plugin.maxOutputBytes) {
          finish(() =>
            rejectRun(
              new PluginExecutionError(
                "invalid_output",
                `plugin "${this.plugin.manifest.name}" stdout exceeded ${this.plugin.maxOutputBytes} bytes`,
              ),
            ),
          );
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        const remaining = MAX_PLUGIN_STDERR_BYTES - Buffer.byteLength(stderrText, "utf8");
        if (remaining > 0) {
          const boundedText = chunk.subarray(0, remaining).toString("utf8");
          stderrText += boundedText;
          this.onStderr?.(this.plugin.manifest.name, boundedText);
        }
      });

      child.on("error", (err) => {
        finish(() =>
          rejectRun(
            new PluginExecutionError(
              "crashed",
              `plugin "${this.plugin.manifest.name}" failed to start: ${err.message}`,
            ),
          ),
        );
      });

      child.on("close", (code, signal) => {
        finish(() => {
          if (this.shuttingDown) {
            rejectRun(
              new PluginExecutionError(
                "crashed",
                `plugin "${this.plugin.manifest.name}" stopped during shutdown`,
              ),
            );
            return;
          }
          if (code !== 0 || signal !== null) {
            const detail = stderrText.trim().slice(0, 500);
            const reason =
              signal !== null ? `killed by signal ${signal}` : `exited with code ${code}`;
            rejectRun(
              new PluginExecutionError(
                "crashed",
                `plugin "${this.plugin.manifest.name}" ${reason}${detail ? `: ${detail}` : ""}`,
              ),
            );
            return;
          }
          try {
            const stdout = Buffer.concat(stdoutChunks).toString("utf8");
            resolveRun(parsePluginReply(stdout, this.plugin.manifest.name));
          } catch (err) {
            rejectRun(err);
          }
        });
      });

      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EPIPE") return;
        finish(() =>
          rejectRun(
            new PluginExecutionError(
              "crashed",
              `failed to send request to plugin "${this.plugin.manifest.name}": ${error.message}`,
            ),
          ),
        );
      });
      child.stdin.end(requestJson);
    });
  }
}

/**
 * Loads plugins from configured directories and wraps them as TaskExecutors.
 */
export async function loadPluginExecutors(
  pluginDirs: readonly string[],
  opts: LoadPluginsOptions = {},
): Promise<ExternalPluginExecutor[]> {
  const plugins = await loadExternalPlugins(pluginDirs, opts);
  return plugins.map((plugin) => new ExternalPluginExecutor(plugin, { onStderr: opts.onStderr }));
}
