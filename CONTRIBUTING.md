# Contributing to AgentFlow

Thanks for helping. AgentFlow moves money on behalf of users, so correctness and safety come before speed.

## Local setup

For TypeScript work, install Node.js 22.12 or newer and pnpm 9.15.9. The setup scripts require Bash; on Windows, use WSL or Git Bash. If Corepack is available, activate the pinned pnpm version:

```bash
corepack enable
corepack prepare pnpm@9.15.9 --activate
```

If Corepack is unavailable, install the pinned pnpm version with npm:

```bash
npm install --global pnpm@9.15.9
```

Then from the repository root check your versions and install dependencies:

```bash
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
```

The version commands should report Node.js 22.12 or newer and pnpm 9.15.9.

The full test suite needs Docker for its local Postgres database:

```bash
bash scripts/db.sh up
pnpm test
```

Tests use the `agentflow_test` database and recreate its `public` schema; do not point it at a database containing data you need. Stop the local database with `bash scripts/db.sh down`. You do not need a `.env` file, Stellar keys, or a testnet deployment for linting, typechecking, or unit tests. Rust and Stellar CLI are needed only for contract work. See the [development guide](docs/development/README.md) for the full toolchain and command list.

## Picking up work

- Use the issue forms so new reports are labelled **`bug`** and scoped work is labelled **`task`**. The task form's Area field records the component; it is not an issue label.
- Maintainers add **`ready`** when a task has a clear scope, checkable acceptance criteria, and resolved dependencies. Start with a `ready` issue and comment to claim it; unclaimed work may be duplicated.
- Check listed dependencies before starting; don't start a task whose dependencies are still open.
- If an issue is unclear, ask in the issue before writing code.

## Pull requests

- One issue per PR, small and reviewable. Link the issue.
- Include tests for the behaviour you change; a feature is not done because it compiles.
- For money-moving code (contract, chain services, or signing in the agent or web app), test unauthorized and failure paths as well as the happy path.
- Run the checks listed in the [PR template](.github/PULL_REQUEST_TEMPLATE.md). Contract checks run from `contracts/`.
- Update docs when behaviour changes.

## Rules that CI enforces

- No editor/devcontainer configuration, font or binary files, or npm lifecycle scripts (`preinstall`, `postinstall`, `prepare`, …). See [SECURITY.md](SECURITY.md#repository-hygiene).
- No secrets in the repository. Use `.env` (gitignored), chmod-600 files, or Stellar CLI keyring aliases.
- New dependencies need a reason in the PR description; prefer the standard library.

## Style

TypeScript is formatted and linted by Biome; Rust by rustfmt and clippy. Code runs on Node's built-in TypeScript type stripping, so use only erasable syntax (no enums, namespaces or constructor parameter properties) and include `.ts` in relative imports.

## Security

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).
