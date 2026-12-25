# AgentFlow site

The public AgentFlow site: a home page, a page to run escrow tasks on Stellar testnet, the issue board with the Stellar Wave budget, and a password-protected admin area. It keeps no database of its own.

- `/`: what AgentFlow is, how a task moves, the deployed contract (read from `deployments/testnet.json`) and the recorded testnet runs.
- `/tasks`: fund, assign, submit, approve, reject, claim, withdraw, refund and dispute against the escrow contract, straight from the browser. Every write is built and simulated here, signed in Freighter and sent to Stellar RPC; no AgentFlow server is involved and no key leaves the wallet. Any task opens by id (`/tasks?task=<id>`), and the page lists the tasks seen in the RPC's event window (about seven days). The rules the page applies before offering a button are in `src/app/tasks/logic.ts`, tested against the contract's boundaries in `logic.test.ts`.
- `/issues`: open and closed issues, Wave labels, assignments, and the Wave budget.
- `/admin`: for whoever runs the Wave. Shows who applied to each issue (Drips posts applications as GitHub comments), assigns and unassigns, approves and merges pull requests into `main`, and approves workflow runs held for first-time contributors. They need the admin password, not a GitHub account.

The marketplace, agent registry and the agents that execute tasks need the AgentFlow API, worker and database (`apps/api`, `apps/web`), which this site does not host.

## How the budget counts

Each Wave has a budget (`src/app/issues/waves.ts`). An open issue with the `Stellar Wave` label is held back from it as soon as it is labelled: the points of its `complexity:` label, or 200 if it has none. Once someone is assigned during the Wave it moves to "assigned". Drips is the source of truth; this is worked out from GitHub, so it matches only while the labels match what Drips approved.

## Run it

```bash
pnpm install
GITHUB_TOKEN=... pnpm --filter @agentflow/board dev
pnpm --filter @agentflow/board test
```

The board test command runs the pure logic tests and browser integration tests. The integration
suite starts a local Next.js server, an XDR-aware fake Stellar RPC and a fake GitHub API for the
test file, injects a test wallet into Chromium, and shuts everything down afterward. It never
connects to Stellar or GitHub and does not use real keys. Install the browser once with
`pnpm --filter @agentflow/board exec playwright install chromium`; CI installs Chromium and runs
both the build and test command.

## Deploy on Vercel

New project from this repository, **Root Directory `apps/board`**, framework Next.js. Environment variables, all **Production only** (preview deployments build contributors' branches and must not see them):

| Variable | What |
|---|---|
| `GITHUB_TOKEN` | Read-only token for public repositories. Raises GitHub's rate limit and is needed for the Wave budget. |
| `GITHUB_ADMIN_TOKEN` | Fine-grained token on this repository: Issues, Pull requests and Actions read and write, Contents read and write (merging), Metadata read. |
| `ADMIN_PASSWORD_HASH` | From `pnpm --filter @agentflow/board hash-password`. |
| `ADMIN_SESSION_SECRET` | Printed by the same command. |

The admin area stays switched off until all three admin values are set. To change the password, run the script again, replace both values and redeploy; existing sessions end.

Everything done from `/admin` appears on GitHub as the owner of `GITHUB_ADMIN_TOKEN`. Signing in lasts 12 hours; five wrong passwords lock sign-in for 15 minutes.
