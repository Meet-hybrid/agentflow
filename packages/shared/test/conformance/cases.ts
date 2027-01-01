export interface NamedValue {
  name: string;
  value: unknown;
}
export interface SubmissionCase {
  name: string;
  spec: unknown;
  output: unknown;
}

/** What every registered task type must handle, including hostile input. */
export interface ConformanceCases {
  /** Typical and boundary submissions that must verify. */
  accepted: SubmissionCase[];
  /** Well-formed submissions that must not verify, without throwing. */
  mismatched: SubmissionCase[];
  rejectedSpecs: NamedValue[];
  rejectedOutputs: NamedValue[];
}
