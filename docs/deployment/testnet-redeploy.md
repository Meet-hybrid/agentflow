# Redeploy the testnet contract

Contract changes merged to `main` are not live on testnet until the escrow
contract is redeployed. Each redeploy creates a **new contract**: tasks already
on the old contract do not move, so finish or refund them first.

Never share a secret key. Secrets start with `S`; addresses starting with `G`
or `C` are safe to share.

## 1. Check the keys

Run this on the computer that holds the admin and arbiter keys:

```bash
stellar keys address agentflow-deployer
stellar keys address agentflow-arbiter
node -p 'const d = require("./deployments/testnet.json"); d.admin + "\n" + d.arbiter'
```

The first two addresses must match the last two, in the same order.

**If either command fails, or the addresses differ, stop.** `scripts/deploy-testnet.sh`
creates new keys without asking when it cannot find them, and deploys with whatever
keys it finds, so a different computer changes who controls the contract.

If the keys are kept in AWS Secrets Manager instead, set
`SECRETS_PROVIDER=aws-secrets-manager`, `AWS_SECRET_ID_DEPLOYER_SECRET` and
`AWS_SECRET_ID_ARBITER_SECRET`. The script imports both keys into the OS keyring,
and stops if either alias already exists there. Check that the secret IDs hold
the keys for `admin` and `arbiter` before you deploy.

## 2. Check the tools

```bash
stellar --version
rustup toolchain install 1.96.0 --profile minimal --target wasm32v1-none
```

Use the Stellar CLI version pinned in `.github/workflows/ci.yml` (28.0.0). CI
rebuilds the deployed commit with it, and another version can produce a
different hash and fail the `Contract` check.

## 3. Deploy from the latest main

```bash
git checkout main
git pull
pnpm install
bash scripts/deploy-testnet.sh
```

To allow testnet USDC as well, run `WITH_USDC=1 bash scripts/deploy-testnet.sh`
instead. Keep the lines printed at the end for step 5.

## 4. Verify and record the deployment

```bash
bash scripts/verify-testnet.sh
git checkout -b chore/testnet-redeploy
git add deployments/testnet.json
git commit -m "chore: record the new testnet deployment"
git push -u origin chore/testnet-redeploy
gh pr create --fill
```

## 5. Update the API server

1. Set `ESCROW_CONTRACT_ID`, `ARBITER_ADDRESS`, `ASSETS` and
   `SEP10_SERVER_SECRET_FILE` from the script output. The last one is a file
   path, so that file must exist on the server.
   With AWS, set `SECRETS_PROVIDER=aws-secrets-manager` and
   `AWS_SECRET_ID_SEP10_SERVER_SECRET` in place of the file.
2. Run the migrations: `pnpm --filter @agentflow/api run migrate`
3. Restart the API and check that `/health` returns `{ "ok": true }`.

Until this is done, the API keeps using the old contract.
