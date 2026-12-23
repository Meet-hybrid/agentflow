# Independent escrow audit packet

The review boundary includes the public entry points, storage migrations, events and
token transfers in [lib.rs](../../contracts/escrow/src/lib.rs). Review the trust assumptions
in [the system threat model](../security/threat-model.md) separately from contract behavior.
The web UI, RPC and API can report incorrect state. Only the contract decides settlement.

## Reproduce the artifact

Use a clean checkout of the agreed revision. Record the commit, Cargo.lock digest,
compiler, Stellar CLI version and resulting digest. Use the checksum-verified Stellar
CLI 28.0.0 archive specified in [CI](../../.github/workflows/ci.yml).

```sh
git switch --detach "$(node -p "require('./deployments/testnet.json').sourceCommit")"
cd contracts
rustup toolchain install 1.96.0 --profile minimal --target wasm32v1-none
cargo test --locked
cargo test --locked p9_complementary
RUSTUP_TOOLCHAIN=1.96.0 stellar contract build --locked
expected=$(git show main:deployments/testnet.json | node -p "JSON.parse(require('fs').readFileSync(0)).wasmSha256")
echo "$expected  target/wasm32v1-none/release/agentflow_escrow.wasm" | sha256sum -c -
```

The local pinned build matched the Testnet manifest
`239983b72a06ed2b2a32ae5e393ca5ea2756d80192291f5cc4128ef8932f62ce`.
CLI 28.1.0 produced different bytes with the same compiler. Stop on mismatch and
compare the build inputs before reviewing or signing an artifact.

## Threats, invariants and evidence

| Trust boundary and threat | Required invariant | Evidence in test.rs and props.rs |
| --- | --- | --- |
| Client replays funding or approval | One funding per ID. Released, Refunded and Resolved admit no second payout. | P1, P2, P5 and duplicate operation checks in P8 |
| Payee, client or outsider acts without authority | Client funds, assigns, rejects, approves and refunds. Only the assigned payee submits, claims or abandons. Either party can dispute eligible work. | Authorization unit tests and P8. The model tests use mock authorization. |
| Arbiter unavailable or compromised | Only the snapshotted arbiter chooses a disputed split. After timeout anyone can trigger the fixed 50/50 split. A dishonest arbiter can still choose either extreme before settlement. | P1, P3, P4 and dispute tests |
| Admin changes fees, treasury or time windows | Funded terms remain fixed. Migration preserves outcomes. Protocol fee cannot exceed 500 bps. | P3, P6 and P7 |
| Clock crosses a deadline during review | Enforce submission, rejection, claim and dispute windows including the post-rejection refund delay. | P4 boundary cases |
| Rounding or overflow redirects value | Outstanding amounts equal held balances per asset in the closed model. Payout shares and treasury fees conserve the amount. | P1, P2, P7 and P9 |
| Malformed token or archived storage | Restrict deposits to reviewed tokens, verify transfer behavior and keep outstanding task data recoverable. | Allowlist and TTL tests. Independent review needed for nonstandard token behavior and archival recovery. |

## Coverage and gaps

The CI contract job runs the property suite through `cargo test --locked`. P9 adds
4,096 generated cases spanning nonnegative i128 amounts and 0–10,000 basis points.
It checks complementary rounding against the remainder and checks exact conservation.
Reproduce a failure with the printed minimized case and record the seed.
The deployed contract code is unchanged.

Local native tests on rustc 1.95.0 passed all 83 cases. LLVM source coverage for
escrow/src/lib.rs measured 685/706 lines (97.03%), 1041/1076 regions (96.75%) and
64/71 functions (90.14%). Branch coverage was unavailable. No numerical acceptance
threshold was specified. Confirm it with the independent reviewer.

From contracts/, install the matching llvm-tools-preview component and run the following
in Bash with jq available. The command instruments the escrow test binary only.

```bash
set -euo pipefail
tools="$(rustc --print sysroot)/lib/rustlib/$(rustc -vV | awk '/^host:/ {print $2}')/bin"
work=$(mktemp -d)
bin=$(cargo rustc --locked -p agentflow-escrow --tests --profile test --message-format=json -- -Cinstrument-coverage | jq -r 'select(.executable != null) | .executable')
LLVM_PROFILE_FILE="$work/run.profraw" "$bin"
"$tools/llvm-profdata" merge -sparse "$work/run.profraw" -o "$work/run.profdata"
"$tools/llvm-cov" report "$bin" -instr-profile="$work/run.profdata" escrow/src/lib.rs
```

Line coverage cannot establish authorization correctness or runtime budget safety.
Reviewers should examine multi-asset balance isolation, archive restoration during
a dispute, malicious token behavior and worst-case migration resource usage on a
representative network. Record each gap as tested, accepted risk or release blocker.

## Handoff checklist

- [x] Identify contract entry points, privileged roles, invariants and residual risks.
- [x] Reproduce the pinned artifact and run the locked unit and property suites.
- [ ] Maintainer and auditor agree on the exact revision, coverage target and exclusions.
- [ ] Share the manifest, tool versions, test evidence, contact owners and scope privately.
- [ ] Auditor records severity, affected revisions and a reproduction for each finding.
- [ ] Owners link fixes and regression tests. Auditor retests and signs the final report.
- [ ] Release lead records accepted risks and compares the final reviewed artifact digest.

Follow [SECURITY.md](../../SECURITY.md) for private vulnerability reporting. Include
impact and reproduction steps. The project targets acknowledgement within three days.
Agree on disclosure timing with maintainers before publishing sensitive details.
