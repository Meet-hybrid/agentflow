# Development

Toolchain: Node ≥ 22.12 (runs TypeScript directly; `tsc` is only used to type-check), pnpm 9, Rust stable with the `wasm32v1-none` target, Stellar CLI ≥ 28, Docker.

```bash
pnpm install                 # no dependency install scripts run (see .npmrc)
bash scripts/db.sh up        # Postgres 16 on 127.0.0.1:55432 (databases: agentflow, agentflow_test)
```

| Command | What it does |
|---|---|
| `pnpm lint` | Biome lint + format check |
| `pnpm typecheck` | `tsc` in every package |
| `pnpm test` | Vitest in every package (API and agent tests need the DB) |
| `pnpm hygiene` | repository hygiene check (also in CI) |
| `pnpm contract:test` | contract unit tests |
| `pnpm contract:build` | WASM build |
| `pnpm db:migrate` | apply SQL migrations (the API also migrates on start) |

The web app's browser-test build includes an in-memory Stellar signer. Start its
Vite server with `pnpm --filter @agentflow/web dev -- --mode test` (or build it
with `pnpm --filter @agentflow/web build -- --mode test`) to enable it. The signer
is only compiled when `import.meta.env.MODE` is `test`; it uses an ephemeral key
and supports Testnet only. Never deploy a test-mode build.

Database migrations live in `apps/api/src/db/migrations/` and are applied in filename order inside an advisory lock. Add a new numbered file; never edit an applied one.

Adding a task type touches the shared package, the API and the reference agent: run `pnpm new-task-type <name>` for the scaffold, then follow [adding-a-task-type.md](adding-a-task-type.md).

The API and agent tests use `apps/api/test/fake-chain.ts`, an in-memory stand-in for the escrow contract that builds and verifies real transactions. It exists to test backend logic; it is not evidence of Stellar integration.
