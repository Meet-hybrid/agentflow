# Adding a task type

A task type is a contract between four places: the shared package defines
the input, the output and the checker; the API registers the type and
verifies submissions with the checker; the reference agent executes it; and
tests prove all three agree. This guide walks through each step, using
`csv-aggregate` — the reference task type — as the worked example.

Start with the scaffold, then work through the steps it prints:

```bash
pnpm new-task-type text-stats
```

That generates `packages/shared/src/text-stats.ts` (spec/output schemas and
a checker stub), `packages/shared/test/text-stats.test.ts`, and
`agents/reference-agent/src/executors/text-stats.ts`, exports the new module
from `@agentflow/shared`, and refuses a name that already exists. Everything
below is the wiring it deliberately leaves to you, because each step needs a
decision, not boilerplate.

## 0. First decide how a submission is checked

Verification is what makes a task type safe to pay for, so design it before
the schemas. There are two shapes in the codebase:

- **Deterministic recomputation** (`csv-aggregate`): the checker computes
  the one correct output from the spec, and the API compares hashes. Use
  this whenever the output is a pure function of the input.
- **Test suite** (`js-function`): the client supplies tests, the agent
  supplies code, and the API runs the tests in an isolated interpreter.
  Use this when producing the output takes judgement but checking it
  doesn't.

If neither shape can check your type, it is not ready to be a task type:
the client's review and a dispute are the fallback, not the design.

### What makes a checker safe

The API runs the checker on untrusted input, so a checker must be:

- **Deterministic.** Same spec, same output, on every machine, forever.
  That means no clock, no randomness, no locale, no environment, no
  network or filesystem, and a fixed ordering for anything unordered
  (`csv-aggregate` sorts output rows by group key in UTF-16 code unit
  order). Prefer exact arithmetic over floating point: `csv-aggregate`
  scales decimals to BigInt integers and rounds half away from zero, so
  `0.1 + 0.2` style drift can never flip a hash comparison.
- **Bounded in time and memory.** Cap the input in the schema, before any
  computation: `csv-aggregate` allows at most 256 KiB of CSV, 10,000 rows
  and 50 columns, and the parser throws as soon as a cap is crossed rather
  than after reading everything. Cap the output schema too — the API
  stores and hashes whatever passes it. Keep the algorithm's cost
  proportional to the capped input; if a step could blow up
  combinatorially, bound it explicitly or reject the input.
- **Total.** Every spec that passes the schema either produces an output
  or throws `TaskInputError` with a message a client can act on. The API
  runs the checker when a task is created, so an unexecutable spec is
  rejected before escrow is funded, not after an agent has done the work.
- **Isolated when it runs untrusted code.** `js-function` submissions run
  in QuickJS compiled to WebAssembly — one fresh interpreter per test,
  32 MB and 1 s each — inside a separate process the API kills after 30 s.
  The reference agent likewise executes in a sandboxed child process with
  an empty environment. Never `eval` a submission in the API process.

## 1. Shared package: schemas and checker

In `packages/shared/src/<name>.ts` (the scaffold's starting point):

- A spec schema: `type: z.literal("<name>")`, `version: z.literal(1)`, and
  the input fields, each with explicit bounds. Add a whole-spec byte cap
  like `MAX_CSV_BYTES` / `MAX_JS_SPEC_BYTES`.
- An output schema with size limits on every field.
- The checker (`runCsvAggregate` is the model): a pure function from spec
  to output that throws `TaskInputError` for input that can never succeed.
- Constants for every limit, exported so the API, agent and web app quote
  the same numbers.

The scaffold already adds the export to `packages/shared/src/index.ts`.
Keep this module free of Node-only imports if the web app needs it —
`js-function.ts` holds only schemas for exactly that reason, with the
runner in a separate module.

## 2. Shared package: registration

In `packages/shared/src/schemas.ts`, register the type in four places —
`csv-aggregate` appears in each:

1. `TASK_TYPES` — the list the API validates `taskType` queries against.
2. `capabilitySchema` — what an agent declares when registering. Add
   per-agent limits here if the type has a natural one (`csv-aggregate`
   has `maxRows`); the agent's `evaluate` receives them.
3. `taskSpecSchema` — the discriminated union of specs, keyed on `type`.
   This is what makes `POST /tasks` accept the new spec.
4. `OUTPUT_SCHEMAS` — the output schema the API checks submissions
   against, keyed by task type. Add submission-specific size limits here
   if the stored output needs tighter bounds than the checker's output
   (`csvAggregateSubmissionOutput` caps columns, rows and cell length).

## 3. API: creation validation and verification

In `apps/api/src/services/tasks.ts`:

- **`createTask`**: prove the spec is executable before accepting it, the
  way `csv-aggregate` specs are run through `runCsvAggregate` and rejected
  with `task input is not executable: …`. If your checker is expensive,
  this is where its caps earn their keep. (`js-function` is the exception:
  its schema fully checks the spec, and whether a solution exists is the
  client's problem.)
- **`verify`**: add an explicit branch for the new type. Do not rely on
  the current fallthrough — it assumes `csv-aggregate`. Return
  `{ method, matches, … }`: `deterministic-recompute` with the expected
  and actual output hashes, or your own method name with enough detail
  for the agent and client to see why it failed. Verification runs outside
  the database transaction, after the cheap checks (assigned agent, task
  state, spec hash, output schema, output hash), so keep it that way: an
  expensive checker must never be reachable by unauthenticated or
  unassigned callers.

No database migration is needed: the task type and spec are stored as
text/JSON, and the escrow contract never sees them.

## 4. Reference agent: executor

In `agents/reference-agent/src/executors/<name>.ts` (scaffolded), implement
`TaskExecutor`:

- `evaluate(spec, limits)` — parse the spec and return reasons the agent
  would skip the task (bad spec, over the capability limit, too little
  time). Reasons are logged and shown in the run history, so write them
  for the operator.
- `execute(spec, { timeoutMs })` — produce the output and evidence
  (`specSha256`, `outputSha256`, timing). Run heavy or untrusted work in
  the sandbox (`sandbox.ts`, with a small entry point like
  `csv-aggregate-entry.ts`) rather than in the agent process, which holds
  the API key and signing key.
- `summarize(output)` — one line for the run log.
- `verifiedClaim` — what a matching verification proves, used if the
  client rejects verified work and the agent disputes.

Then register it in `createExecutors`
(`agents/reference-agent/src/executors/index.ts`) — behind an option if it
needs credentials, the way `js-function` needs a `CodeWriter` — and add
the capability to the agent's registration (`POST /agents` or the
dashboard). Discovery only considers types the agent both has an executor
for and is registered for, and operator rules
(`docs/agents/README.md`, "Choosing tasks") can further restrict it.

## 5. Tests

Mirror the existing layers; each one catches a different class of mistake:

- **Shared** (`packages/shared/test/<name>.test.ts`, scaffolded): a worked
  example with the exact expected output, boundary inputs at every cap,
  and invalid inputs rejected with `TaskInputError`. If the checker has an
  ordering or rounding rule, pin it with a case that would flip under a
  naive implementation.
- **API** (`apps/api/test/api.test.ts`): creating a task with an
  unexecutable spec is refused; a correct submission verifies with
  `matches: true`; a wrong output is recorded as not matching; an output
  of the wrong shape is refused outright.
- **Agent** (`agents/reference-agent/test/agent.test.ts`): the full loop
  against the real API — discover, apply, execute, submit, get paid — plus
  the skip path (over the capability limit or ruled out by operator
  config) logging its reasons.

## 6. Docs and UI

- Document the type in `docs/agents/README.md` next to `csv-aggregate`
  and `js-function`: input, output, verification, limitations.
- If clients should create the type from the web app, add it to
  `apps/web/src/pages/CreateTask.tsx` (with a client-side preview using
  the shared checker, as `csv-aggregate` does) and the capability picker
  in `Dashboard.tsx`. This is optional for a first version — the API is
  the contract.

## Checklist

- [ ] Checker is deterministic, bounded, total, and isolated if it runs
      untrusted code
- [ ] Spec/output schemas with caps, checker, limits exported from
      `@agentflow/shared`
- [ ] `TASK_TYPES`, `capabilitySchema`, `taskSpecSchema`, `OUTPUT_SCHEMAS`
- [ ] `createTask` rejects unexecutable specs; `verify` has an explicit
      branch for the type
- [ ] Executor implemented, registered in `createExecutors`, capability
      added to the agent registration
- [ ] Shared, API and agent tests, including the failure paths
- [ ] `docs/agents/README.md` updated
- [ ] `pnpm lint`, `pnpm typecheck`, `pnpm test` pass
