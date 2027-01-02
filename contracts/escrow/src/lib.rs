//! AgentFlow task escrow.
//!
//! Holds a client's bounty for one task and releases it only through the
//! paths below. The contract never judges whether work is correct; it only
//! enforces who may move the money and when.
//!
//! ```text
//!            fund (client)
//!   (none) ───────────────▶ Funded ──refund (client)──────────────▶ Refunded
//!                             │ ▲ top_up (client, before deadline):
//!                             └─┘ raises the reward, stays Funded
//!                             │  ▲
//!              assign (client)│  │abandon (payee)
//!                             ▼  │
//!                           Assigned ──refund after deadline* (client)▶ Refunded
//!                             │  ▲
//!      submit (payee, ≤ deadline)│  │reject (client, within review window)
//!                             ▼  │
//!                           Submitted ──approve (client)────────────▶ Released
//!                                     ──claim after review window (payee)▶ Released
//!
//!   Assigned | Submitted ──dispute (client or payee)──▶ Disputed
//!   Disputed ──resolve(payee_bps) (task's arbiter)────▶ Resolved
//!   Disputed ──settle_dispute_after_timeout (anyone, after the
//!              dispute timeout, fixed 50/50 split)────▶ Resolved
//!
//!   Assigned | Submitted ──mutual_cancel(payee_bps) (client and payee)──▶ Cancelled
//!
//!   * and, after a rejection, only once the payee has had one full review
//!     window to dispute it.
//! ```
//!
//! Authorization: every state change requires the signature of the party
//! named above (`require_auth`), except the dispute-timeout settlement:
//! once the timeout has passed its outcome is fixed, so anyone may trigger
//! it and the caller cannot redirect the funds. The arbiter, review window,
//! dispute timeout, protocol fee and treasury are copied into each task when
//! it is funded, so the admin cannot change the rules for money already in
//! escrow. The admin can only change those settings and the token allowlist
//! for future tasks; it has no function that moves escrowed funds.
//!
//! Upgrades: the admin can replace this code, but only 24 hours after
//! proposing the new WASM on-chain. New code can change any rule here,
//! including for money already in escrow, so users trust the admin with it.
//!
//! Pause: the admin can pause the contract during an incident. While
//! paused, `fund`, `top_up`, `assign` and `submit` (and their batch and
//! milestone versions) fail with `Paused`, so no new work starts; every path that pays
//! out or freezes money (refund, approve, claim, reject, abandon, dispute,
//! resolve, mutual cancel, the timeout settlement) keeps working, so a pause never traps
//! funds.
//!
//! Safety: each task id can be funded once (no replay), every payout moves
//! the task to a terminal state and records payout amounts before any token
//! transfer (no double payment), and Soroban forbids re-entering a contract
//! during its own execution.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN,
    ContractExecutable, Env, Vec,
};

/// Basis points in 100%.
pub const BPS_DENOMINATOR: u32 = 10_000;
/// Maximum protocol fee in basis points (5%).
pub const MAX_FEE_BPS: u32 = 500;
/// Default protocol fee in basis points (disabled).
pub const DEFAULT_FEE_BPS: u32 = 0;
/// Schema version assumed for legacy task records stored without a version key.
pub const LEGACY_SCHEMA_VERSION: u32 = 1;
/// Current schema version written by this contract for new and migrated records.
pub const CURRENT_SCHEMA_VERSION: u32 = 2;
/// Maximum number of task ids accepted by a single `migrate_tasks` call.
pub const MAX_MIGRATION_BATCH: u32 = 50;
/// Maximum number of tasks accepted by a single `batch_fund` call.
pub const MAX_FUND_BATCH: u32 = 10;
/// Longest allowed time between funding and the submission deadline.
pub const MAX_DEADLINE_SECS: u64 = 90 * 24 * 60 * 60;
/// Review window bounds (seconds).
pub const MIN_REVIEW_WINDOW_SECS: u64 = 60;
pub const MAX_REVIEW_WINDOW_SECS: u64 = 30 * 24 * 60 * 60;
/// Dispute timeout bounds and default (seconds): how long the arbiter has
/// to rule before anyone may settle a dispute with the default split.
pub const MIN_DISPUTE_TIMEOUT_SECS: u64 = 24 * 60 * 60;
pub const MAX_DISPUTE_TIMEOUT_SECS: u64 = 90 * 24 * 60 * 60;
pub const DEFAULT_DISPUTE_TIMEOUT_SECS: u64 = 30 * 24 * 60 * 60;
/// Payee share, in basis points, of a dispute-timeout settlement (50/50).
pub const TIMEOUT_PAYEE_BPS: u32 = 5_000;
/// Maximum number of task IDs accepted by a single batch view.
pub const MAX_TASKS_PER_LOOKUP: u32 = 25;
/// Minimum delay between an admin proposal and a contract upgrade.
pub const UPGRADE_TIMELOCK_SECS: u64 = 24 * 60 * 60;

// Ledgers close roughly every 5 seconds.
const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 120 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    TaskExists = 1,
    TaskNotFound = 2,
    InvalidAmount = 3,
    TokenNotAllowed = 4,
    InvalidDeadline = 5,
    InvalidState = 6,
    DeadlinePassed = 7,
    DeadlineNotPassed = 8,
    ReviewWindowOpen = 9,
    InvalidBps = 10,
    NotParty = 11,
    InvalidPayee = 12,
    InvalidConfig = 13,
    ReviewWindowClosed = 14,
    DisputeTimeoutNotPassed = 15,
    TreasuryNotSet = 16,
    UnsupportedSchemaVersion = 17,
    InvalidTaskRecord = 18,
    NoPendingAdmin = 19,
    InvalidAdmin = 20,
    InvalidSchedule = 21,
    InvalidMilestoneState = 22,
    InvalidMilestoneIndex = 23,
    Paused = 24,
    UpgradeNotProposed = 25,
    UpgradeTooEarly = 26,
    BatchTooLarge = 27,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum TaskState {
    Funded = 0,
    Assigned = 1,
    Submitted = 2,
    Released = 3,
    Refunded = 4,
    Disputed = 5,
    Resolved = 6,
    /// Closed by the client and payee together (`mutual_cancel`).
    Cancelled = 7,
}

/// Configuration as `get_config` reports it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub admin: Address,
    pub arbiter: Address,
    pub review_window: u64,
    /// True while the admin has paused new work (see `pause`).
    pub paused: bool,
}

/// Configuration as stored under `DataKey::Config`. Kept to the fields it
/// had at first deployment, so stored configuration keeps loading; newer
/// settings such as the pause flag live under their own keys.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct StoredConfig {
    admin: Address,
    arbiter: Address,
    review_window: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Task {
    pub client: Address,
    pub token: Address,
    pub amount: i128,
    /// Ledger timestamp after which the payee can no longer submit.
    pub deadline: u64,
    /// Snapshot of the configured arbiter when the task was funded.
    pub arbiter: Address,
    /// Snapshot of the configured review window when the task was funded.
    pub review_window: u64,
    pub payee: Option<Address>,
    /// sha256 of the off-chain submission evidence.
    pub evidence: Option<BytesN<32>>,
    pub submitted_at: u64,
    pub rejections: u32,
    /// When the last rejection happened; the payee gets one review window
    /// from then to dispute before the client can refund.
    pub rejected_at: u64,
    pub state: TaskState,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeSnapshot {
    pub fee_bps: u32,
    pub treasury: Option<Address>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutRecord {
    pub payee_amount: i128,
    pub client_amount: i128,
    pub fee_amount: i128,
    pub treasury: Option<Address>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchFundInput {
    pub task_id: BytesN<32>,
    pub amount: i128,
    pub deadline: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationReport {
    pub migrated: u32,
    pub skipped: u32,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    PendingAdmin,
    Schedule(BytesN<32>),
    Config,
    Token(Address),
    Task(BytesN<32>),
    /// Admin-set dispute timeout for future tasks (instance storage).
    /// Absent until the admin sets it; the default applies meanwhile.
    /// Its own key, rather than a `Config` field, so configuration stored
    /// before this setting existed keeps loading.
    DisputeTimeout,
    /// A task's dispute-timeout snapshot, taken when it was funded
    /// (persistent storage). Its own key, rather than a `Task` field, so
    /// tasks stored before this setting existed keep loading; a missing
    /// snapshot means the default timeout.
    TaskDisputeTimeout(BytesN<32>),
    /// When a task entered `Disputed` (persistent storage), under its own
    /// key for the same reason. Absent for tasks that have never been
    /// disputed, and for tasks already disputed before this was recorded.
    TaskDisputedAt(BytesN<32>),
    /// Admin-set treasury address for protocol fees on future tasks
    /// (instance storage). Its own key so existing `Config` keeps loading.
    Treasury,
    /// Admin-set protocol fee in basis points (0..=MAX_FEE_BPS) for future
    /// tasks (instance storage). Absent means 0 (disabled).
    FeeBps,
    /// A task's fee and treasury snapshot, taken when it was funded
    /// (persistent storage). Absent means 0 bps and no treasury.
    TaskFee(BytesN<32>),
    /// Final payout amounts saved before any token transfer (persistent
    /// storage). Absent until the task enters a terminal state.
    TaskPayout(BytesN<32>),
    /// Contract storage schema version (instance storage). Fresh contracts
    /// start at `CURRENT_SCHEMA_VERSION`; absent means `LEGACY_SCHEMA_VERSION`.
    SchemaVersion,
    /// Per-task record schema version (persistent storage). Absent means
    /// `LEGACY_SCHEMA_VERSION` (1).
    TaskVersion(BytesN<32>),
    /// Set while the admin has paused new work (instance storage). Absent
    /// means not paused, which is also how configuration stored before the
    /// pause existed loads.
    Paused,
    UpgradeProposal,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeProposal {
    pub wasm_hash: BytesN<32>,
    /// Earliest ledger time the upgrade can be executed.
    pub executable_at: u64,
}

#[contractevent]
pub struct UpgradeProposed {
    #[topic]
    pub wasm_hash: BytesN<32>,
    pub executable_at: u64,
}

#[contractevent]
pub struct UpgradeExecuted {
    #[topic]
    pub wasm_hash: BytesN<32>,
}

#[contractevent]
pub struct UpgradeCancelled {
    #[topic]
    pub wasm_hash: BytesN<32>,
}

// ---------------------------------------------------------------------------
// Events. The task id is always the first topic after the event name, so an
// indexer can filter one task's history.
// ---------------------------------------------------------------------------

/// The admin paused new work. Admin events carry no task id.
#[contractevent]
pub struct ContractPaused {
    pub admin: Address,
}

/// The admin resumed new work.
#[contractevent]
pub struct ContractUnpaused {
    pub admin: Address,
}

#[contractevent]
pub struct Funded {
    #[topic]
    pub task_id: BytesN<32>,
    pub client: Address,
    pub token: Address,
    pub amount: i128,
    pub deadline: u64,
}

#[contractevent]
pub struct RewardIncreased {
    #[topic]
    pub task_id: BytesN<32>,
    /// How much this top-up added.
    pub amount: i128,
    /// The task's reward after the top-up.
    pub total: i128,
}

#[contractevent]
pub struct BatchFunded {
    #[topic]
    pub task_id: BytesN<32>,
    pub client: Address,
    pub token: Address,
    pub amount: i128,
    pub deadline: u64,
    pub batch_index: u32,
    pub batch_size: u32,
}

#[contractevent]
pub struct Assigned {
    #[topic]
    pub task_id: BytesN<32>,
    pub payee: Address,
}

#[contractevent]
pub struct Submitted {
    #[topic]
    pub task_id: BytesN<32>,
    pub evidence: BytesN<32>,
    pub submitted_at: u64,
}

#[contractevent]
pub struct DeadlineExtended {
    #[topic]
    pub task_id: BytesN<32>,
    pub new_deadline: u64,
}

#[contractevent]
pub struct Rejected {
    #[topic]
    pub task_id: BytesN<32>,
    pub rejections: u32,
}

#[contractevent]
pub struct Abandoned {
    #[topic]
    pub task_id: BytesN<32>,
    pub payee: Address,
}

#[contractevent]
pub struct Released {
    #[topic]
    pub task_id: BytesN<32>,
    pub payee: Address,
    pub amount: i128,
    pub fee_amount: i128,
    pub treasury: Option<Address>,
    pub by_timeout: bool,
}

#[contractevent]
pub struct Refunded {
    #[topic]
    pub task_id: BytesN<32>,
    pub client: Address,
    pub amount: i128,
    pub fee_amount: i128,
    pub treasury: Option<Address>,
}

#[contractevent]
pub struct Disputed {
    #[topic]
    pub task_id: BytesN<32>,
    pub by: Address,
}

#[contractevent]
pub struct Resolved {
    #[topic]
    pub task_id: BytesN<32>,
    pub payee_amount: i128,
    pub client_amount: i128,
    pub fee_amount: i128,
    pub treasury: Option<Address>,
    pub payee_bps: u32,
    /// True when the dispute timeout, not the arbiter, settled the task;
    /// `payee_bps` is then always the default 50/50 split.
    pub by_timeout: bool,
}

#[contractevent]
pub struct MutuallyCancelled {
    #[topic]
    pub task_id: BytesN<32>,
    pub payee_amount: i128,
    pub client_amount: i128,
    pub fee_amount: i128,
    pub treasury: Option<Address>,
    pub payee_bps: u32,
    pub state: TaskState,
}

#[contractevent]
pub struct TaskMigrated {
    #[topic]
    pub task_id: BytesN<32>,
    pub from_version: u32,
    pub to_version: u32,
}

#[contractevent]
pub struct TasksMigrated {
    pub batch_size: u32,
    pub migrated: u32,
    pub skipped: u32,
    pub to_version: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Milestone {
    pub amount: i128,
    pub deadline: u64,
    pub state: TaskState,
    pub evidence: Option<BytesN<32>>,
    pub submitted_at: u64,
    pub rejections: u32,
    pub rejected_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Schedule {
    pub stages: soroban_sdk::Vec<Milestone>,
    pub paid_total: i128,
}

#[contractevent]
pub struct MilestoneChanged {
    #[topic]
    pub task_id: BytesN<32>,
    #[topic]
    pub index: u32,
    pub stage: Milestone,
}

fn schedule(env: &Env, id: &BytesN<32>) -> Option<Schedule> {
    env.storage()
        .persistent()
        .get(&DataKey::Schedule(id.clone()))
}

impl Schedule {
    fn save(&self, env: &Env, id: &BytesN<32>) {
        save_persistent(env, &DataKey::Schedule(id.clone()), self);
    }
    fn update(&mut self, env: &Env, id: &BytesN<32>, index: u32, stage: Milestone) {
        self.stages.set(index, stage.clone());
        MilestoneChanged {
            task_id: id.clone(),
            index,
            stage,
        }
        .publish(env);
    }
    // Task-wide transitions affect only outstanding stages.
    fn transition(&mut self, env: &Env, id: &BytesN<32>, state: TaskState) {
        for i in 0..self.stages.len() {
            let mut stage = self.stages.get_unchecked(i);
            if stage.state == TaskState::Released {
                continue;
            }
            stage.state = state;
            self.update(env, id, i, stage);
        }
        self.save(env, id);
    }
}

fn active_stage(
    env: &Env,
    id: &BytesN<32>,
    index: u32,
    state: TaskState,
) -> Result<(Task, Schedule, Milestone), Error> {
    let task = load(env, id)?;
    let book = schedule(env, id).ok_or(Error::InvalidSchedule)?;
    let stage = book.stages.get(index).ok_or(Error::InvalidMilestoneIndex)?;
    if task.state != TaskState::Assigned || stage.state != state {
        return Err(Error::InvalidMilestoneState);
    }
    Ok((task, book, stage))
}

#[contractevent]
pub struct AdminProposed {
    pub admin: Address,
    pub proposed: Address,
}

#[contractevent]
pub struct AdminCancelled {
    pub admin: Address,
    pub proposed: Address,
}

#[contractevent]
pub struct AdminAccepted {
    pub previous: Address,
    pub admin: Address,
}

#[contract]
pub struct TaskEscrow;

#[contractimpl]
impl TaskEscrow {
    /// Runs once, atomically with deployment, so the configuration cannot be
    /// front-run by another caller.
    pub fn __constructor(
        env: Env,
        admin: Address,
        arbiter: Address,
        review_window: u64,
        tokens: soroban_sdk::Vec<Address>,
    ) -> Result<(), Error> {
        check_review_window(review_window)?;
        env.storage().instance().set(
            &DataKey::Config,
            &StoredConfig {
                admin,
                arbiter,
                review_window,
            },
        );
        storage::set_schema_version(&env, CURRENT_SCHEMA_VERSION);
        for token in tokens.iter() {
            env.storage().instance().set(&DataKey::Token(token), &true);
        }
        Ok(())
    }

    // ----- Admin (future tasks only) ---------------------------------------

    pub fn pending_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAdmin)
    }

    /// A new proposal supersedes the previous candidate.
    pub fn propose_admin(env: Env, proposed: Address) -> Result<(), Error> {
        let admin = config(&env).admin;
        admin.require_auth();
        if proposed == admin || proposed == env.current_contract_address() {
            return Err(Error::InvalidAdmin);
        }
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, &proposed);
        AdminProposed { admin, proposed }.publish(&env);
        Ok(())
    }

    pub fn cancel_admin_transfer(env: Env) -> Result<(), Error> {
        let admin = config(&env).admin;
        admin.require_auth();
        let proposed = Self::pending_admin(env.clone()).ok_or(Error::NoPendingAdmin)?;
        env.storage().instance().remove(&DataKey::PendingAdmin);
        AdminCancelled { admin, proposed }.publish(&env);
        Ok(())
    }

    pub fn accept_admin(env: Env) -> Result<(), Error> {
        let admin = Self::pending_admin(env.clone()).ok_or(Error::NoPendingAdmin)?;
        admin.require_auth();
        let mut cfg = config(&env);
        let previous = core::mem::replace(&mut cfg.admin, admin.clone());
        env.storage().instance().set(&DataKey::Config, &cfg);
        env.storage().instance().remove(&DataKey::PendingAdmin);
        AdminAccepted { previous, admin }.publish(&env);
        Ok(())
    }

    pub fn set_arbiter(env: Env, arbiter: Address) {
        let mut config = config(&env);
        config.admin.require_auth();
        config.arbiter = arbiter;
        env.storage().instance().set(&DataKey::Config, &config);
    }

    pub fn set_review_window(env: Env, review_window: u64) -> Result<(), Error> {
        let mut config = config(&env);
        config.admin.require_auth();
        check_review_window(review_window)?;
        config.review_window = review_window;
        env.storage().instance().set(&DataKey::Config, &config);
        Ok(())
    }

    /// Sets how long (in seconds, 1 to 90 days) the arbiter has to rule on
    /// a dispute before anyone may settle it 50/50. Applies to tasks funded
    /// after this call; each funded task keeps its own snapshot.
    pub fn set_dispute_timeout(env: Env, dispute_timeout: u64) -> Result<(), Error> {
        config(&env).admin.require_auth();
        check_dispute_timeout(dispute_timeout)?;
        env.storage()
            .instance()
            .set(&DataKey::DisputeTimeout, &dispute_timeout);
        Ok(())
    }

    /// Stops new work: while paused, `fund`, `top_up`, `assign` and `submit` fail
    /// with `Paused`. Everything that pays out or freezes escrowed money
    /// keeps working, so no funds are locked by a pause. Pausing an already
    /// paused contract is allowed and changes nothing but the event.
    pub fn pause(env: Env) {
        let admin = config(&env).admin;
        admin.require_auth();
        env.storage().instance().set(&DataKey::Paused, &true);
        ContractPaused { admin }.publish(&env);
    }

    /// Resumes new work after `pause`.
    pub fn unpause(env: Env) {
        let admin = config(&env).admin;
        admin.require_auth();
        env.storage().instance().remove(&DataKey::Paused);
        ContractUnpaused { admin }.publish(&env);
    }

    /// Sets the treasury address that receives protocol fees for tasks funded
    /// after this call. Rejects the escrow contract's own address so fees
    /// cannot be locked inside the escrow.
    pub fn set_treasury(env: Env, treasury: Address) -> Result<(), Error> {
        config(&env).admin.require_auth();
        if treasury == env.current_contract_address() {
            return Err(Error::InvalidConfig);
        }
        env.storage().instance().set(&DataKey::Treasury, &treasury);
        Ok(())
    }

    /// Sets the protocol fee in basis points (0 to `MAX_FEE_BPS`, i.e. 0% to
    /// 5%). Zero disables fees. A treasury must be set before enabling a
    /// non-zero fee. Applies to tasks funded after this call; each funded
    /// task keeps its own snapshot.
    pub fn set_fee_bps(env: Env, fee_bps: u32) -> Result<(), Error> {
        config(&env).admin.require_auth();
        if fee_bps > MAX_FEE_BPS {
            return Err(Error::InvalidBps);
        }
        if fee_bps > 0 && !env.storage().instance().has(&DataKey::Treasury) {
            return Err(Error::TreasuryNotSet);
        }
        env.storage().instance().set(&DataKey::FeeBps, &fee_bps);
        Ok(())
    }

    pub fn set_token_allowed(env: Env, token: Address, allowed: bool) {
        config(&env).admin.require_auth();
        if allowed {
            env.storage().instance().set(&DataKey::Token(token), &true);
        } else {
            env.storage().instance().remove(&DataKey::Token(token));
        }
    }

    /// The upgrade waiting to be executed, if any.
    pub fn pending_upgrade(env: Env) -> Option<UpgradeProposal> {
        env.storage().instance().get(&DataKey::UpgradeProposal)
    }

    /// Proposes a contract WASM update. A new proposal restarts the timelock.
    pub fn propose_upgrade(env: Env, wasm_hash: BytesN<32>) {
        config(&env).admin.require_auth();
        let executable_at = env.ledger().timestamp() + UPGRADE_TIMELOCK_SECS;
        env.storage().instance().set(
            &DataKey::UpgradeProposal,
            &UpgradeProposal {
                wasm_hash: wasm_hash.clone(),
                executable_at,
            },
        );
        UpgradeProposed {
            wasm_hash,
            executable_at,
        }
        .publish(&env);
    }

    /// Applies the pending WASM update after the timelock.
    pub fn execute_upgrade(env: Env) -> Result<(), Error> {
        config(&env).admin.require_auth();
        let proposal = Self::pending_upgrade(env.clone()).ok_or(Error::UpgradeNotProposed)?;
        if env.ledger().timestamp() < proposal.executable_at {
            return Err(Error::UpgradeTooEarly);
        }
        env.storage().instance().remove(&DataKey::UpgradeProposal);
        env.deployer()
            .update_current_contract(ContractExecutable::Wasm(proposal.wasm_hash.clone()));
        UpgradeExecuted {
            wasm_hash: proposal.wasm_hash,
        }
        .publish(&env);
        Ok(())
    }

    /// Cancels a pending contract upgrade.
    pub fn cancel_upgrade(env: Env) -> Result<(), Error> {
        config(&env).admin.require_auth();
        let proposal = Self::pending_upgrade(env.clone()).ok_or(Error::UpgradeNotProposed)?;
        env.storage().instance().remove(&DataKey::UpgradeProposal);
        UpgradeCancelled {
            wasm_hash: proposal.wasm_hash,
        }
        .publish(&env);
        Ok(())
    }

    /// Admin-only batch migration of task records to `CURRENT_SCHEMA_VERSION`.
    /// Validates every task in the batch before mutating storage: a wrong
    /// signer, an unknown newer version, a missing task, or an invalid record
    /// fails without changing the batch. Already-current records are skipped.
    /// Never changes funds, task state, snapshots, deadlines, or evidence.
    pub fn migrate_tasks(
        env: Env,
        task_ids: soroban_sdk::Vec<BytesN<32>>,
    ) -> Result<MigrationReport, Error> {
        config(&env).admin.require_auth();
        let batch_size = task_ids.len();
        if batch_size > MAX_MIGRATION_BATCH {
            return Err(Error::InvalidConfig);
        }
        storage::check_schema_version(&env)?;

        // Pass 1: validate every task in the batch before writing anything.
        for task_id in task_ids.iter() {
            let task = storage::load_task(&env, &task_id)?;
            validate_task_record(&env, &task_id, &task)?;
        }

        // Pass 2: upgrade legacy records and emit per-task + summary events.
        let mut migrated: u32 = 0;
        let mut skipped: u32 = 0;
        for task_id in task_ids.iter() {
            let from_version = storage::task_version(&env, &task_id)?;
            if from_version == CURRENT_SCHEMA_VERSION {
                skipped += 1;
                continue;
            }
            storage::set_task_version(&env, &task_id, CURRENT_SCHEMA_VERSION);
            migrated += 1;
            TaskMigrated {
                task_id,
                from_version,
                to_version: CURRENT_SCHEMA_VERSION,
            }
            .publish(&env);
        }
        storage::set_schema_version(&env, CURRENT_SCHEMA_VERSION);
        TasksMigrated {
            batch_size,
            migrated,
            skipped,
            to_version: CURRENT_SCHEMA_VERSION,
        }
        .publish(&env);
        Ok(MigrationReport { migrated, skipped })
    }

    // ----- Task lifecycle ----------------------------------------------------

    /// Escrows `amount` of `token` from `client` for `task_id`.
    pub fn fund(
        env: Env,
        task_id: BytesN<32>,
        client: Address,
        token: Address,
        amount: i128,
        deadline: u64,
    ) -> Result<(), Error> {
        client.require_auth();
        not_paused(&env)?;
        storage::check_schema_version(&env)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if !env.storage().instance().has(&DataKey::Token(token.clone())) {
            return Err(Error::TokenNotAllowed);
        }
        let now = env.ledger().timestamp();
        if deadline <= now || deadline - now > MAX_DEADLINE_SECS {
            return Err(Error::InvalidDeadline);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::Task(task_id.clone()))
        {
            storage::task_version(&env, &task_id)?;
            return Err(Error::TaskExists);
        }

        let config = config(&env);
        let task = Task {
            client: client.clone(),
            token: token.clone(),
            amount,
            deadline,
            arbiter: config.arbiter,
            review_window: config.review_window,
            payee: None,
            evidence: None,
            submitted_at: 0,
            rejections: 0,
            rejected_at: 0,
            state: TaskState::Funded,
        };
        save(&env, &task_id, &task);
        // Snapshot the dispute timeout alongside the arbiter and review
        // window, under its own key (see `DataKey::TaskDisputeTimeout`).
        save_persistent(
            &env,
            &DataKey::TaskDisputeTimeout(task_id.clone()),
            &dispute_timeout(&env),
        );
        // Snapshot fee and treasury alongside the other task terms.
        save_persistent(
            &env,
            &DataKey::TaskFee(task_id.clone()),
            &current_fee_snapshot(&env),
        );
        token::Client::new(&env, &token).transfer(&client, env.current_contract_address(), &amount);
        Funded {
            task_id,
            client,
            token,
            amount,
            deadline,
        }
        .publish(&env);
        Ok(())
    }

    /// Client adds `amount` of the task's own token to the reward of a task
    /// that nobody has been assigned yet, before its deadline. Every later
    /// payout (refund, approve, claim, resolve, timeout settlement) pays the
    /// new total, because they all pay `task.amount`. Milestone tasks have a
    /// fixed schedule and cannot be topped up.
    pub fn top_up(env: Env, task_id: BytesN<32>, amount: i128) -> Result<(), Error> {
        if schedule(&env, &task_id).is_some() {
            return Err(Error::InvalidMilestoneState);
        }
        let mut task = load(&env, &task_id)?;
        task.client.require_auth();
        not_paused(&env)?;
        expect_state(&task, TaskState::Funded)?;
        if env.ledger().timestamp() >= task.deadline {
            return Err(Error::DeadlinePassed);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        task.amount = task
            .amount
            .checked_add(amount)
            .ok_or(Error::InvalidAmount)?;
        save(&env, &task_id, &task);
        token::Client::new(&env, &task.token).transfer(
            &task.client,
            env.current_contract_address(),
            &amount,
        );
        RewardIncreased {
            task_id,
            amount,
            total: task.amount,
        }
        .publish(&env);
        Ok(())
    }

    /// Each pair is (amount, absolute deadline).
    pub fn fund_milestones(
        env: Env,
        task_id: BytesN<32>,
        client: Address,
        token: Address,
        amount: i128,
        terms: soroban_sdk::Vec<(i128, u64)>,
    ) -> Result<(), Error> {
        if !(1..=10).contains(&terms.len()) {
            return Err(Error::InvalidSchedule);
        }
        let now = env.ledger().timestamp();
        let mut total = 0i128;
        let mut last = 0;
        let mut book = Schedule {
            stages: soroban_sdk::Vec::new(&env),
            paid_total: 0,
        };
        for (value, deadline) in terms {
            if value <= 0 || deadline <= now || deadline - now > MAX_DEADLINE_SECS {
                return Err(Error::InvalidSchedule);
            }
            total = total.checked_add(value).ok_or(Error::InvalidSchedule)?;
            last = last.max(deadline);
            book.stages.push_back(Milestone {
                amount: value,
                deadline,
                state: TaskState::Funded,
                evidence: None,
                submitted_at: 0,
                rejections: 0,
                rejected_at: 0,
            });
        }
        if total != amount {
            return Err(Error::InvalidSchedule);
        }
        Self::fund(env.clone(), task_id.clone(), client, token, amount, last)?;
        book.transition(&env, &task_id, TaskState::Funded);
        Ok(())
    }

    pub fn get_schedule(env: Env, task_id: BytesN<32>) -> Result<Schedule, Error> {
        load(&env, &task_id)?;
        schedule(&env, &task_id).ok_or(Error::InvalidSchedule)
    }

    pub fn submit_milestone(
        env: Env,
        task_id: BytesN<32>,
        index: u32,
        evidence: BytesN<32>,
    ) -> Result<(), Error> {
        let (task, mut book, mut stage) = active_stage(&env, &task_id, index, TaskState::Assigned)?;
        payee(&task)?.require_auth();
        not_paused(&env)?;
        let now = env.ledger().timestamp();
        if now > stage.deadline {
            return Err(Error::DeadlinePassed);
        }
        stage.state = TaskState::Submitted;
        stage.submitted_at = now;
        stage.evidence = Some(evidence);
        book.update(&env, &task_id, index, stage);
        book.save(&env, &task_id);
        Ok(())
    }

    pub fn reject_milestone(env: Env, task_id: BytesN<32>, index: u32) -> Result<(), Error> {
        let (task, mut book, mut stage) =
            active_stage(&env, &task_id, index, TaskState::Submitted)?;
        task.client.require_auth();
        let now = env.ledger().timestamp();
        if now - stage.submitted_at >= task.review_window {
            return Err(Error::ReviewWindowClosed);
        }
        stage.state = TaskState::Assigned;
        stage.rejected_at = now;
        stage.rejections += 1;
        stage.evidence = None;
        stage.submitted_at = 0;
        book.update(&env, &task_id, index, stage);
        book.save(&env, &task_id);
        Ok(())
    }

    pub fn approve_milestone(env: Env, task_id: BytesN<32>, index: u32) -> Result<(), Error> {
        release_stage(&env, &task_id, index, false)
    }
    pub fn claim_milestone(env: Env, task_id: BytesN<32>, index: u32) -> Result<(), Error> {
        release_stage(&env, &task_id, index, true)
    }

    /// Atomically escrows 1 to `MAX_FUND_BATCH` (10) tasks from `client` in
    /// `token` with a single authorization and a single total token transfer.
    /// Validates every input before writing any task record or transferring
    /// tokens; all task records are written before the transfer.
    pub fn batch_fund(
        env: Env,
        client: Address,
        token: Address,
        tasks: soroban_sdk::Vec<BatchFundInput>,
    ) -> Result<soroban_sdk::Vec<BytesN<32>>, Error> {
        client.require_auth();
        not_paused(&env)?;
        storage::check_schema_version(&env)?;
        let batch_size = tasks.len();
        if batch_size == 0 || batch_size > MAX_FUND_BATCH {
            return Err(Error::InvalidConfig);
        }
        if !env.storage().instance().has(&DataKey::Token(token.clone())) {
            return Err(Error::TokenNotAllowed);
        }
        let config = config(&env);
        check_review_window(config.review_window)?;
        let dispute_timeout_snap = dispute_timeout(&env);
        let fee_snap = current_fee_snapshot(&env);
        let now = env.ledger().timestamp();

        let mut total_amount: i128 = 0;
        for i in 0..batch_size {
            let input = tasks.get(i).unwrap();
            if input.amount <= 0 {
                return Err(Error::InvalidAmount);
            }
            if input.deadline <= now || input.deadline - now > MAX_DEADLINE_SECS {
                return Err(Error::InvalidDeadline);
            }
            for j in 0..i {
                if tasks.get(j).unwrap().task_id == input.task_id {
                    return Err(Error::TaskExists);
                }
            }
            if env
                .storage()
                .persistent()
                .has(&DataKey::Task(input.task_id.clone()))
            {
                storage::task_version(&env, &input.task_id)?;
                return Err(Error::TaskExists);
            }
            total_amount = total_amount
                .checked_add(input.amount)
                .ok_or(Error::InvalidAmount)?;
        }

        let mut funded_ids = soroban_sdk::Vec::new(&env);
        for i in 0..batch_size {
            let input = tasks.get(i).unwrap();
            let task = Task {
                client: client.clone(),
                token: token.clone(),
                amount: input.amount,
                deadline: input.deadline,
                arbiter: config.arbiter.clone(),
                review_window: config.review_window,
                payee: None,
                evidence: None,
                submitted_at: 0,
                rejections: 0,
                rejected_at: 0,
                state: TaskState::Funded,
            };
            save(&env, &input.task_id, &task);
            save_persistent(
                &env,
                &DataKey::TaskDisputeTimeout(input.task_id.clone()),
                &dispute_timeout_snap,
            );
            save_persistent(&env, &DataKey::TaskFee(input.task_id.clone()), &fee_snap);
            funded_ids.push_back(input.task_id);
        }

        token::Client::new(&env, &token).transfer(
            &client,
            env.current_contract_address(),
            &total_amount,
        );

        for i in 0..batch_size {
            let input = tasks.get(i).unwrap();
            BatchFunded {
                task_id: input.task_id,
                client: client.clone(),
                token: token.clone(),
                amount: input.amount,
                deadline: input.deadline,
                batch_index: i,
                batch_size,
            }
            .publish(&env);
        }

        Ok(funded_ids)
    }

    /// Client names the account that will be paid for this task.
    pub fn assign(env: Env, task_id: BytesN<32>, payee: Address) -> Result<(), Error> {
        let mut task = load(&env, &task_id)?;
        task.client.require_auth();
        not_paused(&env)?;
        expect_state(&task, TaskState::Funded)?;
        if env.ledger().timestamp() >= task.deadline {
            return Err(Error::DeadlinePassed);
        }
        if payee == task.client {
            return Err(Error::InvalidPayee);
        }
        if let Some(mut book) = schedule(&env, &task_id) {
            if book
                .stages
                .iter()
                .any(|m| env.ledger().timestamp() >= m.deadline)
            {
                return Err(Error::DeadlinePassed);
            }
            book.transition(&env, &task_id, TaskState::Assigned);
        }
        task.payee = Some(payee.clone());
        task.state = TaskState::Assigned;
        save(&env, &task_id, &task);
        Assigned { task_id, payee }.publish(&env);
        Ok(())
    }

    /// Payee records the hash of its submitted work and starts the review
    /// window. Allowed until the deadline, including after a rejection.
    pub fn submit(env: Env, task_id: BytesN<32>, evidence: BytesN<32>) -> Result<(), Error> {
        if schedule(&env, &task_id).is_some() {
            return Err(Error::InvalidMilestoneState);
        }
        let mut task = load(&env, &task_id)?;
        let payee = payee(&task)?;
        payee.require_auth();
        not_paused(&env)?;
        expect_state(&task, TaskState::Assigned)?;
        let now = env.ledger().timestamp();
        if now > task.deadline {
            return Err(Error::DeadlinePassed);
        }
        task.evidence = Some(evidence.clone());
        task.submitted_at = now;
        task.state = TaskState::Submitted;
        save(&env, &task_id, &task);
        Submitted {
            task_id,
            evidence,
            submitted_at: now,
        }
        .publish(&env);
        Ok(())
    }

    /// Client moves the submission deadline later while the task is active.
    /// The new deadline must be after the current one and within
    /// `MAX_DEADLINE_SECS` of now.
    pub fn extend_deadline(env: Env, task_id: BytesN<32>, new_deadline: u64) -> Result<(), Error> {
        if schedule(&env, &task_id).is_some() {
            return Err(Error::InvalidMilestoneState);
        }
        let mut task = load(&env, &task_id)?;
        task.client.require_auth();
        match task.state {
            TaskState::Funded | TaskState::Assigned | TaskState::Submitted => {}
            TaskState::Released
            | TaskState::Refunded
            | TaskState::Disputed
            | TaskState::Resolved
            | TaskState::Cancelled => return Err(Error::InvalidState),
        }
        let now = env.ledger().timestamp();
        if new_deadline <= task.deadline || new_deadline <= now {
            return Err(Error::InvalidDeadline);
        }
        if new_deadline - now > MAX_DEADLINE_SECS {
            return Err(Error::InvalidDeadline);
        }
        task.deadline = new_deadline;
        save(&env, &task_id, &task);
        DeadlineExtended {
            task_id,
            new_deadline,
        }
        .publish(&env);
        Ok(())
    }

    /// Client rejects the current submission within the review window; the
    /// payee may resubmit before the deadline, abandon, or dispute.
    pub fn reject(env: Env, task_id: BytesN<32>) -> Result<(), Error> {
        let mut task = load(&env, &task_id)?;
        task.client.require_auth();
        expect_state(&task, TaskState::Submitted)?;
        let now = env.ledger().timestamp();
        if now >= task.submitted_at + task.review_window {
            return Err(Error::ReviewWindowClosed);
        }
        task.evidence = None;
        task.submitted_at = 0;
        task.rejections += 1;
        task.rejected_at = now;
        task.state = TaskState::Assigned;
        save(&env, &task_id, &task);
        Rejected {
            task_id,
            rejections: task.rejections,
        }
        .publish(&env);
        Ok(())
    }

    /// Client approves the submission and pays the payee.
    pub fn approve(env: Env, task_id: BytesN<32>) -> Result<(), Error> {
        let task = load(&env, &task_id)?;
        task.client.require_auth();
        expect_state(&task, TaskState::Submitted)?;
        release(&env, task_id, task, false)
    }

    /// Payee collects payment when the client has not approved, rejected or
    /// disputed within the review window.
    pub fn claim(env: Env, task_id: BytesN<32>) -> Result<(), Error> {
        let task = load(&env, &task_id)?;
        payee(&task)?.require_auth();
        expect_state(&task, TaskState::Submitted)?;
        if env.ledger().timestamp() < task.submitted_at + task.review_window {
            return Err(Error::ReviewWindowOpen);
        }
        release(&env, task_id, task, true)
    }

    /// Payee withdraws from the task; it returns to Funded so the client can
    /// reassign or refund.
    pub fn abandon(env: Env, task_id: BytesN<32>) -> Result<(), Error> {
        if schedule(&env, &task_id).is_some() {
            return Err(Error::InvalidMilestoneState);
        }
        let mut task = load(&env, &task_id)?;
        let payee = payee(&task)?;
        payee.require_auth();
        if task.state != TaskState::Assigned && task.state != TaskState::Submitted {
            return Err(Error::InvalidState);
        }
        task.payee = None;
        task.evidence = None;
        task.submitted_at = 0;
        task.state = TaskState::Funded;
        save(&env, &task_id, &task);
        Abandoned { task_id, payee }.publish(&env);
        Ok(())
    }

    /// Client recovers the escrow: any time while unassigned, or once the
    /// deadline has passed without a pending submission and the payee has had
    /// a full review window to dispute the latest rejection.
    pub fn refund(env: Env, task_id: BytesN<32>) -> Result<(), Error> {
        let mut task = load(&env, &task_id)?;
        task.client.require_auth();
        let mut remaining = task.amount;
        if let Some(mut book) = schedule(&env, &task_id) {
            if !matches!(task.state, TaskState::Assigned | TaskState::Funded) {
                return Err(Error::InvalidState);
            }
            let now = env.ledger().timestamp();
            for m in book.stages.iter() {
                match m.state {
                    TaskState::Funded | TaskState::Released => {}
                    TaskState::Assigned => check_refund_time(
                        now,
                        m.deadline,
                        m.rejections,
                        m.rejected_at,
                        task.review_window,
                    )?,
                    _ => return Err(Error::InvalidMilestoneState),
                }
            }
            remaining -= book.paid_total;
            book.transition(&env, &task_id, TaskState::Refunded);
        } else {
            match task.state {
                TaskState::Funded => {}
                TaskState::Assigned => check_refund_time(
                    env.ledger().timestamp(),
                    task.deadline,
                    task.rejections,
                    task.rejected_at,
                    task.review_window,
                )?,
                _ => return Err(Error::InvalidState),
            }
        }
        let fee = task_fee(&env, &task_id);
        let (fee_bps, treasury) = effective_fee(&fee);
        let (client_amount, fee_amount) = split_fee(remaining, fee_bps);

        task.state = TaskState::Refunded;
        save(&env, &task_id, &task);
        save_persistent(
            &env,
            &DataKey::TaskPayout(task_id.clone()),
            &PayoutRecord {
                payee_amount: 0,
                client_amount,
                fee_amount,
                treasury: treasury.clone(),
            },
        );
        let token = token::Client::new(&env, &task.token);
        let this = env.current_contract_address();
        if client_amount > 0 {
            token.transfer(&this, &task.client, &client_amount);
        }
        if fee_amount > 0 {
            if let Some(ref treasury_addr) = treasury {
                token.transfer(&this, treasury_addr, &fee_amount);
            }
        }
        Refunded {
            task_id,
            client: task.client,
            amount: client_amount,
            fee_amount,
            treasury,
        }
        .publish(&env);
        Ok(())
    }

    /// Client or payee freezes the escrow for the task's arbiter.
    pub fn dispute(env: Env, task_id: BytesN<32>, by: Address) -> Result<(), Error> {
        let mut task = load(&env, &task_id)?;
        by.require_auth();
        if by != task.client && Some(by.clone()) != task.payee {
            return Err(Error::NotParty);
        }
        if task.state != TaskState::Assigned && task.state != TaskState::Submitted {
            return Err(Error::InvalidState);
        }
        if let Some(mut book) = schedule(&env, &task_id) {
            book.transition(&env, &task_id, TaskState::Disputed);
        }
        task.state = TaskState::Disputed;
        save(&env, &task_id, &task);
        // Start the dispute-timeout clock.
        save_persistent(
            &env,
            &DataKey::TaskDisputedAt(task_id.clone()),
            &env.ledger().timestamp(),
        );
        Disputed { task_id, by }.publish(&env);
        Ok(())
    }

    /// The task's arbiter splits the escrow: `payee_bps` of it to the payee,
    /// the exact remainder to the client. Available from the moment of
    /// dispute until the task is settled, including after the dispute
    /// timeout if nobody has settled it yet.
    pub fn resolve(env: Env, task_id: BytesN<32>, payee_bps: u32) -> Result<(), Error> {
        let task = load(&env, &task_id)?;
        task.arbiter.require_auth();
        expect_state(&task, TaskState::Disputed)?;
        if payee_bps > BPS_DENOMINATOR {
            return Err(Error::InvalidBps);
        }
        settle_dispute(&env, task_id, task, payee_bps, false)
    }

    /// Anyone settles a dispute the arbiter has not ruled on within the
    /// task's dispute timeout, splitting the escrow 50/50 with the same
    /// rounding as `resolve`. No signature is required: the split is fixed
    /// by the contract, so the caller cannot gain or redirect funds, only
    /// pay the transaction fee. Allowed from exactly
    /// `disputed_at + dispute_timeout` onwards.
    pub fn settle_dispute_after_timeout(env: Env, task_id: BytesN<32>) -> Result<(), Error> {
        let task = load(&env, &task_id)?;
        expect_state(&task, TaskState::Disputed)?;
        // A task disputed before dispute times were recorded has no start
        // time, so the timeout cannot be shown to have passed; it stays
        // with the arbiter rather than settling immediately.
        let disputed_at = disputed_at(&env, &task_id).ok_or(Error::DisputeTimeoutNotPassed)?;
        let timeout = task_dispute_timeout(&env, &task_id);
        if env.ledger().timestamp() < disputed_at.saturating_add(timeout) {
            return Err(Error::DisputeTimeoutNotPassed);
        }
        settle_dispute(&env, task_id, task, TIMEOUT_PAYEE_BPS, true)
    }

    /// Closes an `Assigned` or `Submitted` task by mutual agreement between
    /// the client and the payee, splitting the escrow by `payee_bps` (0..=10000)
    /// with the exact remainder to the client and any snapshotted protocol fee
    /// deducted per side. Both parties must authorize the call. For milestone
    /// tasks only the unpaid balance is split; paid stages stay paid.
    pub fn mutual_cancel(env: Env, task_id: BytesN<32>, payee_bps: u32) -> Result<(), Error> {
        let mut task = load(&env, &task_id)?;
        let payee = payee(&task)?;
        task.client.require_auth();
        payee.require_auth();
        if task.state != TaskState::Assigned && task.state != TaskState::Submitted {
            return Err(Error::InvalidState);
        }
        if payee_bps > BPS_DENOMINATOR {
            return Err(Error::InvalidBps);
        }
        let (payee_amount, client_amount, fee_amount, treasury) = split_and_payout(
            &env,
            &task_id,
            &mut task,
            &payee,
            payee_bps,
            TaskState::Cancelled,
        );
        MutuallyCancelled {
            task_id,
            payee_amount,
            client_amount,
            fee_amount,
            treasury,
            payee_bps,
            state: TaskState::Cancelled,
        }
        .publish(&env);
        Ok(())
    }

    // ----- Views ---------------------------------------------------------------

    pub fn get_task(env: Env, task_id: BytesN<32>) -> Result<Task, Error> {
        load(&env, &task_id)
    }

    /// Read tasks in input order. Missing IDs produce `None` without extending TTL.
    pub fn get_tasks(env: Env, task_ids: Vec<BytesN<32>>) -> Result<Vec<Option<Task>>, Error> {
        if task_ids.len() > MAX_TASKS_PER_LOOKUP {
            return Err(Error::BatchTooLarge);
        }
        storage::check_schema_version(&env)?;
        let mut tasks = Vec::new(&env);
        for id in task_ids.iter() {
            match load(&env, &id) {
                Ok(task) => tasks.push_back(Some(task)),
                Err(Error::TaskNotFound) => tasks.push_back(None),
                Err(e) => return Err(e),
            }
        }
        Ok(tasks)
    }

    pub fn get_config(env: Env) -> Config {
        let stored = config(&env);
        Config {
            admin: stored.admin,
            arbiter: stored.arbiter,
            review_window: stored.review_window,
            paused: is_paused(&env),
        }
    }

    pub fn is_token_allowed(env: Env, token: Address) -> bool {
        env.storage().instance().has(&DataKey::Token(token))
    }

    /// The dispute timeout new tasks will snapshot: the admin's setting, or
    /// the 30-day default when it has never been set.
    pub fn get_dispute_timeout(env: Env) -> u64 {
        dispute_timeout(&env)
    }

    /// The dispute timeout fixed for this task when it was funded (the
    /// default for tasks funded before snapshots existed).
    pub fn get_task_dispute_timeout(env: Env, task_id: BytesN<32>) -> Result<u64, Error> {
        load(&env, &task_id)?;
        Ok(task_dispute_timeout(&env, &task_id))
    }

    /// When this task entered `Disputed`, or `None` if it never has (or was
    /// already disputed before dispute times were recorded).
    pub fn get_disputed_at(env: Env, task_id: BytesN<32>) -> Result<Option<u64>, Error> {
        load(&env, &task_id)?;
        Ok(disputed_at(&env, &task_id))
    }

    /// The protocol fee (in basis points) new tasks will snapshot. Defaults
    /// to 0 when never set.
    pub fn get_fee_bps(env: Env) -> u32 {
        fee_bps(&env)
    }

    /// The treasury address new tasks will snapshot when the fee is non-zero,
    /// or `None` if never set.
    pub fn get_treasury(env: Env) -> Option<Address> {
        treasury(&env)
    }

    /// The protocol fee and treasury snapshotted for this task at funding
    /// (zero and `None` for tasks funded before fees existed).
    pub fn get_task_fee(env: Env, task_id: BytesN<32>) -> Result<FeeSnapshot, Error> {
        load(&env, &task_id)?;
        Ok(task_fee(&env, &task_id))
    }

    /// The payout amounts saved for this task before token transfers, or
    /// `None` if the task has not reached a terminal state.
    pub fn get_task_payout(env: Env, task_id: BytesN<32>) -> Result<Option<PayoutRecord>, Error> {
        load(&env, &task_id)?;
        Ok(storage::get_payout(&env, &task_id))
    }

    /// The contract's current storage schema version (`LEGACY_SCHEMA_VERSION`
    /// when unset). Rejects versions newer than this contract supports.
    pub fn get_schema_version(env: Env) -> Result<u32, Error> {
        storage::schema_version(&env)
    }

    /// The storage schema version recorded for this task
    /// (`LEGACY_SCHEMA_VERSION` for unversioned legacy records). Rejects
    /// versions newer than this contract supports.
    pub fn get_task_version(env: Env, task_id: BytesN<32>) -> Result<u32, Error> {
        load(&env, &task_id)?;
        storage::task_version(&env, &task_id)
    }

    /// Anyone may extend a task's storage lifetime.
    pub fn bump(env: Env, task_id: BytesN<32>) -> Result<(), Error> {
        load(&env, &task_id)?;
        storage::extend_task_ttl(&env, &task_id);
        Ok(())
    }
}

fn config(env: &Env) -> StoredConfig {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    // Set by the constructor, so it is always present.
    env.storage().instance().get(&DataKey::Config).unwrap()
}

fn is_paused(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::Paused)
}

fn not_paused(env: &Env) -> Result<(), Error> {
    if is_paused(env) {
        return Err(Error::Paused);
    }
    Ok(())
}

fn check_review_window(review_window: u64) -> Result<(), Error> {
    if !(MIN_REVIEW_WINDOW_SECS..=MAX_REVIEW_WINDOW_SECS).contains(&review_window) {
        return Err(Error::InvalidConfig);
    }
    Ok(())
}

fn check_dispute_timeout(dispute_timeout: u64) -> Result<(), Error> {
    if !(MIN_DISPUTE_TIMEOUT_SECS..=MAX_DISPUTE_TIMEOUT_SECS).contains(&dispute_timeout) {
        return Err(Error::InvalidConfig);
    }
    Ok(())
}

/// The configured dispute timeout, or the default when never set.
fn dispute_timeout(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::DisputeTimeout)
        .unwrap_or(DEFAULT_DISPUTE_TIMEOUT_SECS)
}

/// A task's snapshotted dispute timeout, or the default for tasks funded
/// before snapshots existed.
fn task_dispute_timeout(env: &Env, task_id: &BytesN<32>) -> u64 {
    env.storage()
        .persistent()
        .get(&DataKey::TaskDisputeTimeout(task_id.clone()))
        .unwrap_or(DEFAULT_DISPUTE_TIMEOUT_SECS)
}

fn disputed_at(env: &Env, task_id: &BytesN<32>) -> Option<u64> {
    env.storage()
        .persistent()
        .get(&DataKey::TaskDisputedAt(task_id.clone()))
}

fn fee_bps(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::FeeBps)
        .unwrap_or(DEFAULT_FEE_BPS)
}

fn treasury(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::Treasury)
}

fn current_fee_snapshot(env: &Env) -> FeeSnapshot {
    let fee_bps = fee_bps(env);
    let treasury = if fee_bps > 0 { treasury(env) } else { None };
    FeeSnapshot { fee_bps, treasury }
}

fn task_fee(env: &Env, task_id: &BytesN<32>) -> FeeSnapshot {
    env.storage()
        .persistent()
        .get(&DataKey::TaskFee(task_id.clone()))
        .unwrap_or(FeeSnapshot {
            fee_bps: DEFAULT_FEE_BPS,
            treasury: None,
        })
}

fn effective_fee(snapshot: &FeeSnapshot) -> (u32, Option<Address>) {
    match (&snapshot.treasury, snapshot.fee_bps) {
        (Some(treasury), bps) if bps > 0 => (bps, Some(treasury.clone())),
        _ => (0, None),
    }
}

/// Computes `floor(amount * bps / BPS_DENOMINATOR)` without intermediate
/// multiplication overflow for any non-negative `amount` and `bps <= 10_000`.
pub(crate) fn bps_of(amount: i128, bps: u32) -> i128 {
    if amount <= 0 || bps == 0 {
        return 0;
    }
    let denom = BPS_DENOMINATOR as i128;
    let bps = bps as i128;
    (amount / denom) * bps + ((amount % denom) * bps) / denom
}

/// Splits a gross payout into `(recipient_amount, fee_amount)`.
/// The fee rounds down so the treasury never takes more than its share, and
/// the recipient gets the exact remainder.
fn split_fee(gross: i128, fee_bps: u32) -> (i128, i128) {
    let fee = bps_of(gross, fee_bps);
    (gross - fee, fee)
}

fn load(env: &Env, task_id: &BytesN<32>) -> Result<Task, Error> {
    storage::load_task(env, task_id)
}

fn save(env: &Env, task_id: &BytesN<32>, task: &Task) {
    storage::save_task(env, task_id, task);
}

fn save_persistent<T: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(
    env: &Env,
    key: &DataKey,
    value: &T,
) {
    storage::save_persistent(env, key, value);
}

fn validate_task_record(env: &Env, task_id: &BytesN<32>, task: &Task) -> Result<(), Error> {
    if task.amount <= 0 {
        return Err(Error::InvalidTaskRecord);
    }
    if !(MIN_REVIEW_WINDOW_SECS..=MAX_REVIEW_WINDOW_SECS).contains(&task.review_window) {
        return Err(Error::InvalidTaskRecord);
    }
    if let Some(ref payee) = task.payee {
        if payee == &task.client {
            return Err(Error::InvalidTaskRecord);
        }
    }
    match task.state {
        TaskState::Funded => {
            if task.payee.is_some() || task.evidence.is_some() || task.submitted_at != 0 {
                return Err(Error::InvalidTaskRecord);
            }
        }
        TaskState::Assigned => {
            if task.payee.is_none() || task.evidence.is_some() || task.submitted_at != 0 {
                return Err(Error::InvalidTaskRecord);
            }
        }
        TaskState::Submitted => {
            if task.payee.is_none() || task.evidence.is_none() {
                return Err(Error::InvalidTaskRecord);
            }
        }
        TaskState::Disputed | TaskState::Released | TaskState::Resolved | TaskState::Cancelled => {
            if task.payee.is_none() {
                return Err(Error::InvalidTaskRecord);
            }
        }
        TaskState::Refunded => {}
    }
    if let Some(timeout) = env
        .storage()
        .persistent()
        .get::<_, u64>(&DataKey::TaskDisputeTimeout(task_id.clone()))
    {
        if !(MIN_DISPUTE_TIMEOUT_SECS..=MAX_DISPUTE_TIMEOUT_SECS).contains(&timeout) {
            return Err(Error::InvalidTaskRecord);
        }
    }
    if let Some(fee) = env
        .storage()
        .persistent()
        .get::<_, FeeSnapshot>(&DataKey::TaskFee(task_id.clone()))
    {
        if fee.fee_bps > MAX_FEE_BPS || (fee.fee_bps > 0 && fee.treasury.is_none()) {
            return Err(Error::InvalidTaskRecord);
        }
    }
    Ok(())
}

/// Single versioned storage layer for task records and associated keys.
/// Unversioned records are interpreted as `LEGACY_SCHEMA_VERSION` (1);
/// records with version `0` fail with `InvalidTaskRecord`, and records
/// newer than `CURRENT_SCHEMA_VERSION` fail with `UnsupportedSchemaVersion`.
mod storage {
    use super::*;

    pub(super) fn schema_version(env: &Env) -> Result<u32, Error> {
        let version: u32 = env
            .storage()
            .instance()
            .get(&DataKey::SchemaVersion)
            .unwrap_or(LEGACY_SCHEMA_VERSION);
        validate_version(version)
    }

    pub(super) fn check_schema_version(env: &Env) -> Result<(), Error> {
        schema_version(env).map(|_| ())
    }

    pub(super) fn set_schema_version(env: &Env, version: u32) {
        env.storage()
            .instance()
            .set(&DataKey::SchemaVersion, &version);
    }

    pub(super) fn task_version(env: &Env, task_id: &BytesN<32>) -> Result<u32, Error> {
        let version: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::TaskVersion(task_id.clone()))
            .unwrap_or(LEGACY_SCHEMA_VERSION);
        validate_version(version)
    }

    pub(super) fn set_task_version(env: &Env, task_id: &BytesN<32>, version: u32) {
        save_persistent(env, &DataKey::TaskVersion(task_id.clone()), &version);
    }

    pub(super) fn load_task(env: &Env, task_id: &BytesN<32>) -> Result<Task, Error> {
        check_schema_version(env)?;
        let key = DataKey::Task(task_id.clone());
        let task: Task = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::TaskNotFound)?;
        task_version(env, task_id)?;
        Ok(task)
    }

    pub(super) fn save_task(env: &Env, task_id: &BytesN<32>, task: &Task) {
        save_persistent(env, &DataKey::Task(task_id.clone()), task);
        set_task_version(env, task_id, CURRENT_SCHEMA_VERSION);
    }

    pub(super) fn get_payout(env: &Env, task_id: &BytesN<32>) -> Option<PayoutRecord> {
        env.storage()
            .persistent()
            .get(&DataKey::TaskPayout(task_id.clone()))
    }

    pub(super) fn save_persistent<T: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(
        env: &Env,
        key: &DataKey,
        value: &T,
    ) {
        env.storage().persistent().set(key, value);
        env.storage()
            .persistent()
            .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub(super) fn extend_task_ttl(env: &Env, task_id: &BytesN<32>) {
        for key in [
            DataKey::Schedule(task_id.clone()),
            DataKey::Task(task_id.clone()),
            DataKey::TaskVersion(task_id.clone()),
            DataKey::TaskDisputeTimeout(task_id.clone()),
            DataKey::TaskDisputedAt(task_id.clone()),
            DataKey::TaskFee(task_id.clone()),
            DataKey::TaskPayout(task_id.clone()),
        ] {
            if env.storage().persistent().has(&key) {
                env.storage()
                    .persistent()
                    .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            }
        }
    }

    fn validate_version(version: u32) -> Result<u32, Error> {
        if version == 0 {
            return Err(Error::InvalidTaskRecord);
        }
        if version > CURRENT_SCHEMA_VERSION {
            return Err(Error::UnsupportedSchemaVersion);
        }
        Ok(version)
    }
}

fn expect_state(task: &Task, state: TaskState) -> Result<(), Error> {
    if task.state != state {
        return Err(Error::InvalidState);
    }
    Ok(())
}

fn payee(task: &Task) -> Result<Address, Error> {
    task.payee.clone().ok_or(Error::InvalidState)
}

/// Pays the escrow to the payee, minus any snapshotted protocol fee sent to
/// the snapshotted treasury. The task is marked Released and payout amounts
/// are saved before any transfer, so a second approve or claim fails with
/// InvalidState.
fn release(env: &Env, task_id: BytesN<32>, mut task: Task, by_timeout: bool) -> Result<(), Error> {
    let payee = payee(&task)?;
    let fee = task_fee(env, &task_id);
    let (fee_bps, treasury) = effective_fee(&fee);
    let (payee_amount, fee_amount) = split_fee(task.amount, fee_bps);

    task.state = TaskState::Released;
    save(env, &task_id, &task);
    save_persistent(
        env,
        &DataKey::TaskPayout(task_id.clone()),
        &PayoutRecord {
            payee_amount,
            client_amount: 0,
            fee_amount,
            treasury: treasury.clone(),
        },
    );
    let token = token::Client::new(env, &task.token);
    let this = env.current_contract_address();
    if payee_amount > 0 {
        token.transfer(&this, &payee, &payee_amount);
    }
    if fee_amount > 0 {
        if let Some(ref treasury_addr) = treasury {
            token.transfer(&this, treasury_addr, &fee_amount);
        }
    }
    Released {
        task_id,
        payee,
        amount: payee_amount,
        fee_amount,
        treasury,
        by_timeout,
    }
    .publish(env);
    Ok(())
}

/// Shared refund timing: after the deadline, plus one full review window
/// after the latest rejection.
fn check_refund_time(
    now: u64,
    deadline: u64,
    rejections: u32,
    rejected_at: u64,
    review_window: u64,
) -> Result<(), Error> {
    if now <= deadline {
        return Err(Error::DeadlineNotPassed);
    }
    if rejections > 0 && now < rejected_at + review_window {
        return Err(Error::ReviewWindowOpen);
    }
    Ok(())
}

/// Pays one submitted stage. State is saved before any transfer, and a stage
/// can never pay more than the unpaid balance.
fn release_stage(env: &Env, id: &BytesN<32>, index: u32, claim: bool) -> Result<(), Error> {
    let (mut task, mut book, mut stage) = active_stage(env, id, index, TaskState::Submitted)?;
    let recipient = payee(&task)?;
    if claim {
        recipient.require_auth();
        if env.ledger().timestamp() - stage.submitted_at < task.review_window {
            return Err(Error::ReviewWindowOpen);
        }
    } else {
        task.client.require_auth();
    }
    if stage.amount > task.amount - book.paid_total {
        return Err(Error::InvalidAmount);
    }
    let (rate, treasury) = effective_fee(&task_fee(env, id));
    let (net, fee) = split_fee(stage.amount, rate);
    book.paid_total += stage.amount;
    stage.state = TaskState::Released;
    book.update(env, id, index, stage);
    book.save(env, id);
    if book.paid_total == task.amount {
        task.state = TaskState::Released;
        save(env, id, &task);
    }
    let token = token::Client::new(env, &task.token);
    let this = env.current_contract_address();
    token.transfer(&this, &recipient, &net);
    if let Some(to) = treasury.filter(|_| fee > 0) {
        token.transfer(&this, &to, &fee);
    }
    Ok(())
}

/// Splits a disputed escrow: `payee_bps` of it to the payee (rounded down),
/// the exact remainder to the client, so no stroop is lost to rounding. Any
/// snapshotted protocol fee is computed from each side's share with the same
/// rounding rule, with the remainder of each side going to its party and the
/// combined fee sent in a separate transfer to the snapshotted treasury.
/// The task is marked Resolved and payout amounts are saved before any
/// transfer, so a second settlement or a normal resolve fails with
/// InvalidState. Shared by the arbiter's `resolve` and the permissionless
/// dispute-timeout settlement, which differ only in who may call them and
/// the split they pass.
fn settle_dispute(
    env: &Env,
    task_id: BytesN<32>,
    mut task: Task,
    payee_bps: u32,
    by_timeout: bool,
) -> Result<(), Error> {
    let payee = payee(&task)?;
    let (payee_amount, client_amount, fee_amount, treasury) = split_and_payout(
        env,
        &task_id,
        &mut task,
        &payee,
        payee_bps,
        TaskState::Resolved,
    );
    Resolved {
        task_id,
        payee_amount,
        client_amount,
        fee_amount,
        treasury,
        payee_bps,
        by_timeout,
    }
    .publish(env);
    Ok(())
}

/// Shared split, state-transition, payout-record, and transfer helper for
/// `resolve`, `settle_dispute_after_timeout`, and `mutual_cancel`.
fn split_and_payout(
    env: &Env,
    task_id: &BytesN<32>,
    task: &mut Task,
    payee: &Address,
    payee_bps: u32,
    final_state: TaskState,
) -> (i128, i128, i128, Option<Address>) {
    // Milestones already paid stay paid: split only what is still escrowed.
    let mut remaining = task.amount;
    if let Some(mut book) = schedule(env, task_id) {
        remaining -= book.paid_total;
        book.transition(env, task_id, final_state);
    }
    let gross_payee = bps_of(remaining, payee_bps);
    let gross_client = remaining - gross_payee;
    let fee = task_fee(env, task_id);
    let (fee_bps, treasury) = effective_fee(&fee);
    let (payee_amount, payee_fee) = split_fee(gross_payee, fee_bps);
    let (client_amount, client_fee) = split_fee(gross_client, fee_bps);
    let fee_amount = payee_fee + client_fee;

    task.state = final_state;
    save(env, task_id, task);
    save_persistent(
        env,
        &DataKey::TaskPayout(task_id.clone()),
        &PayoutRecord {
            payee_amount,
            client_amount,
            fee_amount,
            treasury: treasury.clone(),
        },
    );
    let token = token::Client::new(env, &task.token);
    let this = env.current_contract_address();
    if payee_amount > 0 {
        token.transfer(&this, payee, &payee_amount);
    }
    if client_amount > 0 {
        token.transfer(&this, &task.client, &client_amount);
    }
    if fee_amount > 0 {
        if let Some(ref treasury_addr) = treasury {
            token.transfer(&this, treasury_addr, &fee_amount);
        }
    }
    (payee_amount, client_amount, fee_amount, treasury)
}

#[cfg(test)]
mod test;

#[cfg(test)]
mod props;

#[cfg(test)]
mod budget_test;
