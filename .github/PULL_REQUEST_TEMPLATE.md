## What and why

Closes #

## Changes

<!-- Summarize the change and any user-visible behaviour. -->

## How it was tested

<!-- Check applicable items and explain any skipped checks below. -->

- [ ] `pnpm lint`
- [ ] `pnpm typecheck`
- [ ] `pnpm test` (API/agent tests require the local Postgres setup)
- [ ] `pnpm hygiene`
- [ ] Contract changes: from `contracts/`, `cargo fmt --all -- --check`, `cargo clippy --all-targets --locked -- -D warnings`, and `cargo test --locked`
- [ ] Contract WASM changes: `pnpm contract:build` and deployment metadata/hash updated if required
- [ ] Money-moving changes cover unauthorized and failure paths, not only the happy path
- [ ] Relevant docs updated (or no documentation change is needed)

## Notes for reviewers

<!-- Call out trade-offs, risks, or anything reviewers should verify. -->
