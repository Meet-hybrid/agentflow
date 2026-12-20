//! AgentFlow task escrow.
//!
//! Holds a client's bounty for one task and releases it only through the
//! paths below. The contract never judges whether work is correct; it only
//! enforces who may move the money and when.
//!
//! ```text
//!            fund (client)
//!   (none) ───────────────▶ Funded ──refund (client)──────────────▶ Refunded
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
//!   * and, after a rejection, only once the payee has had one full review
//!     window to dispute it.
//! ```
//!
//! Authorization: every state change requires the signature of the party
//! named above (`require_auth`), except the dispute-timeout settlement:
//! once the timeout has passed its outcome is fixed, so anyone may trigger
//! it and the caller cannot redirect the funds. The arbiter, review window
//! and dispute timeout are copied into each task when it is funded, so the
//! admin cannot change the rules for money already in escrow. The admin can
//! only change the arbiter, review window, dispute timeout and token
//! allowlist for future tasks; it can never move escrowed funds.
//!
//! Safety: each task id can be funded once (no replay), every payout moves
//! the task to a terminal state before transferring (no double payment), and
//! Soroban forbids re-entering a contract during its own execution.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN, Env,
};

/// Basis points in 100%.
pub const BPS_DENOMINATOR: u32 = 10_000;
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
/// Maximum number of tasks that can be funded in one `fund_batch` call.
pub const MAX_BATCH_FUND: u32 = 10;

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
    InvalidBatchSize = 16,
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
    Cancelled = 7,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchFundItem {
    pub task_id: BytesN<32>,
    pub amount: i128,
    pub deadline: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub admin: Address,
    pub arbiter: Address,
    pub review_window: u64,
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
#[derive(Clone)]
enum DataKey {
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
}

// ---------------------------------------------------------------------------
// Events. The task id is always the first topic after the event name, so an
// indexer can filter one task's history.
// ---------------------------------------------------------------------------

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
    pub by_timeout: bool,
}

#[contractevent]
pub struct Refunded {
    #[topic]
    pub task_id: BytesN<32>,
    pub client: Address,
    pub amount: i128,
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
    pub payee_bps: u32,
    /// True when the dispute timeout, not the arbiter, settled the task;
    /// `payee_bps` is then always the default 50/50 split.
    pub by_timeout: bool,
}

#[contractevent]
pub struct MutualCancelled {
    #[topic]
    pub task_id: BytesN<32>,
    pub client: Address,
    pub payee: Address,
    pub payee_amount: i128,
    pub client_amount: i128,
    pub payee_bps: u32,
    pub state: TaskState,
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
            &Config {
                admin,
                arbiter,
                review_window,
            },
        );
        for token in tokens.iter() {
            env.storage().instance().set(&DataKey::Token(token), &true);
        }
        Ok(())
    }

    // ----- Admin (future tasks only) ---------------------------------------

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

    pub fn set_token_allowed(env: Env, token: Address, allowed: bool) {
        config(&env).admin.require_auth();
        if allowed {
            env.storage().instance().set(&DataKey::Token(token), &true);
        } else {
            env.storage().instance().remove(&DataKey::Token(token));
        }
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
        let key = DataKey::Task(task_id.clone());
        if env.storage().persistent().has(&key) {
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

    /// Atomically escrows 1 to 10 tasks for one `client` and `token` in a
    /// single transaction and single token transfer.
    pub fn fund_batch(
        env: Env,
        client: Address,
        token: Address,
        tasks: soroban_sdk::Vec<BatchFundItem>,
    ) -> Result<soroban_sdk::Vec<BytesN<32>>, Error> {
        client.require_auth();
        let batch_size = tasks.len();
        if batch_size == 0 || batch_size > MAX_BATCH_FUND {
            return Err(Error::InvalidBatchSize);
        }
        if !env.storage().instance().has(&DataKey::Token(token.clone())) {
            return Err(Error::TokenNotAllowed);
        }

        let now = env.ledger().timestamp();
        let mut total_amount: i128 = 0;
        for i in 0..batch_size {
            let item = tasks.get(i).unwrap();
            if item.amount <= 0 {
                return Err(Error::InvalidAmount);
            }
            total_amount = total_amount
                .checked_add(item.amount)
                .ok_or(Error::InvalidAmount)?;
            if item.deadline <= now || item.deadline - now > MAX_DEADLINE_SECS {
                return Err(Error::InvalidDeadline);
            }
            if env
                .storage()
                .persistent()
                .has(&DataKey::Task(item.task_id.clone()))
            {
                return Err(Error::TaskExists);
            }
            for j in 0..i {
                if tasks.get(j).unwrap().task_id == item.task_id {
                    return Err(Error::TaskExists);
                }
            }
        }

        let config = config(&env);
        let timeout = dispute_timeout(&env);
        let mut funded_ids = soroban_sdk::Vec::new(&env);

        for item in tasks.iter() {
            let task = Task {
                client: client.clone(),
                token: token.clone(),
                amount: item.amount,
                deadline: item.deadline,
                arbiter: config.arbiter.clone(),
                review_window: config.review_window,
                payee: None,
                evidence: None,
                submitted_at: 0,
                rejections: 0,
                rejected_at: 0,
                state: TaskState::Funded,
            };
            save(&env, &item.task_id, &task);
            save_persistent(
                &env,
                &DataKey::TaskDisputeTimeout(item.task_id.clone()),
                &timeout,
            );
            funded_ids.push_back(item.task_id);
        }

        token::Client::new(&env, &token).transfer(
            &client,
            env.current_contract_address(),
            &total_amount,
        );

        for (idx, item) in tasks.iter().enumerate() {
            BatchFunded {
                task_id: item.task_id,
                client: client.clone(),
                token: token.clone(),
                amount: item.amount,
                deadline: item.deadline,
                batch_index: idx as u32,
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
        expect_state(&task, TaskState::Funded)?;
        if env.ledger().timestamp() >= task.deadline {
            return Err(Error::DeadlinePassed);
        }
        if payee == task.client {
            return Err(Error::InvalidPayee);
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
        let mut task = load(&env, &task_id)?;
        let payee = payee(&task)?;
        payee.require_auth();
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
        match task.state {
            TaskState::Funded => {}
            TaskState::Assigned => {
                let now = env.ledger().timestamp();
                if now <= task.deadline {
                    return Err(Error::DeadlineNotPassed);
                }
                if task.rejections > 0 && now < task.rejected_at + task.review_window {
                    return Err(Error::ReviewWindowOpen);
                }
            }
            _ => return Err(Error::InvalidState),
        }
        task.state = TaskState::Refunded;
        save(&env, &task_id, &task);
        token::Client::new(&env, &task.token).transfer(
            &env.current_contract_address(),
            &task.client,
            &task.amount,
        );
        Refunded {
            task_id,
            client: task.client,
            amount: task.amount,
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

    /// Closes an assigned or submitted task by mutual agreement, splitting
    /// the escrow with the same rounding rule as `resolve`. Both the client
    /// and the payee must authorize the call.
    pub fn mutual_cancel(env: Env, task_id: BytesN<32>, payee_bps: u32) -> Result<(), Error> {
        let mut task = load(&env, &task_id)?;
        if task.state != TaskState::Assigned && task.state != TaskState::Submitted {
            return Err(Error::InvalidState);
        }
        let payee = payee(&task)?;
        task.client.require_auth();
        payee.require_auth();
        if payee_bps > BPS_DENOMINATOR {
            return Err(Error::InvalidBps);
        }
        let (payee_amount, client_amount) = split_amounts(task.amount, payee_bps);
        task.state = TaskState::Cancelled;
        save(&env, &task_id, &task);
        transfer_split(
            &env,
            &task.token,
            &task.client,
            &payee,
            payee_amount,
            client_amount,
        );
        MutualCancelled {
            task_id,
            client: task.client,
            payee,
            payee_amount,
            client_amount,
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

    pub fn get_config(env: Env) -> Config {
        config(&env)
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

    /// Anyone may extend a task's storage lifetime.
    pub fn bump(env: Env, task_id: BytesN<32>) -> Result<(), Error> {
        let key = DataKey::Task(task_id.clone());
        if !env.storage().persistent().has(&key) {
            return Err(Error::TaskNotFound);
        }
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        for key in [
            DataKey::TaskDisputeTimeout(task_id.clone()),
            DataKey::TaskDisputedAt(task_id),
        ] {
            if env.storage().persistent().has(&key) {
                env.storage()
                    .persistent()
                    .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            }
        }
        Ok(())
    }
}

fn config(env: &Env) -> Config {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    // Set by the constructor, so it is always present.
    env.storage().instance().get(&DataKey::Config).unwrap()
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

fn load(env: &Env, task_id: &BytesN<32>) -> Result<Task, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Task(task_id.clone()))
        .ok_or(Error::TaskNotFound)
}

fn save(env: &Env, task_id: &BytesN<32>, task: &Task) {
    save_persistent(env, &DataKey::Task(task_id.clone()), task);
}

fn save_persistent<T: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(
    env: &Env,
    key: &DataKey,
    value: &T,
) {
    env.storage().persistent().set(key, value);
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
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

/// Pays the full escrow to the payee. The task is marked Released before the
/// transfer, so a second approve or claim fails with InvalidState.
fn release(env: &Env, task_id: BytesN<32>, mut task: Task, by_timeout: bool) -> Result<(), Error> {
    let payee = payee(&task)?;
    task.state = TaskState::Released;
    save(env, &task_id, &task);
    token::Client::new(env, &task.token).transfer(
        &env.current_contract_address(),
        &payee,
        &task.amount,
    );
    Released {
        task_id,
        payee,
        amount: task.amount,
        by_timeout,
    }
    .publish(env);
    Ok(())
}

fn split_amounts(amount: i128, payee_bps: u32) -> (i128, i128) {
    let payee_amount = amount * payee_bps as i128 / BPS_DENOMINATOR as i128;
    let client_amount = amount - payee_amount;
    (payee_amount, client_amount)
}

fn transfer_split(
    env: &Env,
    token_addr: &Address,
    client: &Address,
    payee: &Address,
    payee_amount: i128,
    client_amount: i128,
) {
    let token = token::Client::new(env, token_addr);
    let this = env.current_contract_address();
    if payee_amount > 0 {
        token.transfer(&this, payee, &payee_amount);
    }
    if client_amount > 0 {
        token.transfer(&this, client, &client_amount);
    }
}

/// Splits a disputed escrow: `payee_bps` of it to the payee (rounded down),
/// the exact remainder to the client, so no stroop is lost to rounding.
/// The task is marked Resolved before any transfer, so a second settlement
/// or a normal resolve fails with InvalidState. Shared by the arbiter's
/// `resolve` and the permissionless dispute-timeout settlement, which
/// differ only in who may call them and the split they pass.
fn settle_dispute(
    env: &Env,
    task_id: BytesN<32>,
    mut task: Task,
    payee_bps: u32,
    by_timeout: bool,
) -> Result<(), Error> {
    let payee = payee(&task)?;
    let (payee_amount, client_amount) = split_amounts(task.amount, payee_bps);

    task.state = TaskState::Resolved;
    save(env, &task_id, &task);
    transfer_split(
        env,
        &task.token,
        &task.client,
        &payee,
        payee_amount,
        client_amount,
    );
    Resolved {
        task_id,
        payee_amount,
        client_amount,
        payee_bps,
        by_timeout,
    }
    .publish(env);
    Ok(())
}

#[cfg(test)]
mod test;

#[cfg(test)]
mod props;

#[cfg(test)]
mod budget_test;
