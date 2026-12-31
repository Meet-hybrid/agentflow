# Redeploy the testnet contract

Contract changes merged to `main` are not live on testnet until the escrow
contract is redeployed. Each redeploy creates a **new contract**: tasks already
on the old contract do not move, so finish or refund them first.

Never share a secret key. Secrets start with `S`; addresses starting with `G`
or `C` are safe to share.

## 1. Check the keys

Provision the deployer and arbiter secrets in AWS Secrets Manager first. On
the deployment computer, configure `SECRETS_PROVIDER=aws-secrets-manager`,
`AWS_SECRET_ID_DEPLOYER_SECRET`, and `AWS_SECRET_ID_ARBITER_SECRET`, plus the
AWS CLI credential chain and region. Never put key values in `.env`.

Before deploying, verify through your approved AWS/operator workflow that the
configured secret IDs point to the intended deployer and arbiter keys; compare
their derived public addresses with `admin` and `arbiter` in
`deployments/testnet.json`. Do not export secret values to files or terminal
output. The deploy script imports those same AWS keys into the Stellar CLI OS
secure store and prints their public addresses before deployment.

**If the addresses do not match, stop.** The script refuses to generate
replacement keys. If a stale local secure-store alias exists, remove it before
importing the AWS key.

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

1. Set `ESCROW_CONTRACT_ID`, `ARBITER_ADDRESS`, and `ASSETS` from the script
   output. Configure the API's `SECRETS_PROVIDER=aws-secrets-manager` and
   `AWS_SECRET_ID_SEP10_SERVER_SECRET`; the signing key stays in AWS and is
   never written to a local file. Set `DATABASE_URL` through the platform's
   protected configuration.
2. Run the migrations: `pnpm --filter @agentflow/api run migrate`
3. Restart the API and check that `/health` returns `{ "ok": true }`.

Until this is done, the API keeps using the old contract.
