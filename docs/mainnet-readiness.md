# Mainnet readiness checklist

> **Status: NO-GO. AgentFlow is testnet-only today.** The escrow contract and
> services have not had an independent audit, the deployed configuration and
> verification scripts are testnet-specific, and the arbiter is a single key.
> Do not deploy this checklist as authorization to use real funds. See the
> [known limitations](KNOWN-LIMITATIONS.md#contract-and-money),
> [threat model](security/threat-model.md), and
> [testnet deployment guide](deployment/testnet.md#production-notes).

This is a release gate for a future, explicitly approved mainnet launch. A
checked box means there is dated, reviewable evidence attached to the release;
it does not mean the task is currently complete. The [roadmap](../ROADMAP.md#planned)
tracks production readiness as planned work.

## Readiness gates

### Independent audit and security

- [ ] An independent auditor has reviewed the exact contract source, compiled
  WASM, API, worker, web app, signing flows, and deployment procedure. Attach
  the signed report, scope, tested commit/hash, and remediation evidence.
  Until then, the known [unaudited status](KNOWN-LIMITATIONS.md#6-not-audited)
  makes this a no-go.
- [ ] Every audit finding has a recorded severity, owner, disposition, and
  retest evidence; no unresolved critical/high findings remain. Revisit the
  [threat model](security/threat-model.md) and its residual risks.
- [ ] The dispute process and signing authority have an explicitly accepted
  risk owner. The current [arbiter limitation](KNOWN-LIMITATIONS.md#7-one-arbiter-key)
  remains until the planned [multisig arbiter issue](https://github.com/Meet-hybrid/agentflow/issues/15)
  is implemented, reviewed, and demonstrated.

### Contract parameters and authority

- [ ] Record the intended mainnet network, contract admin, arbiter, review
  window, dispute timeout, protocol fee, treasury, and every allowed token
  contract ID in a reviewed release record. Confirm the contract's bounds and
  immutable per-task snapshots in the
  [escrow contract reference](contracts/escrow.md#interface).
- [ ] For each allowed asset, independently verify its issuer, decimals, and
  Stellar Asset Contract (SAC) address on the intended network. Confirm the
  contract returns `true` for `is_token_allowed` for each one; do not copy
  testnet asset IDs. See the existing
  [token allowlist procedure](contracts/token-allowlist.md) and the
  [testnet-only deployment script](../scripts/deploy-testnet.sh) for the
  project's current example.
- [ ] Set and verify the review window within the contract's supported range
  (60 seconds to 30 days), and choose a dispute timeout within its supported
  range (1 to 90 days). Record why each value is appropriate; see
  [contract limits and snapshots](contracts/escrow.md#interface).
- [ ] Choose the fee and treasury deliberately. Verify the fee is within the
  0–500 basis-point limit, that a treasury is configured before a non-zero fee
  is enabled, and that funders can see the terms. The contract snapshots these
  values when a task is funded; see
  [contract configuration behavior](contracts/escrow.md#authorization-model).
- [ ] Confirm the deployer/admin and arbiter authorities are controlled under
  the approved operational policy, with documented recovery and separation
  of duties. The existing [key-handling model](security/threat-model.md)
  and [testnet key setup](deployment/testnet.md#1-deploy-the-contract) are
  references only; do not reuse their testnet keys.

### Reproducible build and artifact identity

- [ ] Pin the source commit, Rust toolchain, Stellar CLI, Soroban SDK,
  dependency lockfiles, target, and build command. Rebuild from a clean
  checkout with locked dependencies; retain logs and the resulting WASM hash.
  The current pinned build and hash check are documented in
  [CI](../.github/workflows/ci.yml) and
  [`verify-testnet.sh --rebuild`](../scripts/verify-testnet.sh).
- [ ] Have an independent reviewer reproduce the same artifact hash from the
  pinned source and compare it with the release artifact. Record both
  reviewer identities, commands, commit, and SHA-256. The existing verifier
  checks the recorded **testnet** artifact only; it is not a mainnet
  verifier.
- [ ] Review the exact release diff and generated WASM hash against the
  audited source. If either changes after audit, return to the audit gate and
  repeat the build review; see the hash comparison in
  [CI](../.github/workflows/ci.yml).

### Deployment and independent verification

- [ ] A reviewed mainnet-specific deployment and verification procedure exists
  before any transaction is signed. It must identify the network explicitly,
  verify the deployed WASM hash and on-chain constructor/configuration, and
  verify every allowed token, admin, arbiter, review window, dispute timeout,
  fee, and treasury. The current [`deploy-testnet.sh`](../scripts/deploy-testnet.sh)
  and [`verify-testnet.sh`](../scripts/verify-testnet.sh) hard-code or assert
  testnet and must not be used as mainnet deployment authorization.
- [ ] A second operator independently checks the target network, contract ID,
  artifact hash, and on-chain configuration against the approved release
  record before the deployment is announced. Use the
  [escrow contract interface](contracts/escrow.md#interface) to identify
  configuration views.
- [ ] Save transaction hashes, deployment receipt, verification output,
  release commit, WASM SHA-256, and the signed approval record in the
  designated release evidence store. The existing
  [testnet verification receipt option](../scripts/verify-testnet.sh) is an
  example of recording checks, but its output is explicitly marked testnet.
- [ ] Run a small-value end-to-end mainnet canary only after all prior gates
  are signed off; independently verify funding, assignment, submission,
  approval/release, and balances from confirmed chain state. Existing
  [testnet E2E evidence](../deployments/e2e-testnet-2026-10-21T08-33-47-030Z.json)
  is precedent, not mainnet evidence.

### Funding and operational security

- [ ] Define how the deployer account will receive enough native XLM for
  deployment, initialization, configuration, and recovery transactions.
  Record the source, amount, approvals, and balance check in the release
  record. Mainnet accounts must be funded through an approved real-funds
  process; the existing
  [testnet deployment guide](deployment/testnet.md#1-deploy-the-contract)
  uses Friendbot and is not applicable.
- [ ] Keep deployer, arbiter, treasury, and service credentials in the
  approved hardware-backed signer or secrets manager. Verify backup,
  rotation, access control, and recovery procedures without putting secrets
  in repository files or logs; see the
  [secret-handling threat](security/threat-model.md)
  and [deployment security notes](deployment/testnet.md#production-notes).
- [ ] Document production API/web endpoints, TLS and reverse-proxy settings,
  access control, dependency/update policy, database backups and tested
  restore procedure. The existing
  [production notes](deployment/testnet.md#production-notes) identify these
  as outstanding requirements.

### Monitoring and incident response

- [ ] Before launch, define alerts, on-call ownership, escalation, and
  dashboards for API and database health, worker progress, RPC availability,
  transaction failures/expiry, reconciliation drift, stuck operations,
  contract balances, and key-service errors. The current worker
  [health and metrics issue](https://github.com/Meet-hybrid/agentflow/issues/13)
  is not evidence that these production metrics exist.
- [ ] Exercise the read-only reconcile audit and recovery procedure, including
  the limits of `--fix`, against a controlled rehearsal before relying on
  them. See the [reconcile runbook](deployment/testnet.md#reconcile-command).
- [ ] Write and rehearse an incident plan covering key compromise, incorrect
  allowlist/configuration, RPC/API/database outage, suspected exploit,
  stuck/ambiguous transactions, customer communication, evidence preservation,
  and who can pause new activity. Reassess
  [residual risks](security/threat-model.md#residual-risks) and known
  [operational limitations](KNOWN-LIMITATIONS.md#off-chain-services).

## Go / no-go decision record

Complete this record for a specific release. A missing field, unchecked gate,
unreviewed exception, or missing signer is **NO-GO**. A go decision applies
only to the exact commit, WASM hash, network, and configuration recorded
below; any change invalidates sign-off.

```text
Decision:                 [ ] GO   [ ] NO-GO
Decision date (UTC):
Target network:
Source commit:
WASM SHA-256:
Contract ID (after deployment):
Approved config record:
Audit report and disposition:
Independent build/hash reviewer:
Deployment verifier and evidence:
Canary transaction evidence:
Monitoring/on-call owner:
Incident plan rehearsal evidence:
Deployer funding approval/evidence:
Open exceptions (must be none for GO):

Engineering sign-off (name, role, date):
Independent security/audit sign-off (name, organization, date):
Operations/on-call sign-off (name, date):
Treasury/funding sign-off (name, date):
Release authority final decision (name, role, date):

If NO-GO, blocking items and owners:
Next review date:
```

## Related project references

- [Production readiness roadmap](../ROADMAP.md#planned)
- [Current testnet deployment and verification procedures](deployment/testnet.md)
- [Escrow parameters and security properties](contracts/escrow.md)
- [Threat model and residual risks](security/threat-model.md)
- [Known limitations](KNOWN-LIMITATIONS.md)
