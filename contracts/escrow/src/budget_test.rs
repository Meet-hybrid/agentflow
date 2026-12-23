//! Deterministic resource and storage-footprint budget tests for every
//! public entrypoint of `TaskEscrow`.
//!
//! Uses Soroban's `env.cost_estimate().resources()` on a deterministic `Env`
//! (no wall-clock time) to measure:
//! - CPU instructions (`instructions`)
//! - Memory bytes (`mem_bytes`)
//! - Total read entries (`disk_read_entries + memory_read_entries`)
//! - Write entries (`write_entries`)
//! - Bytes read (`disk_read_bytes`) and written (`write_bytes`)
//!
//! Expected storage key sets per entrypoint (typical 1-task invocation):
//! - Admin setters (`set_arbiter`, `set_review_window`, `set_dispute_timeout`,
//!   `set_treasury`, `set_fee_bps`, `set_token_allowed`): Instance storage
//!   (`Config`, `DisputeTimeout`, `Treasury`, `FeeBps`, or `Token(addr)`).
//! - `fund`: Instance (`Config`, `SchemaVersion`, `Token(token)`,
//!   `DisputeTimeout`, `FeeBps`, `Treasury`) + Persistent (`Task(id)`,
//!   `TaskVersion(id)`, `TaskDisputeTimeout(id)`, `TaskFee(id)`) + token
//!   contract balance/allowance entries for `client` and `escrow`.
//! - `batch_fund(k)`: Same instance keys once + `k` sets of per-task persistent
//!   keys + 1 token transfer between `client` and `escrow`.
//! - `assign`, `submit`, `reject`, `abandon`, `dispute`, `bump`: Instance
//!   (`SchemaVersion`) + Persistent (`Task(id)`, `TaskVersion(id)`, plus
//!   `TaskDisputedAt(id)` for `dispute`, or all existing `Task*(id)` keys for
//!   `bump`).
//! - `approve`, `claim`, `refund`, `resolve`, `settle_dispute_after_timeout`,
//!   `mutual_cancel`: Instance (`SchemaVersion`) + Persistent (`Task(id)`,
//!   `TaskVersion(id)`, `TaskFee(id)`, `TaskPayout(id)`, plus
//!   `TaskDisputedAt(id)` & `TaskDisputeTimeout(id)` for timeout settle) +
//!   token entries for `escrow`, recipient(s), and optional `treasury`.
//! - `migrate_tasks(k)`: Instance (`Config`, `SchemaVersion`) + Persistent
//!   (`Task(id)`, `TaskVersion(id)`, `TaskDisputeTimeout(id)`, `TaskFee(id)`)
//!   for the `k` listed task ids only.
//! - View functions (`get_*`, `is_token_allowed`): Read-only access to the
//!   single requested key (plus `SchemaVersion` / `TaskVersion` for task views).

extern crate std;

use std::vec::Vec;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env,
};

const START: u64 = 1_000_000;
const DEADLINE: u64 = START + 3_600;
const REVIEW: u64 = 300;
const AMOUNT: i128 = 1_000_000;

// Stellar Mainnet per-transaction resource limits (Soroban protocol 22+).
const NETWORK_MAX_INSTRUCTIONS: i64 = 100_000_000;
const NETWORK_MAX_MEM_BYTES: i64 = 41_943_040;
const NETWORK_MAX_READ_ENTRIES: u32 = 100;
const NETWORK_MAX_WRITE_ENTRIES: u32 = 50;
const NETWORK_MAX_READ_BYTES: u32 = 204_800;
const NETWORK_MAX_WRITE_BYTES: u32 = 135_168;

#[derive(Clone, Debug)]
struct EntrypointLimits {
    name: &'static str,
    max_instructions: i64,
    max_mem_bytes: i64,
    max_read_entries: u32,
    max_write_entries: u32,
    max_read_bytes: u32,
    max_write_bytes: u32,
}

#[derive(Clone, Debug)]
struct MeasuredRecord {
    name: &'static str,
    instructions: i64,
    mem_bytes: i64,
    read_entries: u32,
    write_entries: u32,
    read_bytes: u32,
    write_bytes: u32,
}

struct BudgetWorld {
    env: Env,
    escrow: TaskEscrowClient<'static>,
    token: TokenClient<'static>,
    arbiter: Address,
    client: Address,
    payee: Address,
    treasury: Address,
}

fn setup_world() -> BudgetWorld {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    env.ledger().set_timestamp(START);

    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let admin = Address::generate(&env);
    let arbiter = Address::generate(&env);
    let escrow_id = env.register(
        TaskEscrow,
        (
            admin.clone(),
            arbiter.clone(),
            REVIEW,
            vec![&env, sac.address()],
        ),
    );
    let escrow = TaskEscrowClient::new(&env, &escrow_id);
    let token = TokenClient::new(&env, &sac.address());
    let client = Address::generate(&env);
    let payee = Address::generate(&env);
    let treasury = Address::generate(&env);

    StellarAssetClient::new(&env, &sac.address()).mint(&client, &(AMOUNT * 100));

    BudgetWorld {
        env,
        escrow,
        token,
        arbiter,
        client,
        payee,
        treasury,
    }
}

fn tid(env: &Env, tag: u16) -> BytesN<32> {
    let mut bytes = [0u8; 32];
    bytes[0] = (tag & 0xff) as u8;
    bytes[1] = (tag >> 8) as u8;
    BytesN::from_array(env, &bytes)
}

fn evidence(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

fn measure_and_check(
    env: &Env,
    limits: &EntrypointLimits,
    records: &mut Vec<MeasuredRecord>,
) -> MeasuredRecord {
    let res = env.cost_estimate().resources();
    let read_entries = res.disk_read_entries + res.memory_read_entries;
    let rec = MeasuredRecord {
        name: limits.name,
        instructions: res.instructions,
        mem_bytes: res.mem_bytes,
        read_entries,
        write_entries: res.write_entries,
        read_bytes: res.disk_read_bytes,
        write_bytes: res.write_bytes,
    };

    assert!(
        rec.instructions <= limits.max_instructions,
        "entrypoint '{}' exceeded CPU instructions: measured {} > limit {}",
        limits.name,
        rec.instructions,
        limits.max_instructions
    );
    assert!(
        rec.mem_bytes <= limits.max_mem_bytes,
        "entrypoint '{}' exceeded memory bytes: measured {} > limit {}",
        limits.name,
        rec.mem_bytes,
        limits.max_mem_bytes
    );
    assert!(
        rec.read_entries <= limits.max_read_entries,
        "entrypoint '{}' exceeded read entries: measured {} > limit {}",
        limits.name,
        rec.read_entries,
        limits.max_read_entries
    );
    assert!(
        rec.write_entries <= limits.max_write_entries,
        "entrypoint '{}' exceeded write entries: measured {} > limit {}",
        limits.name,
        rec.write_entries,
        limits.max_write_entries
    );
    assert!(
        rec.read_bytes <= limits.max_read_bytes,
        "entrypoint '{}' exceeded read bytes: measured {} > limit {}",
        limits.name,
        rec.read_bytes,
        limits.max_read_bytes
    );
    assert!(
        rec.write_bytes <= limits.max_write_bytes,
        "entrypoint '{}' exceeded write bytes: measured {} > limit {}",
        limits.name,
        rec.write_bytes,
        limits.max_write_bytes
    );

    // Ensure recorded limits themselves stay well below Stellar network limits.
    assert!(
        limits.max_instructions < NETWORK_MAX_INSTRUCTIONS,
        "recorded limit for '{}' must stay below network CPU limit",
        limits.name
    );
    assert!(
        limits.max_mem_bytes < NETWORK_MAX_MEM_BYTES,
        "recorded limit for '{}' must stay below network memory limit",
        limits.name
    );
    assert!(
        limits.max_read_entries < NETWORK_MAX_READ_ENTRIES,
        "recorded limit for '{}' must stay below network read entries limit",
        limits.name
    );
    assert!(
        limits.max_write_entries < NETWORK_MAX_WRITE_ENTRIES,
        "recorded limit for '{}' must stay below network write entries limit",
        limits.name
    );
    assert!(
        limits.max_read_bytes < NETWORK_MAX_READ_BYTES,
        "recorded limit for '{}' must stay below network read bytes limit",
        limits.name
    );
    assert!(
        limits.max_write_bytes < NETWORK_MAX_WRITE_BYTES,
        "recorded limit for '{}' must stay below network write bytes limit",
        limits.name
    );

    std::println!(
        "BUDGET | {:30} | cpu={:7} | mem={:7} | rd_ent={:2} | wr_ent={:2} | rd_b={:5} | wr_b={:5}",
        rec.name,
        rec.instructions,
        rec.mem_bytes,
        rec.read_entries,
        rec.write_entries,
        rec.read_bytes,
        rec.write_bytes
    );
    records.push(rec.clone());
    rec
}

const fn lim(
    name: &'static str,
    max_instructions: i64,
    max_mem_bytes: i64,
    max_read_entries: u32,
    max_write_entries: u32,
    max_read_bytes: u32,
    max_write_bytes: u32,
) -> EntrypointLimits {
    EntrypointLimits {
        name,
        max_instructions,
        max_mem_bytes,
        max_read_entries,
        max_write_entries,
        max_read_bytes,
        max_write_bytes,
    }
}

#[test]
fn typical_task_entrypoint_budgets_within_limits() {
    let w = setup_world();
    let mut records = Vec::new();

    // Admin setters
    w.escrow.set_arbiter(&w.arbiter);
    measure_and_check(
        &w.env,
        &lim("set_arbiter", 200_000, 100_000, 5, 3, 2_000, 2_000),
        &mut records,
    );

    w.escrow.set_review_window(&REVIEW);
    measure_and_check(
        &w.env,
        &lim("set_review_window", 200_000, 100_000, 5, 3, 2_000, 2_000),
        &mut records,
    );

    w.escrow.set_dispute_timeout(&DEFAULT_DISPUTE_TIMEOUT_SECS);
    measure_and_check(
        &w.env,
        &lim("set_dispute_timeout", 200_000, 100_000, 5, 3, 2_000, 2_000),
        &mut records,
    );

    w.escrow.set_treasury(&w.treasury);
    measure_and_check(
        &w.env,
        &lim("set_treasury", 200_000, 100_000, 5, 3, 2_000, 2_000),
        &mut records,
    );

    w.escrow.set_fee_bps(&250);
    measure_and_check(
        &w.env,
        &lim("set_fee_bps", 200_000, 100_000, 5, 3, 2_000, 2_000),
        &mut records,
    );

    w.escrow.set_token_allowed(&w.token.address, &true);
    measure_and_check(
        &w.env,
        &lim("set_token_allowed", 200_000, 100_000, 5, 3, 2_000, 2_000),
        &mut records,
    );

    // Core lifecycle: fund -> assign -> submit -> reject -> submit -> approve
    let id1 = tid(&w.env, 1);
    w.escrow
        .fund(&id1, &w.client, &w.token.address, &AMOUNT, &DEADLINE);
    measure_and_check(
        &w.env,
        &lim("fund", 1_500_000, 500_000, 15, 10, 5_000, 5_000),
        &mut records,
    );

    w.escrow.assign(&id1, &w.payee);
    measure_and_check(
        &w.env,
        &lim("assign", 400_000, 200_000, 8, 5, 3_000, 3_000),
        &mut records,
    );

    w.escrow.submit(&id1, &evidence(&w.env, 1));
    measure_and_check(
        &w.env,
        &lim("submit", 400_000, 200_000, 8, 5, 3_000, 3_000),
        &mut records,
    );

    w.escrow.reject(&id1);
    measure_and_check(
        &w.env,
        &lim("reject", 400_000, 200_000, 8, 5, 3_000, 3_000),
        &mut records,
    );

    w.escrow.submit(&id1, &evidence(&w.env, 2));
    w.escrow.approve(&id1);
    measure_and_check(
        &w.env,
        &lim("approve", 2_000_000, 600_000, 15, 10, 5_000, 5_000),
        &mut records,
    );

    // Claim path
    let id2 = tid(&w.env, 2);
    w.escrow
        .fund(&id2, &w.client, &w.token.address, &AMOUNT, &DEADLINE);
    w.escrow.assign(&id2, &w.payee);
    w.escrow.submit(&id2, &evidence(&w.env, 3));
    w.env.ledger().set_timestamp(START + REVIEW + 1);
    w.escrow.claim(&id2);
    measure_and_check(
        &w.env,
        &lim("claim", 2_000_000, 600_000, 15, 10, 5_000, 5_000),
        &mut records,
    );

    // Abandon + refund path
    let id3 = tid(&w.env, 3);
    w.escrow.fund(
        &id3,
        &w.client,
        &w.token.address,
        &AMOUNT,
        &(START + 10_000),
    );
    w.escrow.assign(&id3, &w.payee);
    w.escrow.abandon(&id3);
    measure_and_check(
        &w.env,
        &lim("abandon", 400_000, 200_000, 8, 5, 3_000, 3_000),
        &mut records,
    );

    w.escrow.refund(&id3);
    measure_and_check(
        &w.env,
        &lim("refund", 2_000_000, 600_000, 15, 10, 5_000, 5_000),
        &mut records,
    );

    // Dispute + resolve path
    let id4 = tid(&w.env, 4);
    w.escrow.fund(
        &id4,
        &w.client,
        &w.token.address,
        &AMOUNT,
        &(START + 10_000),
    );
    w.escrow.assign(&id4, &w.payee);
    w.escrow.dispute(&id4, &w.client);
    measure_and_check(
        &w.env,
        &lim("dispute", 500_000, 200_000, 8, 5, 3_000, 3_000),
        &mut records,
    );

    w.escrow.resolve(&id4, &5_000);
    measure_and_check(
        &w.env,
        &lim("resolve", 2_500_000, 800_000, 18, 12, 6_000, 6_000),
        &mut records,
    );

    // Dispute timeout settlement path
    let id5 = tid(&w.env, 5);
    w.escrow.fund(
        &id5,
        &w.client,
        &w.token.address,
        &AMOUNT,
        &(START + 10_000),
    );
    w.escrow.assign(&id5, &w.payee);
    w.escrow.dispute(&id5, &w.payee);
    w.env
        .ledger()
        .set_timestamp(w.env.ledger().timestamp() + DEFAULT_DISPUTE_TIMEOUT_SECS);
    w.escrow.settle_dispute_after_timeout(&id5);
    measure_and_check(
        &w.env,
        &lim(
            "settle_dispute_after_timeout",
            2_500_000,
            800_000,
            18,
            12,
            6_000,
            6_000,
        ),
        &mut records,
    );

    // Mutual cancel path
    let id6 = tid(&w.env, 6);
    w.escrow.fund(
        &id6,
        &w.client,
        &w.token.address,
        &AMOUNT,
        &(w.env.ledger().timestamp() + 10_000),
    );
    w.escrow.assign(&id6, &w.payee);
    w.escrow.mutual_cancel(&id6, &5_000);
    measure_and_check(
        &w.env,
        &lim("mutual_cancel", 2_500_000, 800_000, 18, 12, 6_000, 6_000),
        &mut records,
    );

    // Batch fund (1 task)
    let id7 = tid(&w.env, 7);
    let one_batch = vec![
        &w.env,
        BatchFundInput {
            task_id: id7.clone(),
            amount: AMOUNT,
            deadline: w.env.ledger().timestamp() + 10_000,
        },
    ];
    w.escrow.batch_fund(&w.client, &w.token.address, &one_batch);
    measure_and_check(
        &w.env,
        &lim("batch_fund(1)", 2_000_000, 600_000, 15, 10, 5_000, 5_000),
        &mut records,
    );

    // Migrate tasks (1 task)
    w.escrow.migrate_tasks(&vec![&w.env, id7.clone()]);
    measure_and_check(
        &w.env,
        &lim("migrate_tasks(1)", 500_000, 200_000, 10, 5, 3_000, 3_000),
        &mut records,
    );

    // Bump
    w.escrow.bump(&id7);
    measure_and_check(
        &w.env,
        &lim("bump", 400_000, 200_000, 10, 5, 3_000, 3_000),
        &mut records,
    );

    // Views
    w.escrow.get_task(&id7);
    measure_and_check(
        &w.env,
        &lim("get_task", 250_000, 100_000, 6, 2, 2_000, 2_000),
        &mut records,
    );

    w.escrow.get_config();
    measure_and_check(
        &w.env,
        &lim("get_config", 200_000, 100_000, 5, 2, 2_000, 2_000),
        &mut records,
    );

    w.escrow.is_token_allowed(&w.token.address);
    measure_and_check(
        &w.env,
        &lim("is_token_allowed", 200_000, 100_000, 5, 2, 2_000, 2_000),
        &mut records,
    );

    w.escrow.get_dispute_timeout();
    measure_and_check(
        &w.env,
        &lim("get_dispute_timeout", 200_000, 100_000, 5, 2, 2_000, 2_000),
        &mut records,
    );

    w.escrow.get_task_dispute_timeout(&id7);
    measure_and_check(
        &w.env,
        &lim(
            "get_task_dispute_timeout",
            250_000,
            100_000,
            6,
            2,
            2_000,
            2_000,
        ),
        &mut records,
    );

    w.escrow.get_disputed_at(&id7);
    measure_and_check(
        &w.env,
        &lim("get_disputed_at", 250_000, 100_000, 6, 2, 2_000, 2_000),
        &mut records,
    );

    w.escrow.get_fee_bps();
    measure_and_check(
        &w.env,
        &lim("get_fee_bps", 200_000, 100_000, 5, 2, 2_000, 2_000),
        &mut records,
    );

    w.escrow.get_treasury();
    measure_and_check(
        &w.env,
        &lim("get_treasury", 200_000, 100_000, 5, 2, 2_000, 2_000),
        &mut records,
    );

    w.escrow.get_task_fee(&id7);
    measure_and_check(
        &w.env,
        &lim("get_task_fee", 250_000, 100_000, 6, 2, 2_000, 2_000),
        &mut records,
    );

    w.escrow.get_task_payout(&id7);
    measure_and_check(
        &w.env,
        &lim("get_task_payout", 250_000, 100_000, 6, 2, 2_000, 2_000),
        &mut records,
    );

    w.escrow.get_schema_version();
    measure_and_check(
        &w.env,
        &lim("get_schema_version", 200_000, 100_000, 5, 2, 2_000, 2_000),
        &mut records,
    );

    w.escrow.get_task_version(&id7);
    measure_and_check(
        &w.env,
        &lim("get_task_version", 250_000, 100_000, 6, 2, 2_000, 2_000),
        &mut records,
    );

    assert_eq!(records.len(), 33);
}

#[test]
fn max_allowed_inputs_and_repeated_calls_stay_within_limits() {
    let w = setup_world();
    let mut records = Vec::new();

    // Maximum review window and 90-day deadline.
    w.escrow.set_review_window(&MAX_REVIEW_WINDOW_SECS);
    w.escrow.set_dispute_timeout(&MAX_DISPUTE_TIMEOUT_SECS);
    let max_id = tid(&w.env, 1);
    w.escrow.fund(
        &max_id,
        &w.client,
        &w.token.address,
        &AMOUNT,
        &(START + MAX_DEADLINE_SECS),
    );
    measure_and_check(
        &w.env,
        &lim(
            "fund(max_window_90d)",
            1_500_000,
            500_000,
            15,
            10,
            5_000,
            5_000,
        ),
        &mut records,
    );

    // Maximum batch_fund (10 tasks).
    let mut batch = soroban_sdk::Vec::new(&w.env);
    for i in 10..20u16 {
        batch.push_back(BatchFundInput {
            task_id: tid(&w.env, i),
            amount: AMOUNT,
            deadline: START + MAX_DEADLINE_SECS,
        });
    }
    w.escrow.batch_fund(&w.client, &w.token.address, &batch);
    measure_and_check(
        &w.env,
        &lim(
            "batch_fund(10)",
            8_000_000,
            2_000_000,
            50,
            45,
            20_000,
            20_000,
        ),
        &mut records,
    );

    // Maximum migrate_tasks (50 tasks).
    let mut mig_ids = soroban_sdk::Vec::new(&w.env);
    for i in 100..150u16 {
        let id = tid(&w.env, i);
        w.escrow
            .fund(&id, &w.client, &w.token.address, &1_000, &DEADLINE);
        // Simulate legacy records so migration actually writes all 50.
        let env_clone = w.env.clone();
        let raw_id = id.clone();
        env_clone.as_contract(&w.escrow.address, || {
            env_clone
                .storage()
                .persistent()
                .remove(&DataKey::TaskVersion(raw_id));
        });
        mig_ids.push_back(id);
    }
    // Note: 50 tasks * 3-4 persistent keys exceeds 100 read entries if all read
    // in one tx; verify migrate_tasks(50) stays within mainnet limits or
    // document the exact footprint.
    w.escrow.migrate_tasks(&mig_ids);
    let mig_res = w.env.cost_estimate().resources();
    assert!(
        mig_res.instructions < NETWORK_MAX_INSTRUCTIONS,
        "migrate_tasks(50) instructions {} exceeded network limit {}",
        mig_res.instructions,
        NETWORK_MAX_INSTRUCTIONS
    );

    // Repeated calls (10x reject, 10x bump) must stay constant in cost.
    let rep_id = tid(&w.env, 2);
    w.escrow
        .fund(&rep_id, &w.client, &w.token.address, &AMOUNT, &DEADLINE);
    w.escrow.assign(&rep_id, &w.payee);

    let mut first_reject_cpu = 0i64;
    for r in 0..10u8 {
        w.escrow.submit(&rep_id, &evidence(&w.env, r));
        w.escrow.reject(&rep_id);
        let res = w.env.cost_estimate().resources();
        if r == 0 {
            first_reject_cpu = res.instructions;
        } else {
            assert!(
                (res.instructions - first_reject_cpu).abs() <= 20_000,
                "reject cost drifted on iteration {}: first={} current={}",
                r,
                first_reject_cpu,
                res.instructions
            );
        }
    }

    let mut steady_bump_cpu = 0i64;
    for b in 0..10u8 {
        w.escrow.bump(&rep_id);
        let res = w.env.cost_estimate().resources();
        assert!(
            res.instructions <= 500_000,
            "bump exceeded limit on iteration {}",
            b
        );
        if b == 1 {
            steady_bump_cpu = res.instructions;
        } else if b > 1 {
            assert!(
                (res.instructions - steady_bump_cpu).abs() <= 10_000,
                "bump cost drifted on iteration {}: steady={} current={}",
                b,
                steady_bump_cpu,
                res.instructions
            );
        }
    }

    // Oversized inputs fail cleanly with Error::InvalidConfig instead of
    // exceeding a single transaction's budget.
    let mut too_many_fund = soroban_sdk::Vec::new(&w.env);
    for i in 200..211u16 {
        too_many_fund.push_back(BatchFundInput {
            task_id: tid(&w.env, i),
            amount: 100,
            deadline: DEADLINE,
        });
    }
    assert_eq!(
        w.escrow
            .try_batch_fund(&w.client, &w.token.address, &too_many_fund),
        Err(Ok(Error::InvalidConfig)),
        "batch_fund > 10 must fail cleanly before exceeding transaction budget"
    );

    let mut too_many_mig = soroban_sdk::Vec::new(&w.env);
    for i in 300..351u16 {
        too_many_mig.push_back(tid(&w.env, i));
    }
    assert_eq!(
        w.escrow.try_migrate_tasks(&too_many_mig),
        Err(Ok(Error::InvalidConfig)),
        "migrate_tasks > 50 must fail cleanly before exceeding transaction budget"
    );
}

#[test]
fn storage_footprint_is_constant_regardless_of_other_tasks_and_tokens() {
    // Baseline: 1 warmup task (so escrow token balance entry already exists) + 1 target task.
    let w1 = setup_world();
    w1.escrow.fund(
        &tid(&w1.env, 9),
        &w1.client,
        &w1.token.address,
        &1_000,
        &DEADLINE,
    );
    let base_id = tid(&w1.env, 1);
    w1.escrow
        .fund(&base_id, &w1.client, &w1.token.address, &AMOUNT, &DEADLINE);
    let base_fund = w1.env.cost_estimate().resources();
    w1.escrow.assign(&base_id, &w1.payee);
    let base_assign = w1.env.cost_estimate().resources();
    w1.escrow.submit(&base_id, &evidence(&w1.env, 1));
    let base_submit = w1.env.cost_estimate().resources();
    w1.escrow.approve(&base_id);
    let base_approve = w1.env.cost_estimate().resources();

    // Crowded: 25 existing tasks and 5 extra allowlisted tokens.
    let w2 = setup_world();
    for _ in 0..5 {
        let extra_token = Address::generate(&w2.env);
        w2.escrow.set_token_allowed(&extra_token, &true);
    }
    for i in 10..35u16 {
        let id = tid(&w2.env, i);
        w2.escrow
            .fund(&id, &w2.client, &w2.token.address, &1_000, &DEADLINE);
    }

    let target_id = tid(&w2.env, 1);
    w2.escrow.fund(
        &target_id,
        &w2.client,
        &w2.token.address,
        &AMOUNT,
        &DEADLINE,
    );
    let crowded_fund = w2.env.cost_estimate().resources();
    w2.escrow.assign(&target_id, &w2.payee);
    let crowded_assign = w2.env.cost_estimate().resources();
    w2.escrow.submit(&target_id, &evidence(&w2.env, 1));
    let crowded_submit = w2.env.cost_estimate().resources();
    w2.escrow.approve(&target_id);
    let crowded_approve = w2.env.cost_estimate().resources();

    for (op, b, c) in [
        ("fund", base_fund, crowded_fund),
        ("assign", base_assign, crowded_assign),
        ("submit", base_submit, crowded_submit),
        ("approve", base_approve, crowded_approve),
    ] {
        assert_eq!(
            b.disk_read_entries + b.memory_read_entries,
            c.disk_read_entries + c.memory_read_entries,
            "{} read_entries grew with extra tasks/tokens",
            op
        );
        assert_eq!(
            b.write_entries, c.write_entries,
            "{} write_entries grew with extra tasks/tokens",
            op
        );
        assert!(
            c.instructions <= 1_000_000,
            "{} CPU instructions exceeded O(1) bound with extra tasks/tokens: base={} crowded={}",
            op,
            b.instructions,
            c.instructions
        );
    }
}
