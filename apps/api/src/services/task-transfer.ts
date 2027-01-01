const CSV_COLUMNS = [
  "title",
  "description",
  "acceptanceCriteria",
  "spec",
  "reward",
  "deadline",
  "constraints",
  "hiddenTests",
  "category",
  "isPrivate",
] as const;
const OPTIONAL_COLUMNS = new Set<string>(["hiddenTests", "category", "isPrivate"]);
const JSON_COLUMNS = new Set(["spec", "reward", "constraints", "hiddenTests", "isPrivate"]);
/** Text a spreadsheet would run as a formula. Leading control characters can hide one. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are the point
const FORMULA = /^[\u0000-\u0020]*[=+\-@]/;

export type TaskImportRow = { value: unknown } | { error: string };

function csvRecords(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closedQuote = false;

  const finishField = () => {
    row.push(field);
    field = "";
    closedQuote = false;
  };
  const finishRow = () => {
    finishField();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i] as string;
    if (quoted) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
          closedQuote = true;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (closedQuote && char !== "," && char !== "\r" && char !== "\n") {
      throw new Error("unexpected character after a quoted CSV field");
    }
    if (char === "," && !quoted) {
      finishField();
    } else if (char === "\r" || char === "\n") {
      finishRow();
      if (char === "\r" && input[i + 1] === "\n") i += 1;
    } else if (char === '"') {
      if (field.length !== 0 || closedQuote) throw new Error("unexpected quote in CSV field");
      quoted = true;
    } else {
      field += char;
    }
  }

  if (quoted) throw new Error("unterminated quoted CSV field");
  if (field.length || row.length || closedQuote) finishRow();
  return rows;
}

export function parseTaskCsv(input: string): TaskImportRow[] {
  let records: string[][];
  try {
    records = csvRecords(input);
  } catch (error) {
    throw new Error(`invalid CSV: ${(error as Error).message}`);
  }
  const headers = records
    .shift()
    ?.map((header, index) => (index === 0 ? header.replace(/^\uFEFF/, "") : header));
  const required = CSV_COLUMNS.filter((column) => !OPTIONAL_COLUMNS.has(column));
  if (
    !headers ||
    new Set(headers).size !== headers.length ||
    headers.some((header) => !CSV_COLUMNS.includes(header as (typeof CSV_COLUMNS)[number])) ||
    required.some((column) => !headers.includes(column))
  ) {
    throw new Error("CSV header must contain the supported task fields");
  }

  const nonemptyRows = records.filter((row) => !(row.length === 1 && (row[0] ?? "").trim() === ""));
  if (nonemptyRows.length > 100) throw new Error("CSV import is limited to 100 rows");
  return nonemptyRows.map((cells) => {
    if (cells.length !== headers.length) return { error: "CSV row has the wrong number of fields" };
    const value: Record<string, unknown> = {};
    for (let i = 0; i < headers.length; i += 1) {
      const header = headers[i] as string;
      const cell = cells[i] as string;
      if (OPTIONAL_COLUMNS.has(header) && cell === "") continue;
      if (JSON_COLUMNS.has(header)) {
        try {
          value[header] = JSON.parse(cell);
        } catch {
          return { error: `CSV field ${header} must contain valid JSON` };
        }
      } else {
        // Undo the quote the export puts before text that looks like a formula.
        value[header] = cell[0] === "'" && FORMULA.test(cell.slice(1)) ? cell.slice(1) : cell;
      }
    }
    return { value };
  });
}

function csvCell(value: unknown): string {
  const text =
    typeof value === "string" ? value : value === undefined ? "" : (JSON.stringify(value) ?? "");
  const safe = FORMULA.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function formatTaskCsv(tasks: Array<Record<string, unknown>>): string {
  const lines = [
    CSV_COLUMNS.map(csvCell).join(","),
    ...tasks.map((task) => CSV_COLUMNS.map((column) => csvCell(task[column])).join(",")),
  ];
  return `${lines.join("\r\n")}\r\n`;
}
