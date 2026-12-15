# AgentFlow issue board

A small Next.js site that shows the repository's issues, the Stellar Wave budget and a password-protected admin area. It reads everything from GitHub; it keeps no database of its own.

- `/issues`: open and closed issues, Wave labels, assignments, and the Wave budget.
- `/admin`: for whoever runs the Wave. Shows who applied to each issue (Drips posts applications as GitHub comments), assigns and unassigns, approves and merges pull requests into `main`, and approves workflow runs held for first-time contributors. They need the admin password, not a GitHub account.

## How the budget counts

Each Wave has a budget (`src/app/issues/waves.ts`). An open issue with the `Stellar Wave` label is held back from it as soon as it is labelled: the points of its `complexity:` label, or 200 if it has none. Once someone is assigned during the Wave it moves to "assigned". Drips is the source of truth; this is worked out from GitHub, so it matches only while the labels match what Drips approved.

## Run it

```bash
pnpm install
GITHUB_TOKEN=... pnpm --filter @agentflow/board dev
pnpm --filter @agentflow/board test
```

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
