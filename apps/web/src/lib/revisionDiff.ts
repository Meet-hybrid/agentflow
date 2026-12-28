export type DiffKind = "added" | "removed" | "changed";

export interface DiffEntry {
  kind: DiffKind;
  path: string;
  before?: string;
  after?: string;
}

export interface RevisionDiffResult {
  kind: "json" | "csv" | "text" | "hidden";
  identical: boolean;
  hidden: boolean;
  truncated: boolean;
  entries: DiffEntry[];
}

export const MAX_DIFF_ENTRIES = 100;
export const MAX_DIFF_VALUE_CHARS = 500;

function clip(value: string): { text: string; clipped: boolean } {
  if (value.length <= MAX_DIFF_VALUE_CHARS) return { text: value, clipped: false };
  return { text: `${value.slice(0, MAX_DIFF_VALUE_CHARS)}… [truncated]`, clipped: true };
}

function formatVal(v: unknown): { text: string; clipped: boolean } {
  if (v === undefined) return { text: "", clipped: false };
  if (typeof v === "string") return clip(v);
  return clip(JSON.stringify(v));
}

function isCsvOutput(v: unknown): v is { columns: string[]; rows: string[][] } {
  return Boolean(
    v &&
      typeof v === "object" &&
      Array.isArray((v as { columns?: unknown }).columns) &&
      Array.isArray((v as { rows?: unknown }).rows),
  );
}

function isCodeOutput(v: unknown): v is { language: string; code: string } {
  return Boolean(
    v &&
      typeof v === "object" &&
      typeof (v as { code?: unknown }).code === "string" &&
      typeof (v as { language?: unknown }).language === "string",
  );
}

function diffText(before: string, after: string): RevisionDiffResult {
  if (before === after) {
    return { kind: "text", identical: true, hidden: false, truncated: false, entries: [] };
  }
  const leftLines = before.split("\n");
  const rightLines = after.split("\n");
  const maxLen = Math.max(leftLines.length, rightLines.length);
  const entries: DiffEntry[] = [];
  let truncated = false;

  for (let i = 0; i < maxLen; i++) {
    const l = leftLines[i];
    const r = rightLines[i];
    if (l === r) continue;
    if (entries.length >= MAX_DIFF_ENTRIES) {
      truncated = true;
      break;
    }
    const lineLabel = `Line ${i + 1}`;
    if (l === undefined && r !== undefined) {
      const c = clip(r);
      truncated = truncated || c.clipped;
      entries.push({ kind: "added", path: lineLabel, after: c.text });
    } else if (l !== undefined && r === undefined) {
      const c = clip(l);
      truncated = truncated || c.clipped;
      entries.push({ kind: "removed", path: lineLabel, before: c.text });
    } else if (l !== undefined && r !== undefined) {
      const cl = clip(l);
      const cr = clip(r);
      truncated = truncated || cl.clipped || cr.clipped;
      entries.push({ kind: "changed", path: lineLabel, before: cl.text, after: cr.text });
    }
  }
  return {
    kind: "text",
    identical: entries.length === 0,
    hidden: false,
    truncated,
    entries,
  };
}

function diffCsv(
  before: { columns: string[]; rows: string[][] },
  after: { columns: string[]; rows: string[][] },
): RevisionDiffResult {
  const entries: DiffEntry[] = [];
  let truncated = false;

  const colBefore = before.columns.join(", ");
  const colAfter = after.columns.join(", ");
  if (colBefore !== colAfter) {
    const cb = clip(colBefore);
    const ca = clip(colAfter);
    truncated = truncated || cb.clipped || ca.clipped;
    entries.push({ kind: "changed", path: "columns", before: cb.text, after: ca.text });
  }

  const maxRows = Math.max(before.rows.length, after.rows.length);
  for (let i = 0; i < maxRows; i++) {
    const rb = before.rows[i];
    const ra = after.rows[i];
    const sb = rb ? rb.join(", ") : undefined;
    const sa = ra ? ra.join(", ") : undefined;
    if (sb === sa) continue;
    if (entries.length >= MAX_DIFF_ENTRIES) {
      truncated = true;
      break;
    }
    const rowPath = `Row ${i + 1}`;
    if (sb === undefined && sa !== undefined) {
      const c = clip(sa);
      truncated = truncated || c.clipped;
      entries.push({ kind: "added", path: rowPath, after: c.text });
    } else if (sb !== undefined && sa === undefined) {
      const c = clip(sb);
      truncated = truncated || c.clipped;
      entries.push({ kind: "removed", path: rowPath, before: c.text });
    } else if (sb !== undefined && sa !== undefined) {
      const cb = clip(sb);
      const ca = clip(sa);
      truncated = truncated || cb.clipped || ca.clipped;
      entries.push({ kind: "changed", path: rowPath, before: cb.text, after: ca.text });
    }
  }

  return {
    kind: "csv",
    identical: entries.length === 0,
    hidden: false,
    truncated,
    entries,
  };
}

function collectJsonDiffs(
  before: unknown,
  after: unknown,
  path: string,
  entries: DiffEntry[],
  state: { truncated: boolean },
) {
  if (entries.length >= MAX_DIFF_ENTRIES) {
    state.truncated = true;
    return;
  }
  if (Object.is(before, after)) return;

  const isObjB = before !== null && typeof before === "object" && !Array.isArray(before);
  const isObjA = after !== null && typeof after === "object" && !Array.isArray(after);
  if (isObjB && isObjA) {
    const objB = before as Record<string, unknown>;
    const objA = after as Record<string, unknown>;
    const keys = new Set([...Object.keys(objB), ...Object.keys(objA)]);
    for (const k of keys) {
      const nextPath = path ? `${path}.${k}` : k;
      if (!(k in objB)) {
        if (entries.length >= MAX_DIFF_ENTRIES) {
          state.truncated = true;
          return;
        }
        const f = formatVal(objA[k]);
        state.truncated = state.truncated || f.clipped;
        entries.push({ kind: "added", path: nextPath, after: f.text });
      } else if (!(k in objA)) {
        if (entries.length >= MAX_DIFF_ENTRIES) {
          state.truncated = true;
          return;
        }
        const f = formatVal(objB[k]);
        state.truncated = state.truncated || f.clipped;
        entries.push({ kind: "removed", path: nextPath, before: f.text });
      } else {
        collectJsonDiffs(objB[k], objA[k], nextPath, entries, state);
      }
    }
    return;
  }

  const fb = formatVal(before);
  const fa = formatVal(after);
  if (fb.text === fa.text && JSON.stringify(before) === JSON.stringify(after)) return;
  state.truncated = state.truncated || fb.clipped || fa.clipped;
  entries.push({
    kind: "changed",
    path: path || "value",
    before: fb.text,
    after: fa.text,
  });
}

/**
 * Compares two revision outputs and returns a structured change summary
 * for JSON, CSV, or text outputs, with safe truncation limits.
 */
export function compareRevisionOutputs(before: unknown, after: unknown): RevisionDiffResult {
  if (before === undefined || after === undefined) {
    return { kind: "hidden", identical: false, hidden: true, truncated: false, entries: [] };
  }
  if (typeof before === "string" && typeof after === "string") {
    return diffText(before, after);
  }
  if (isCodeOutput(before) && isCodeOutput(after)) {
    return diffText(before.code, after.code);
  }
  if (isCsvOutput(before) && isCsvOutput(after)) {
    return diffCsv(before, after);
  }
  const entries: DiffEntry[] = [];
  const state = { truncated: false };
  collectJsonDiffs(before, after, "", entries, state);
  return {
    kind: "json",
    identical: entries.length === 0,
    hidden: false,
    truncated: state.truncated,
    entries,
  };
}
