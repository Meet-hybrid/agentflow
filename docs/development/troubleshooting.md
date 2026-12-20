# Development troubleshooting

Run the read-only local diagnostics before investigating setup failures:

```bash
bash scripts/diagnose-development.sh
```

The script reports Node.js, pnpm, Rust and Stellar CLI versions, checks `.env`
and its SEP-10 secret file, tests PostgreSQL connectivity and probes Stellar
testnet RPC. In CI, unavailable optional Rust/Stellar tools and an unreachable
testnet are reported as warnings; local diagnostics fail on those problems.
Never paste `.env` values or signing keys into logs or issue reports.

| Symptom or error | Likely cause | Fix |
|---|---|---|
| `docker: command not found`, or Docker cannot connect to its daemon | Docker is not installed or its service is stopped. | Start Docker Desktop/the Docker service, then run `bash scripts/db.sh up`. |
| `ECONNREFUSED 127.0.0.1:55432` in API tests | The development PostgreSQL container is stopped or not healthy. | Run `bash scripts/db.sh up`; check `docker ps` and `docker logs agentflow-postgres` if it does not become healthy. |
| `invalid configuration` from the API | `.env` is absent, has blank testnet values, or has invalid JSON in `ASSETS`. | Run `cp .env.example .env`, fill `ESCROW_CONTRACT_ID`, `ARBITER_ADDRESS`, and `ASSETS` from `bash scripts/deploy-testnet.sh`, then retry. |
| SEP-10 authentication reports a missing/invalid secret | `SEP10_SERVER_SECRET_FILE` points to a missing/unreadable file, or `SEP10_SERVER_SECRET` is unset. | Run `bash scripts/deploy-testnet.sh` to create the key outside the repository; set the printed `SEP10_SERVER_SECRET_FILE` path in `.env`. |
| `node --version` is below `v22.12.0`, or pnpm is not version 9 | The active Node.js/pnpm toolchain does not meet the repository engine constraints. | Switch to Node.js 22.12 or newer, then run `corepack enable` and `corepack prepare pnpm@9.15.9 --activate`. |
| `cargo` cannot find `wasm32v1-none`, or contract checks report the wrong target | Rust stable or its Soroban WASM target is missing. | Run `rustup toolchain install stable --target wasm32v1-none`. |
| `stellar: command not found` or contract commands reject the CLI version | Stellar CLI is missing or older than 28. | Install Stellar CLI 28 or newer, then confirm with `stellar --version`. |
| Testnet RPC `getHealth` fails, or the configured contract cannot be fetched | The testnet RPC is unavailable, the testnet has reset, or `.env` still points at a stale contract. | Check `STELLAR_RPC_URL`, then run `bash scripts/deploy-testnet.sh` and replace the printed contract, arbiter, asset, and SEP-10 values in `.env`. |
| Tasks or balances refer to a contract that disappeared after a testnet reset | Testnet state was reset; contract IDs from the old deployment no longer identify live contracts. | Redeploy with `bash scripts/deploy-testnet.sh`, restart the API, and verify the deployment with `bash scripts/verify-testnet.sh`. |
| `pnpm test` fails before tests with database connection errors | PostgreSQL is down; API tests do not start their own database. | Run `bash scripts/db.sh up`, then rerun `pnpm test`. |
| `pnpm contract:test` fails but API tests pass | Contract tests use Rust and the Soroban toolchain independently of the TypeScript test setup. | Check `rustc --version`, `rustup target list --installed`, and `stellar --version`; install the stable WASM target as above. |

After changing local configuration, restart the API so it reloads `.env`.
`bash scripts/db.sh down` stops only AgentFlow's named development container;
it does not reset or delete the Stellar testnet deployment.
