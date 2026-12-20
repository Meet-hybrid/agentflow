//! Resource and storage-footprint budget tests for every public entrypoint.
//!
//! Uses `soroban_sdk::Env` cost estimation (`budget()` and `resources()`) with
//! deterministic inputs (no wall-clock time). Every entrypoint has a recorded
//! upper limit well below Soroban's per-transaction network limits:
//! - CPU instructions: 100_000_000 (100M)
//! - Memory bytes:     41_943_040 (40 MiB)
//! - Read entries:     40
//! - Write entries:    25
//! - Read bytes:       200_000
//! - Write bytes:      66_560
//!
//! Expected storage key sets per entrypoint:
//! - Admin setters (`set_arbiter`, `set_review_window`, `set_dispute_timeout`, `set_token_allowed`):
//!   instance storage (`Config` / `DisputeTimeout` / `Token(token)`).
//! - `fund`: instance (`Config`, `Token(token)`, `DisputeTimeout`), persistent (`Task(id)`,
//!   `TaskDisputeTimeout(id)`), plus SAC token balance entries for `client` and contract.
//! - `fund_batch(N)`: instance (`Config`, `Token(token)`, `DisputeTimeout`), persistent
//!   (`Task(id_i)`, `TaskDisputeTimeout(id_i)` for `i in 0..N`), plus 1 pair of SAC token balances.
//! - `assign`, `submit`, `reject`, `abandon`: instance (`Config` via TTL/none), persistent (`Task(id)`).
//! - `approve`, `claim`, `refund`, `mutual_cancel`: persistent (`Task(id)`), plus SAC token balance entries.
//! - `dispute`: persistent (`Task(id)`, `TaskDisputedAt(id)`).
//! - `resolve`, `settle_dispute_after_timeout`: persistent (`Task(id)`, `TaskDisputedAt(id)`,
//!   `TaskDisputeTimeout(id)`), plus SAC token balance entries.
//! - Views (`get_task`, `get_config`, `is_token_allowed`, `get_dispute_timeout`,
//!   `get_task_dispute_timeout`, `get_disputed_at`) and `bump`: only the named key(s).

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Vec,
};

const START: u64 = 1_000_000;
const REVIEW: u64 = 3_600;
const DEADLINE: u64 = START + 86_400;
const AMOUNT: i128 = 5_000_000;

// Soroban network per-transaction limits (used to verify stated safety margins).
const NETWORK_CPU_LIMIT: u64 = 100_000_000;
const NETWORK_MEM_LIMIT: u64 = 41_943_040;
const NETWORK_READ_ENTRIES_LIMIT: u32 = 40;
const NETWORK_WRITE_ENTRIES_LIMIT: u32 = 25;
const NETWORK_READ_BYTES_LIMIT: u32 = 200_000;
const NETWORK_WRITE_BYTES_LIMIT: u32 = 66_560;

#[derive(Clone, Copy, Debug)]
struct BudgetLimit {
    cpu: u64,
    mem: u64,
    read_entries: u32,
    write_entries: u32,
    read_bytes: u32,
    write_bytes: u32,
}

#[derive(Clone, Copy, Debug)]
struct MeasuredCost {
    cpu: u64,
    mem: u64,
    read_entries: u32,
    write_entries: u32,
    read_bytes: u32,
    write_bytes: u32,
}

fn budget_env() -> Env {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    env.ledger().set_timestamp(START);
    env
}

struct Bench {
    env: Env,
    escrow: TaskEscrowClient<'static>,
    token: TokenClient<'static>,
    other_token: Address,
    arbiter: Address,
    client: Address,
    payee: Address,
}

fn setup_bench() -> Bench {
    let env = budget_env();
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer.clone());
    let other = env.register_stellar_asset_contract_v2(issuer);
    let admin = Address::generate(&env);
    let arbiter = Address::generate(&env);
    let id = env.register(
        TaskEscrow,
        (admin, arbiter.clone(), REVIEW, vec![&env, sac.address()]),
    );
    let client = Address::generate(&env);
    let payee = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address()).mint(&client, &(AMOUNT * 100));

    Bench {
        escrow: TaskEscrowClient::new(&env, &id),
        token: TokenClient::new(&env, &sac.address()),
        other_token: other.address(),
        arbiter,
        client,
        payee,
        env,
    }
}

fn tid(env: &Env, n: u8) -> BytesN<32> {
    BytesN::from_array(env, &[n; 32])
}

fn evidence(env: &Env) -> BytesN<32> {
    BytesN::from_array(env, &[0xee; 32])
}

fn measure<F: FnOnce()>(env: &Env, name: &str, limit: BudgetLimit, f: F) -> MeasuredCost {
    // Verify recorded limit itself stays below network limits.
    assert!(
        limit.cpu <= NETWORK_CPU_LIMIT
            && limit.mem <= NETWORK_MEM_LIMIT
            && limit.read_entries <= NETWORK_READ_ENTRIES_LIMIT
            && limit.write_entries <= NETWORK_WRITE_ENTRIES_LIMIT
            && limit.read_bytes <= NETWORK_READ_BYTES_LIMIT
            && limit.write_bytes <= NETWORK_WRITE_BYTES_LIMIT,
        "{name}: configured test limit exceeds network per-transaction limit"
    );

    env.cost_estimate().budget().reset_default();
    f();

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();
    let res = env.cost_estimate().resources();
    let measured = MeasuredCost {
        cpu,
        mem,
        read_entries: res.disk_read_entries + res.memory_read_entries,
        write_entries: res.write_entries,
        read_bytes: res.disk_read_bytes,
        write_bytes: res.write_bytes,
    };

    std::println!(
        "BUDGET {name:<32} cpu={:<9} mem={:<8} r_ent={:<2} w_ent={:<2} r_bytes={:<5} w_bytes={:<5}",
        measured.cpu,
        measured.mem,
        measured.read_entries,
        measured.write_entries,
        measured.read_bytes,
        measured.write_bytes
    );

    assert!(
        measured.cpu <= limit.cpu,
        "{name}: cpu {} exceeded limit {}",
        measured.cpu,
        limit.cpu
    );
    assert!(
        measured.mem <= limit.mem,
        "{name}: mem {} exceeded limit {}",
        measured.mem,
        limit.mem
    );
    assert!(
        measured.read_entries <= limit.read_entries,
        "{name}: read_entries {} exceeded limit {}",
        measured.read_entries,
        limit.read_entries
    );
    assert!(
        measured.write_entries <= limit.write_entries,
        "{name}: write_entries {} exceeded limit {}",
        measured.write_entries,
        limit.write_entries
    );
    assert!(
        measured.read_bytes <= limit.read_bytes,
        "{name}: read_bytes {} exceeded limit {}",
        measured.read_bytes,
        limit.read_bytes
    );
    assert!(
        measured.write_bytes <= limit.write_bytes,
        "{name}: write_bytes {} exceeded limit {}",
        measured.write_bytes,
        limit.write_bytes
    );

    measured
}

const ADMIN_LIMIT: BudgetLimit = BudgetLimit {
    cpu: 5_000_000,
    mem: 2_000_000,
    read_entries: 5,
    write_entries: 3,
    read_bytes: 10_000,
    write_bytes: 5_000,
};

const VIEW_LIMIT: BudgetLimit = BudgetLimit {
    cpu: 5_000_000,
    mem: 2_000_000,
    read_entries: 5,
    write_entries: 2,
    read_bytes: 10_000,
    write_bytes: 5_000,
};

const TASK_WRITE_LIMIT: BudgetLimit = BudgetLimit {
    cpu: 10_000_000,
    mem: 4_000_000,
    read_entries: 8,
    write_entries: 5,
    read_bytes: 20_000,
    write_bytes: 10_000,
};

const TOKEN_OP_LIMIT: BudgetLimit = BudgetLimit {
    cpu: 20_000_000,
    mem: 8_000_000,
    read_entries: 15,
    write_entries: 10,
    read_bytes: 35_000,
    write_bytes: 15_000,
};

const BATCH_10_LIMIT: BudgetLimit = BudgetLimit {
    cpu: 50_000_000,
    mem: 20_000_000,
    read_entries: 35,
    write_entries: 25,
    read_bytes: 80_000,
    write_bytes: 40_000,
};

#[test]
fn budget_every_public_entrypoint_typical_task() {
    let b = setup_bench();

    // Admin setters
    measure(&b.env, "set_arbiter", ADMIN_LIMIT, || {
        b.escrow.set_arbiter(&b.arbiter);
    });
    measure(&b.env, "set_review_window", ADMIN_LIMIT, || {
        b.escrow.set_review_window(&REVIEW);
    });
    measure(&b.env, "set_dispute_timeout", ADMIN_LIMIT, || {
        b.escrow.set_dispute_timeout(&DEFAULT_DISPUTE_TIMEOUT_SECS);
    });
    measure(&b.env, "set_token_allowed", ADMIN_LIMIT, || {
        b.escrow.set_token_allowed(&b.other_token, &true);
    });

    // Typical lifecycle: fund -> assign -> submit -> reject -> submit -> approve
    let id1 = tid(&b.env, 1);
    measure(&b.env, "fund", TOKEN_OP_LIMIT, || {
        b.escrow
            .fund(&id1, &b.client, &b.token.address, &AMOUNT, &DEADLINE);
    });
    measure(&b.env, "assign", TASK_WRITE_LIMIT, || {
        b.escrow.assign(&id1, &b.payee);
    });
    measure(&b.env, "submit", TASK_WRITE_LIMIT, || {
        b.escrow.submit(&id1, &evidence(&b.env));
    });
    measure(&b.env, "reject", TASK_WRITE_LIMIT, || {
        b.escrow.reject(&id1);
    });
    b.escrow.submit(&id1, &evidence(&b.env));
    measure(&b.env, "approve", TOKEN_OP_LIMIT, || {
        b.escrow.approve(&id1);
    });

    // Claim after review window
    let id2 = tid(&b.env, 2);
    b.escrow
        .fund(&id2, &b.client, &b.token.address, &AMOUNT, &DEADLINE);
    b.escrow.assign(&id2, &b.payee);
    b.escrow.submit(&id2, &evidence(&b.env));
    b.env.ledger().set_timestamp(START + REVIEW);
    measure(&b.env, "claim", TOKEN_OP_LIMIT, || {
        b.escrow.claim(&id2);
    });

    // Abandon & refund
    let id3 = tid(&b.env, 3);
    b.env.ledger().set_timestamp(START);
    b.escrow
        .fund(&id3, &b.client, &b.token.address, &AMOUNT, &DEADLINE);
    b.escrow.assign(&id3, &b.payee);
    measure(&b.env, "abandon", TASK_WRITE_LIMIT, || {
        b.escrow.abandon(&id3);
    });
    measure(&b.env, "refund", TOKEN_OP_LIMIT, || {
        b.escrow.refund(&id3);
    });

    // Dispute & resolve
    let id4 = tid(&b.env, 4);
    b.escrow
        .fund(&id4, &b.client, &b.token.address, &AMOUNT, &DEADLINE);
    b.escrow.assign(&id4, &b.payee);
    measure(&b.env, "dispute", TASK_WRITE_LIMIT, || {
        b.escrow.dispute(&id4, &b.client);
    });
    measure(&b.env, "resolve", TOKEN_OP_LIMIT, || {
        b.escrow.resolve(&id4, &5_000);
    });

    // Dispute & settle_dispute_after_timeout
    let id5 = tid(&b.env, 5);
    b.escrow
        .fund(&id5, &b.client, &b.token.address, &AMOUNT, &DEADLINE);
    b.escrow.assign(&id5, &b.payee);
    b.escrow.dispute(&id5, &b.client);
    b.env
        .ledger()
        .set_timestamp(START + DEFAULT_DISPUTE_TIMEOUT_SECS);
    measure(
        &b.env,
        "settle_dispute_after_timeout",
        TOKEN_OP_LIMIT,
        || {
            b.escrow.settle_dispute_after_timeout(&id5);
        },
    );

    // Mutual cancel
    let id6 = tid(&b.env, 6);
    b.env.ledger().set_timestamp(START);
    b.escrow
        .fund(&id6, &b.client, &b.token.address, &AMOUNT, &DEADLINE);
    b.escrow.assign(&id6, &b.payee);
    measure(&b.env, "mutual_cancel", TOKEN_OP_LIMIT, || {
        b.escrow.mutual_cancel(&id6, &5_000);
    });

    // Batch fund (1 task)
    let id7 = tid(&b.env, 7);
    let batch1 = vec![
        &b.env,
        BatchFundItem {
            task_id: id7,
            amount: AMOUNT,
            deadline: DEADLINE,
        },
    ];
    measure(&b.env, "fund_batch_1", TOKEN_OP_LIMIT, || {
        b.escrow.fund_batch(&b.client, &b.token.address, &batch1);
    });

    // Views & bump
    measure(&b.env, "get_task", VIEW_LIMIT, || {
        b.escrow.get_task(&id4);
    });
    measure(&b.env, "get_config", VIEW_LIMIT, || {
        b.escrow.get_config();
    });
    measure(&b.env, "is_token_allowed", VIEW_LIMIT, || {
        b.escrow.is_token_allowed(&b.token.address);
    });
    measure(&b.env, "get_dispute_timeout", VIEW_LIMIT, || {
        b.escrow.get_dispute_timeout();
    });
    measure(&b.env, "get_task_dispute_timeout", VIEW_LIMIT, || {
        b.escrow.get_task_dispute_timeout(&id4);
    });
    measure(&b.env, "get_disputed_at", VIEW_LIMIT, || {
        b.escrow.get_disputed_at(&id4);
    });
    measure(&b.env, "bump", VIEW_LIMIT, || {
        b.escrow.bump(&id4);
    });
}

#[test]
fn budget_largest_allowed_inputs_and_constant_cost_footprint() {
    let b = setup_bench();

    // Max review window and 90-day deadline.
    b.escrow.set_review_window(&MAX_REVIEW_WINDOW_SECS);
    let max_deadline = START + MAX_DEADLINE_SECS;

    // Max batch size (10 tasks) at 90-day deadline.
    let mut batch10 = Vec::new(&b.env);
    for i in 0..10u8 {
        batch10.push_back(BatchFundItem {
            task_id: tid(&b.env, 100 + i),
            amount: AMOUNT,
            deadline: max_deadline,
        });
    }
    measure(&b.env, "fund_batch_10_max", BATCH_10_LIMIT, || {
        b.escrow.fund_batch(&b.client, &b.token.address, &batch10);
    });

    // Populate 20 more tasks and extra allowlisted tokens to verify O(1) footprint
    // (calls must not scan all tasks or all token balances).
    for i in 0..20u8 {
        let extra_id = tid(&b.env, 150 + i);
        b.escrow.fund(
            &extra_id,
            &b.client,
            &b.token.address,
            &1_000,
            &max_deadline,
        );
    }
    b.escrow.set_token_allowed(&b.other_token, &true);

    let probe_id = tid(&b.env, 100);
    let assign_cost = measure(&b.env, "assign_with_30_tasks", TASK_WRITE_LIMIT, || {
        b.escrow.assign(&probe_id, &b.payee);
    });
    assert!(
        assign_cost.read_entries <= 5 && assign_cost.write_entries <= 2,
        "assign footprint grew with task count: {:?}",
        assign_cost
    );

    // Repeated calls (get_task, bump) stay constant in cost.
    let get1 = measure(&b.env, "get_task_1", VIEW_LIMIT, || {
        b.escrow.get_task(&probe_id);
    });
    let get2 = measure(&b.env, "get_task_2", VIEW_LIMIT, || {
        b.escrow.get_task(&probe_id);
    });
    assert_eq!(get1.read_entries, get2.read_entries);
    assert_eq!(get1.write_entries, get2.write_entries);

    let bump1 = measure(&b.env, "bump_1", VIEW_LIMIT, || {
        b.escrow.bump(&probe_id);
    });
    let bump2 = measure(&b.env, "bump_2", VIEW_LIMIT, || {
        b.escrow.bump(&probe_id);
    });
    assert_eq!(bump1.read_entries, bump2.read_entries);
    assert_eq!(bump1.write_entries, bump2.write_entries);
}

#[test]
fn budget_rejects_oversized_batch_for_one_transaction() {
    let b = setup_bench();
    let mut oversized = Vec::new(&b.env);
    for i in 0..=MAX_BATCH_FUND {
        oversized.push_back(BatchFundItem {
            task_id: tid(&b.env, 200 + i as u8),
            amount: 1_000,
            deadline: START + MAX_DEADLINE_SECS,
        });
    }
    let res = b
        .escrow
        .try_fund_batch(&b.client, &b.token.address, &oversized);
    assert_eq!(
        res,
        Err(Ok(Error::InvalidBatchSize)),
        "batch of {} tasks exceeds MAX_BATCH_FUND ({}) for one transaction",
        oversized.len(),
        MAX_BATCH_FUND
    );
}
