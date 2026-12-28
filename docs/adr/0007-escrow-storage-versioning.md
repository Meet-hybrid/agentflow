# ADR 0007: Versioned escrow task records and bounded migration

Status: accepted

**Context.** `TaskEscrow` stores task records in persistent storage under `DataKey::Task(task_id)`. Without a schema version or an explicit migration path, a future contract upgrade that changes the record layout risks failing to read existing tasks or silently misinterpreting fields.

**Decision.** Add an explicit storage schema version and route all task reads and writes through one `storage` module inside `contracts/escrow/src/lib.rs`:

- **Version rule:** Fresh contracts initialize instance key `DataKey::SchemaVersion` to `CURRENT_SCHEMA_VERSION` (`2`). Every write through `storage::save_task` writes `DataKey::TaskVersion(task_id)` as `CURRENT_SCHEMA_VERSION`. Records stored without a version key are read as `LEGACY_SCHEMA_VERSION` (`1`). Version `0` fails with `Error::InvalidTaskRecord`. Any version greater than `CURRENT_SCHEMA_VERSION` fails with `Error::UnsupportedSchemaVersion` in every entrypoint that touches contract or task state.
- **Bounded, atomic admin migration:** `migrate_tasks(task_ids)` is admin-only and accepts at most `MAX_MIGRATION_BATCH` (`50`) task IDs. It runs in two passes: pass 1 loads and validates every task record, its version, and its optional snapshot keys (`TaskDisputeTimeout`, `TaskFee`); pass 2 updates only records below `CURRENT_SCHEMA_VERSION`, skips records already at `CURRENT_SCHEMA_VERSION`, emits one `TaskMigrated` event per migrated task, and emits one `TasksMigrated` summary event with `batch_size`, `migrated`, `skipped`, and `to_version`. Any error in pass 1 aborts the call with zero storage writes and zero events.
- **Immutability of economics and state:** Migration only updates the schema version metadata; it never modifies balances, task state, arbiter/review-window/dispute-timeout/fee snapshots, deadlines, evidence, or payout records. Repeated runs are idempotent.

**Requirements for future layout changes.** Any future PR that bumps `CURRENT_SCHEMA_VERSION` must:

1. Keep decoding for every prior version (`1..CURRENT_SCHEMA_VERSION`) inside `storage::load_task` or a versioned decoder.
2. Increment `CURRENT_SCHEMA_VERSION` and add explicit conversion and validation rules for the previous version in `migrate_tasks` and `validate_task_record`.
3. Never mutate escrowed amounts, task states, snapshotted terms, deadlines, or evidence during migration.
4. Keep `UnsupportedSchemaVersion` rejection active across all entrypoints for versions newer than `CURRENT_SCHEMA_VERSION`.
5. Add unit and property tests starting from records written in the previous layout, verifying single-batch, multi-batch, mixed, repeated, wrong-signer, invalid-record, and future-version cases.

**Consequences.** Upgrades can roll out task migrations in bounded, repeatable batches with clear events and zero risk of partial corruption or silent misreads. The cost is one extra persistent `u32` entry per task (`TaskVersion`) and one extra read per task load, both extended alongside the task by `bump`.
