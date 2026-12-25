export type CreateTaskDraft = {
  version: 1;
  taskType: "csv-aggregate" | "js-function" | "regex-extract";
  title: string;
  description: string;
  criteria: string;
  category?: string;
  functionName: string;
  prompt: string;
  publicTests: { id: string; args: string; expected: string }[];
  hiddenTests: { id: string; args: string; expected: string }[];
  csv: string;
  groupBy: string;
  metrics: { id: string; column: string; op: "count" | "sum" | "avg" | "min" | "max" }[];
  decimals: number;
  amount: string;
  asset: string;
  deadline: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isTestRows = (value: unknown): value is CreateTaskDraft["publicTests"] =>
  Array.isArray(value) &&
  value.every(
    (row) =>
      isRecord(row) &&
      typeof row.id === "string" &&
      typeof row.args === "string" &&
      typeof row.expected === "string",
  );

function isCreateTaskDraft(value: unknown): value is CreateTaskDraft {
  return (
    isRecord(value) &&
    value.version === 1 &&
    ["csv-aggregate", "js-function", "regex-extract"].includes(String(value.taskType)) &&
    typeof value.title === "string" &&
    typeof value.description === "string" &&
    typeof value.criteria === "string" &&
    (value.category === undefined || typeof value.category === "string") &&
    typeof value.functionName === "string" &&
    typeof value.prompt === "string" &&
    isTestRows(value.publicTests) &&
    isTestRows(value.hiddenTests) &&
    typeof value.csv === "string" &&
    typeof value.groupBy === "string" &&
    Array.isArray(value.metrics) &&
    value.metrics.every(
      (metric) =>
        isRecord(metric) &&
        typeof metric.id === "string" &&
        typeof metric.column === "string" &&
        ["count", "sum", "avg", "min", "max"].includes(String(metric.op)),
    ) &&
    typeof value.decimals === "number" &&
    Number.isFinite(value.decimals) &&
    typeof value.amount === "string" &&
    typeof value.asset === "string" &&
    typeof value.deadline === "string"
  );
}

export function createTaskDraftKey(userId: string): string {
  return `agentflow:create-task:v1:${userId}`;
}

export function parseCreateTaskDraft(value: string): CreateTaskDraft | null {
  const parsed: unknown = JSON.parse(value);
  return isCreateTaskDraft(parsed) ? parsed : null;
}
