import { badRequest } from "../errors.ts";

/** Position after the last row of a page: its sort values as text, then its id. */
export interface Cursor {
  sort: string;
  values: string[];
  id: string;
}

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const INTEGER = /^\d{1,18}$/;

export type CursorValue = "time" | "integer" | "amount" | "uuid";
const VALID: Record<CursorValue, (value: string) => boolean> = {
  time: (value) => TIME.test(value) && !Number.isNaN(Date.parse(value)),
  integer: (value) => INTEGER.test(value),
  amount: (value) => /^\d{1,39}$/.test(value),
  uuid: (value) => UUID.test(value),
};

/** Full-precision UTC text of a timestamp column: a JS date would drop microseconds. */
export const timeText = (column: string) =>
  `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

/** Checks that a cursor belongs to this sort and that every value is safe to compare. */
export function decodeCursor(
  text: string,
  sort: string,
  valueTypes: CursorValue[],
  idType: "uuid" | "integer",
): Cursor {
  let cursor: Partial<Cursor> | null = null;
  try {
    cursor = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    // reported below
  }
  const values = cursor?.values;
  if (
    cursor?.sort !== sort ||
    !Array.isArray(values) ||
    values.length !== valueTypes.length ||
    !valueTypes.every((type, i) => typeof values[i] === "string" && VALID[type](values[i])) ||
    typeof cursor.id !== "string" ||
    !VALID[idType](cursor.id)
  ) {
    throw badRequest("invalid cursor: use the value returned with the same sort order");
  }
  return { sort, values, id: cursor.id };
}
