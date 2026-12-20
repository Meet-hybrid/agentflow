//! Randomised property tests (proptest).
//!
//! The hand-written suite in `test.rs` pins behaviour on chosen values and
//! boundaries. This suite tries to break the contract's money claims with
//! generated inputs. It checks five properties against a real Stellar Asset
//! Contract, so every balance is real token movement:
//!
//! **P1, conservation on every terminal path.** For random amounts, deadlines,
//! review windows, rejection counts, arbiter splits and dispute timeouts,
//! each way a task can end (approve, claim after timeout, refund before
//! assignment, refund after the deadline, dispute and resolve, dispute and
//! settle after the dispute timeout) leaves the contract holding zero for
//! that task, and the client's and payee's gains add up to exactly the
//! amount funded.
//!
//! **P2, exact model over arbitrary call sequences.** Random sequences of
//! every lifecycle call (fund, assign, submit, reject, approve, claim, abandon,
//! refund, dispute, resolve, settle after the dispute timeout, and the admin
//! setters), across three task ids, three counterparties and
//! moving time, are run against a plain Rust model of the rules. After every
//! call:
//! - the call succeeds exactly when the model says it should, and fails with
//!   exactly the error the model predicts;
//! - every account's balance equals the model's, so no call creates, destroys
//!   or misdirects a single stroop;
//! - the contract's balance equals the sum of the amounts of tasks that have
//!   not ended, so a task that has ended can never pay out again;
//! - the stored task matches the model field by field.
//!
//! **P3, terms are fixed at funding.** Changing the arbiter, the review
//! window or the dispute timeout after a task is funded changes neither who
//! resolves its dispute, nor the window its client and payee work to, nor
//! when anyone may settle its dispute 50/50.
//!
//! **P4, time limits are exact.** For random deadlines, review windows,
//! dispute timeouts and submission times, each time limit (assign, submit,
//! reject, claim, refund after the deadline, refund after a rejection,
//! settle after the dispute timeout) refuses one second early and allows
//! exactly on time.
//!
//! **P5, seeded differential sequences.** A deterministic seeded PRNG
//! (no extra dependency) generates call sequences that are run against the
//! same reference model as P2, comparing outcome, balances, held amount and
//! stored task after every operation. A divergence report carries the seed
//! and the full failing sequence, so the case reproduces exactly; a
//! planted-bug self-check proves the harness detects a one-stroop payout
//! skim instead of passing silently.
//!
//! Authorization is mocked here (`mock_all_auths`); `test.rs` checks who must
//! sign each call. Runs are deterministic: proptest uses a fixed seed unless
//! `PROPTEST_RNG_SEED` is set, and a failing case is shrunk and printed. Raise
//! the case count with `PROPTEST_CASES=2000 cargo test props`.

extern crate std;

use std::vec;

use super::*;
use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger},
    token::{StellarAssetClient, TokenClient},
    InvokeError,
};

const START: u64 = 1_000_000;
const MAX_AMOUNT: i128 = 1_000_000_000_000_000;
const TASKS: usize = 3;

fn quiet_env() -> Env {
    // Proptest runs hundreds of cases per test; don't write a snapshot file
    // for each one.
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().set_timestamp(START);
    env
}

/// Collapses a `try_*` client result to the contract's own error, failing the
/// test on any host-level error (a trap, a failed transfer, a bad auth).
fn outcome<T, C: core::fmt::Debug>(
    r: Result<Result<T, C>, Result<Error, InvokeError>>,
) -> Result<(), Error> {
    match r {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(e)) => panic!("conversion error: {e:?}"),
        Err(Ok(e)) => Err(e),
        Err(Err(e)) => panic!("host error, not a contract error: {e:?}"),
    }
}

// ---------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------

/// Accounts tracked by the model. `Client` funds every task; `PayeeA` and
/// `PayeeB` are agents; `Outsider` is never a party.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum Who {
    Client = 0,
    PayeeA = 1,
    PayeeB = 2,
    Outsider = 3,
}

struct World {
    env: Env,
    escrow: TaskEscrowClient<'static>,
    token: TokenClient<'static>,
    arbiter: Address,
    accounts: [Address; 4],
}

impl World {
    fn new(review_window: u64, client_balance: i128) -> Self {
        let env = quiet_env();
        let issuer = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(issuer);
        let admin = Address::generate(&env);
        let arbiter = Address::generate(&env);
        let id = env.register(
            TaskEscrow,
            (
                admin,
                arbiter.clone(),
                review_window,
                soroban_sdk::vec![&env, sac.address()],
            ),
        );
        let accounts = [
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
        ];
        StellarAssetClient::new(&env, &sac.address()).mint(&accounts[0], &client_balance);
        World {
            escrow: TaskEscrowClient::new(&env, &id),
            token: TokenClient::new(&env, &sac.address()),
            arbiter,
            accounts,
            env,
        }
    }

    fn addr(&self, who: Who) -> &Address {
        &self.accounts[who as usize]
    }

    fn balance(&self, who: Who) -> i128 {
        self.token.balance(self.addr(who))
    }

    fn held(&self) -> i128 {
        self.token.balance(&self.escrow.address)
    }

    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    fn advance(&self, secs: u64) {
        self.env.ledger().set_timestamp(self.now() + secs);
    }

    fn tid(&self, n: usize) -> BytesN<32> {
        BytesN::from_array(&self.env, &[n as u8 + 1; 32])
    }

    fn evidence(&self, n: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[n; 32])
    }
}

// ---------------------------------------------------------------------------
// P1: conservation on every terminal path
// ---------------------------------------------------------------------------

#[derive(Copy, Clone, Debug)]
enum Ending {
    Approve,
    Claim,
    RefundUnassigned,
    RefundAfterDeadline,
    Resolve {
        by_payee: bool,
        bps: u32,
    },
    /// Dispute, let the dispute timeout pass, then anyone settles 50/50.
    TimeoutSettle {
        by_payee: bool,
    },
    /// Mutual cancel by client and payee with a split in bps.
    MutualCancel {
        submitted: bool,
        bps: u32,
    },
}

fn ending() -> impl Strategy<Value = Ending> {
    prop_oneof![
        Just(Ending::Approve),
        Just(Ending::Claim),
        Just(Ending::RefundUnassigned),
        Just(Ending::RefundAfterDeadline),
        (any::<bool>(), 0u32..=BPS_DENOMINATOR)
            .prop_map(|(by_payee, bps)| Ending::Resolve { by_payee, bps }),
        any::<bool>().prop_map(|by_payee| Ending::TimeoutSettle { by_payee }),
        (any::<bool>(), 0u32..=BPS_DENOMINATOR)
            .prop_map(|(submitted, bps)| Ending::MutualCancel { submitted, bps }),
        // The split boundaries, so they are hit on every run.
        Just(Ending::Resolve {
            by_payee: true,
            bps: 0
        }),
        Just(Ending::Resolve {
            by_payee: false,
            bps: BPS_DENOMINATOR
        }),
        Just(Ending::MutualCancel {
            submitted: false,
            bps: 0
        }),
        Just(Ending::MutualCancel {
            submitted: true,
            bps: BPS_DENOMINATOR
        }),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn p1_every_ending_conserves_the_escrow(
        amount in 1i128..=MAX_AMOUNT,
        extra in 0i128..=MAX_AMOUNT,
        window in MIN_REVIEW_WINDOW_SECS..=7 * 24 * 3600,
        deadline_in in 1u64..=MAX_DEADLINE_SECS,
        rejections in 0u32..=3,
        dispute_timeout in MIN_DISPUTE_TIMEOUT_SECS..=MAX_DISPUTE_TIMEOUT_SECS,
        end in ending(),
    ) {
        let w = World::new(window, amount + extra);
        w.escrow.set_dispute_timeout(&dispute_timeout);
        let id = w.tid(0);
        let client = w.addr(Who::Client).clone();
        let payee = w.addr(Who::PayeeA).clone();
        let deadline = START + deadline_in;

        w.escrow.fund(&id, &client, &w.token.address, &amount, &deadline);
        prop_assert_eq!(w.held(), amount);
        prop_assert_eq!(w.balance(Who::Client), extra);

        match end {
            Ending::RefundUnassigned => w.escrow.refund(&id),
            _ => {
                w.escrow.assign(&id, &payee);
                // Rejections happen before the deadline, so a submission is
                // always possible; only the last one is kept.
                for r in 0..rejections {
                    w.escrow.submit(&id, &w.evidence(r as u8));
                    w.escrow.reject(&id);
                }
                match end {
                    Ending::Approve => {
                        w.escrow.submit(&id, &w.evidence(0xaa));
                        w.escrow.approve(&id);
                    }
                    Ending::Claim => {
                        w.escrow.submit(&id, &w.evidence(0xaa));
                        w.advance(window);
                        w.escrow.claim(&id);
                    }
                    Ending::RefundAfterDeadline => {
                        // Past the deadline and past the window to dispute
                        // the last rejection, whichever is later.
                        w.env.ledger().set_timestamp(deadline + window + 1);
                        w.escrow.refund(&id);
                    }
                    Ending::Resolve { by_payee, bps } => {
                        if by_payee {
                            w.escrow.submit(&id, &w.evidence(0xaa));
                        }
                        w.escrow.dispute(&id, if by_payee { &payee } else { &client });
                        w.escrow.resolve(&id, &bps);
                    }
                    Ending::TimeoutSettle { by_payee } => {
                        if by_payee {
                            w.escrow.submit(&id, &w.evidence(0xaa));
                        }
                        w.escrow.dispute(&id, if by_payee { &payee } else { &client });
                        // One second early is too early; exactly on time,
                        // anyone may settle.
                        w.advance(dispute_timeout - 1);
                        prop_assert_eq!(
                            outcome(w.escrow.try_settle_dispute_after_timeout(&id)),
                            Err(Error::DisputeTimeoutNotPassed)
                        );
                        w.advance(1);
                        w.escrow.settle_dispute_after_timeout(&id);
                    }
                    Ending::MutualCancel { submitted, bps } => {
                        if submitted {
                            w.escrow.submit(&id, &w.evidence(0xaa));
                        }
                        w.escrow.mutual_cancel(&id, &bps);
                    }
                    Ending::RefundUnassigned => unreachable!(),
                }
            }
        }

        let payee_gain = w.balance(Who::PayeeA);
        let client_gain = w.balance(Who::Client) - extra;
        prop_assert_eq!(w.held(), 0, "contract must end holding nothing");
        prop_assert_eq!(payee_gain + client_gain, amount, "gains must equal the escrow");
        prop_assert!(payee_gain >= 0 && client_gain >= 0);
        let expected_payee = match end {
            Ending::Approve | Ending::Claim => amount,
            Ending::RefundUnassigned | Ending::RefundAfterDeadline => 0,
            Ending::Resolve { bps, .. } | Ending::MutualCancel { bps, .. } => {
                amount * bps as i128 / BPS_DENOMINATOR as i128
            }
            Ending::TimeoutSettle { .. } => {
                amount * TIMEOUT_PAYEE_BPS as i128 / BPS_DENOMINATOR as i128
            }
        };
        prop_assert_eq!(payee_gain, expected_payee);

        // Ended means ended: no second payout by any route.
        let id = w.tid(0);
        prop_assert!(w.escrow.try_approve(&id).is_err());
        prop_assert!(w.escrow.try_claim(&id).is_err());
        prop_assert!(w.escrow.try_refund(&id).is_err());
        prop_assert!(w.escrow.try_resolve(&id, &0).is_err());
        prop_assert!(w.escrow.try_settle_dispute_after_timeout(&id).is_err());
        prop_assert!(w.escrow.try_mutual_cancel(&id, &0).is_err());
        prop_assert_eq!(w.held(), 0);
    }

    #[test]
    fn p1_batch_funding_conserves_every_task(
        amounts in prop::collection::vec(1i128..=MAX_AMOUNT / 10, 1..=10),
        extra in 0i128..=MAX_AMOUNT / 10,
        bps in 0u32..=BPS_DENOMINATOR,
    ) {
        let total: i128 = amounts.iter().sum();
        let w = World::new(MIN_REVIEW_WINDOW_SECS, total + extra);
        let client = w.addr(Who::Client).clone();
        let payee = w.addr(Who::PayeeA).clone();

        let mut items = soroban_sdk::Vec::new(&w.env);
        let mut ids = std::vec::Vec::new();
        for (i, amt) in amounts.iter().enumerate() {
            let id = BytesN::from_array(&w.env, &[10 + i as u8; 32]);
            ids.push(id.clone());
            items.push_back(BatchFundItem {
                task_id: id,
                amount: *amt,
                deadline: START + 86_400 + i as u64,
            });
        }

        let funded = w.escrow.fund_batch(&client, &w.token.address, &items);
        prop_assert_eq!(funded.len() as usize, amounts.len());
        prop_assert_eq!(w.held(), total);
        prop_assert_eq!(w.balance(Who::Client), extra);

        let mut expected_payee = 0i128;
        let mut expected_client = extra;
        for (i, (id, amt)) in ids.iter().zip(amounts.iter()).enumerate() {
            match i % 3 {
                0 => {
                    w.escrow.refund(id);
                    expected_client += *amt;
                }
                1 => {
                    w.escrow.assign(id, &payee);
                    w.escrow.submit(id, &w.evidence(i as u8));
                    w.escrow.approve(id);
                    expected_payee += *amt;
                }
                _ => {
                    w.escrow.assign(id, &payee);
                    w.escrow.mutual_cancel(id, &bps);
                    let p = *amt * bps as i128 / BPS_DENOMINATOR as i128;
                    expected_payee += p;
                    expected_client += *amt - p;
                }
            }
        }
        prop_assert_eq!(w.held(), 0);
        prop_assert_eq!(w.balance(Who::PayeeA), expected_payee);
        prop_assert_eq!(w.balance(Who::Client), expected_client);
    }
}

// ---------------------------------------------------------------------------
// P2: exact model over arbitrary call sequences
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
enum Op {
    Fund {
        task: usize,
        amount: i128,
        deadline_in: u64,
    },
    Assign {
        task: usize,
        to: Who,
    },
    Submit {
        task: usize,
    },
    Reject {
        task: usize,
    },
    Approve {
        task: usize,
    },
    Claim {
        task: usize,
    },
    Abandon {
        task: usize,
    },
    Refund {
        task: usize,
    },
    Dispute {
        task: usize,
        by: Who,
    },
    Resolve {
        task: usize,
        bps: u32,
    },
    SettleAfterTimeout {
        task: usize,
    },
    SetReviewWindow {
        secs: u64,
    },
    SetDisputeTimeout {
        secs: u64,
    },
    Advance {
        secs: u64,
    },
    /// Jump to (or one second before) one of a task's time edges, so the
    /// boundary checks are exercised exactly rather than by luck.
    AdvanceToEdge {
        task: usize,
        edge: Edge,
        early: bool,
    },
}

#[derive(Copy, Clone, Debug)]
enum Edge {
    Deadline,
    ReviewEnds,
    DisputeWindowEnds,
    DisputeTimeoutEnds,
}

fn who() -> impl Strategy<Value = Who> {
    prop_oneof![
        Just(Who::Client),
        Just(Who::PayeeA),
        Just(Who::PayeeB),
        Just(Who::Outsider),
    ]
}

fn op() -> impl Strategy<Value = Op> {
    // Most calls go to one task so long lifecycles (fund, assign, submit,
    // reject, resubmit, timeout) actually happen; the others check that
    // tasks don't interfere.
    let task = prop_oneof![6 => Just(0usize), 3 => Just(1usize), 1 => Just(2usize)];
    prop_oneof![
        3 => (
            task.clone(),
            prop_oneof![1 => -5i128..=0, 9 => 1i128..=MAX_AMOUNT],
            prop_oneof![
                1 => Just(0u64),
                8 => 1u64..=200_000,
                1 => MAX_DEADLINE_SECS - 2..=MAX_DEADLINE_SECS + 2,
            ],
        )
            .prop_map(|(task, amount, deadline_in)| Op::Fund { task, amount, deadline_in }),
        // Assigning the client must fail; the outsider is never assigned, so
        // it stays a non-party for disputes.
        3 => (
            task.clone(),
            prop_oneof![1 => Just(Who::Client), 3 => Just(Who::PayeeA), 2 => Just(Who::PayeeB)],
        )
            .prop_map(|(task, to)| Op::Assign { task, to }),
        3 => task.clone().prop_map(|task| Op::Submit { task }),
        2 => task.clone().prop_map(|task| Op::Reject { task }),
        2 => task.clone().prop_map(|task| Op::Approve { task }),
        2 => task.clone().prop_map(|task| Op::Claim { task }),
        1 => task.clone().prop_map(|task| Op::Abandon { task }),
        2 => task.clone().prop_map(|task| Op::Refund { task }),
        2 => (task.clone(), who()).prop_map(|(task, by)| Op::Dispute { task, by }),
        2 => (
            task.clone(),
            prop_oneof![9 => 0u32..=BPS_DENOMINATOR, 1 => BPS_DENOMINATOR + 1..=u32::MAX],
        )
            .prop_map(|(task, bps)| Op::Resolve { task, bps }),
        2 => task.clone().prop_map(|task| Op::SettleAfterTimeout { task }),
        1 => prop_oneof![
            1 => MIN_REVIEW_WINDOW_SECS - 1..=MIN_REVIEW_WINDOW_SECS,
            8 => MIN_REVIEW_WINDOW_SECS..=7200,
            1 => MAX_REVIEW_WINDOW_SECS..=MAX_REVIEW_WINDOW_SECS + 1,
        ]
        .prop_map(|secs| Op::SetReviewWindow { secs }),
        1 => prop_oneof![
            1 => MIN_DISPUTE_TIMEOUT_SECS - 1..=MIN_DISPUTE_TIMEOUT_SECS,
            8 => MIN_DISPUTE_TIMEOUT_SECS..=MAX_DISPUTE_TIMEOUT_SECS,
            1 => MAX_DISPUTE_TIMEOUT_SECS..=MAX_DISPUTE_TIMEOUT_SECS + 1,
        ]
        .prop_map(|secs| Op::SetDisputeTimeout { secs }),
        3 => prop_oneof![
            1u64..=30,
            30u64..=4_000,
            50_000u64..=250_000,
        ]
        .prop_map(|secs| Op::Advance { secs }),
        4 => (
            task,
            prop_oneof![
                Just(Edge::Deadline),
                Just(Edge::ReviewEnds),
                Just(Edge::DisputeWindowEnds),
                Just(Edge::DisputeTimeoutEnds),
            ],
            any::<bool>(),
        )
            .prop_map(|(task, edge, early)| Op::AdvanceToEdge { task, edge, early }),
    ]
}

/// The model's view of one task.
#[derive(Clone, Debug)]
struct MTask {
    amount: i128,
    deadline: u64,
    window: u64,
    dispute_timeout: u64,
    disputed_at: Option<u64>,
    payee: Option<Who>,
    evidence: Option<u8>,
    submitted_at: u64,
    rejections: u32,
    rejected_at: u64,
    state: TaskState,
}

fn ended(state: TaskState) -> bool {
    matches!(
        state,
        TaskState::Released | TaskState::Refunded | TaskState::Resolved
    )
}

struct Model {
    window: u64,
    dispute_timeout: u64,
    tasks: [Option<MTask>; TASKS],
    balances: [i128; 4],
    held: i128,
    /// Test-only corruption for the P5 self-check: skim one stroop from
    /// every payee payout, mimicking an off-by-one payout bug. Always
    /// `false` outside that self-check.
    planted_bug: bool,
}

impl Model {
    fn task(&self, n: usize) -> Result<&MTask, Error> {
        self.tasks[n].as_ref().ok_or(Error::TaskNotFound)
    }

    /// Seconds to advance for an `AdvanceToEdge`, or 0 when the edge is
    /// unknown or already behind us. `early` stops one second short.
    fn secs_to_edge(&self, task: usize, edge: Edge, early: bool, now: u64) -> u64 {
        let Some(t) = &self.tasks[task] else { return 0 };
        let at = match edge {
            Edge::Deadline => t.deadline,
            Edge::ReviewEnds if t.state == TaskState::Submitted => t.submitted_at + t.window,
            Edge::DisputeWindowEnds if t.rejections > 0 => t.rejected_at + t.window,
            Edge::DisputeTimeoutEnds if t.state == TaskState::Disputed => {
                t.disputed_at.unwrap() + t.dispute_timeout
            }
            _ => return 0,
        };
        let at = if early { at - 1 } else { at };
        at.saturating_sub(now)
    }

    fn pay(&mut self, to: Who, amount: i128) {
        // Planted bug (P5 self-check only): a payee payout lands one stroop
        // short and the stroop stays held, as a buggy contract would leave
        // it. The differential harness must report this, not pass.
        let amount = if self.planted_bug && to != Who::Client && amount > 0 {
            amount - 1
        } else {
            amount
        };
        self.held -= amount;
        self.balances[to as usize] += amount;
    }

    /// Predicts the result of `op` and, when it succeeds, applies it. The
    /// checks mirror the contract's, in the contract's order, so the
    /// predicted error is exact.
    fn apply(&mut self, op: &Op, now: u64, step: u8) -> Result<(), Error> {
        match *op {
            Op::Fund {
                task,
                amount,
                deadline_in,
            } => {
                if amount <= 0 {
                    return Err(Error::InvalidAmount);
                }
                if deadline_in == 0 || deadline_in > MAX_DEADLINE_SECS {
                    return Err(Error::InvalidDeadline);
                }
                if self.tasks[task].is_some() {
                    return Err(Error::TaskExists);
                }
                self.tasks[task] = Some(MTask {
                    amount,
                    deadline: now + deadline_in,
                    window: self.window,
                    dispute_timeout: self.dispute_timeout,
                    disputed_at: None,
                    payee: None,
                    evidence: None,
                    submitted_at: 0,
                    rejections: 0,
                    rejected_at: 0,
                    state: TaskState::Funded,
                });
                self.balances[Who::Client as usize] -= amount;
                self.held += amount;
                Ok(())
            }
            Op::Assign { task, to } => {
                let t = self.task(task)?;
                if t.state != TaskState::Funded {
                    return Err(Error::InvalidState);
                }
                if now >= t.deadline {
                    return Err(Error::DeadlinePassed);
                }
                if to == Who::Client {
                    return Err(Error::InvalidPayee);
                }
                let t = self.tasks[task].as_mut().unwrap();
                t.payee = Some(to);
                t.state = TaskState::Assigned;
                Ok(())
            }
            Op::Submit { task } => {
                let t = self.task(task)?;
                if t.payee.is_none() || t.state != TaskState::Assigned {
                    return Err(Error::InvalidState);
                }
                if now > t.deadline {
                    return Err(Error::DeadlinePassed);
                }
                let t = self.tasks[task].as_mut().unwrap();
                t.evidence = Some(step);
                t.submitted_at = now;
                t.state = TaskState::Submitted;
                Ok(())
            }
            Op::Reject { task } => {
                let t = self.task(task)?;
                if t.state != TaskState::Submitted {
                    return Err(Error::InvalidState);
                }
                if now >= t.submitted_at + t.window {
                    return Err(Error::ReviewWindowClosed);
                }
                let t = self.tasks[task].as_mut().unwrap();
                t.evidence = None;
                t.submitted_at = 0;
                t.rejections += 1;
                t.rejected_at = now;
                t.state = TaskState::Assigned;
                Ok(())
            }
            Op::Approve { task } => {
                let t = self.task(task)?;
                if t.state != TaskState::Submitted {
                    return Err(Error::InvalidState);
                }
                let (payee, amount) = (t.payee.unwrap(), t.amount);
                self.tasks[task].as_mut().unwrap().state = TaskState::Released;
                self.pay(payee, amount);
                Ok(())
            }
            Op::Claim { task } => {
                let t = self.task(task)?;
                if t.payee.is_none() || t.state != TaskState::Submitted {
                    return Err(Error::InvalidState);
                }
                if now < t.submitted_at + t.window {
                    return Err(Error::ReviewWindowOpen);
                }
                let (payee, amount) = (t.payee.unwrap(), t.amount);
                self.tasks[task].as_mut().unwrap().state = TaskState::Released;
                self.pay(payee, amount);
                Ok(())
            }
            Op::Abandon { task } => {
                let t = self.task(task)?;
                if t.payee.is_none()
                    || !matches!(t.state, TaskState::Assigned | TaskState::Submitted)
                {
                    return Err(Error::InvalidState);
                }
                let t = self.tasks[task].as_mut().unwrap();
                t.payee = None;
                t.evidence = None;
                t.submitted_at = 0;
                t.state = TaskState::Funded;
                Ok(())
            }
            Op::Refund { task } => {
                let t = self.task(task)?;
                match t.state {
                    TaskState::Funded => {}
                    TaskState::Assigned => {
                        if now <= t.deadline {
                            return Err(Error::DeadlineNotPassed);
                        }
                        if t.rejections > 0 && now < t.rejected_at + t.window {
                            return Err(Error::ReviewWindowOpen);
                        }
                    }
                    _ => return Err(Error::InvalidState),
                }
                let amount = t.amount;
                self.tasks[task].as_mut().unwrap().state = TaskState::Refunded;
                self.pay(Who::Client, amount);
                Ok(())
            }
            Op::Dispute { task, by } => {
                let t = self.task(task)?;
                if by != Who::Client && Some(by) != t.payee {
                    return Err(Error::NotParty);
                }
                if !matches!(t.state, TaskState::Assigned | TaskState::Submitted) {
                    return Err(Error::InvalidState);
                }
                let t = self.tasks[task].as_mut().unwrap();
                t.state = TaskState::Disputed;
                t.disputed_at = Some(now);
                Ok(())
            }
            Op::Resolve { task, bps } => {
                let t = self.task(task)?;
                if t.state != TaskState::Disputed {
                    return Err(Error::InvalidState);
                }
                if bps > BPS_DENOMINATOR {
                    return Err(Error::InvalidBps);
                }
                let payee = t.payee.unwrap();
                let to_payee = t.amount * bps as i128 / BPS_DENOMINATOR as i128;
                let to_client = t.amount - to_payee;
                self.tasks[task].as_mut().unwrap().state = TaskState::Resolved;
                self.pay(payee, to_payee);
                self.pay(Who::Client, to_client);
                Ok(())
            }
            Op::SettleAfterTimeout { task } => {
                let t = self.task(task)?;
                if t.state != TaskState::Disputed {
                    return Err(Error::InvalidState);
                }
                if now < t.disputed_at.unwrap() + t.dispute_timeout {
                    return Err(Error::DisputeTimeoutNotPassed);
                }
                let payee = t.payee.unwrap();
                let to_payee = t.amount * TIMEOUT_PAYEE_BPS as i128 / BPS_DENOMINATOR as i128;
                let to_client = t.amount - to_payee;
                self.tasks[task].as_mut().unwrap().state = TaskState::Resolved;
                self.pay(payee, to_payee);
                self.pay(Who::Client, to_client);
                Ok(())
            }
            Op::SetReviewWindow { secs } => {
                if !(MIN_REVIEW_WINDOW_SECS..=MAX_REVIEW_WINDOW_SECS).contains(&secs) {
                    return Err(Error::InvalidConfig);
                }
                self.window = secs;
                Ok(())
            }
            Op::SetDisputeTimeout { secs } => {
                if !(MIN_DISPUTE_TIMEOUT_SECS..=MAX_DISPUTE_TIMEOUT_SECS).contains(&secs) {
                    return Err(Error::InvalidConfig);
                }
                self.dispute_timeout = secs;
                Ok(())
            }
            Op::Advance { .. } | Op::AdvanceToEdge { .. } => Ok(()),
        }
    }
}

fn run(w: &World, op: &Op, step: u8) -> Result<(), Error> {
    let e = &w.escrow;
    match *op {
        Op::Fund {
            task,
            amount,
            deadline_in,
        } => outcome(e.try_fund(
            &w.tid(task),
            w.addr(Who::Client),
            &w.token.address,
            &amount,
            &(w.now() + deadline_in),
        )),
        Op::Assign { task, to } => outcome(e.try_assign(&w.tid(task), w.addr(to))),
        Op::Submit { task } => outcome(e.try_submit(&w.tid(task), &w.evidence(step))),
        Op::Reject { task } => outcome(e.try_reject(&w.tid(task))),
        Op::Approve { task } => outcome(e.try_approve(&w.tid(task))),
        Op::Claim { task } => outcome(e.try_claim(&w.tid(task))),
        Op::Abandon { task } => outcome(e.try_abandon(&w.tid(task))),
        Op::Refund { task } => outcome(e.try_refund(&w.tid(task))),
        Op::Dispute { task, by } => outcome(e.try_dispute(&w.tid(task), w.addr(by))),
        Op::Resolve { task, bps } => outcome(e.try_resolve(&w.tid(task), &bps)),
        Op::SettleAfterTimeout { task } => {
            outcome(e.try_settle_dispute_after_timeout(&w.tid(task)))
        }
        Op::SetReviewWindow { secs } => outcome(e.try_set_review_window(&secs)),
        Op::SetDisputeTimeout { secs } => outcome(e.try_set_dispute_timeout(&secs)),
        Op::Advance { secs } => {
            w.advance(secs);
            Ok(())
        }
        Op::AdvanceToEdge { .. } => unreachable!("resolved to Advance by the caller"),
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn p2_random_sequences_match_the_model(
        window in MIN_REVIEW_WINDOW_SECS..=7200,
        ops in proptest::collection::vec(op(), 1..80),
    ) {
        // Enough for every possible fund, so a failed transfer never hides
        // a contract bug.
        let start_balance = MAX_AMOUNT * TASKS as i128;
        let w = World::new(window, start_balance);
        let mut m = Model {
            window,
            dispute_timeout: DEFAULT_DISPUTE_TIMEOUT_SECS,
            tasks: [None, None, None],
            balances: [start_balance, 0, 0, 0],
            held: 0,
            planted_bug: false,
        };
        let total = start_balance;

        for (i, op) in ops.iter().enumerate() {
            let step = (i % 250) as u8 + 1;
            let op = &match *op {
                Op::AdvanceToEdge { task, edge, early } => Op::Advance {
                    secs: m.secs_to_edge(task, edge, early, w.now()),
                },
                ref other => other.clone(),
            };
            let expected = m.apply(op, w.now(), step);
            let actual = run(&w, op, step);
            prop_assert_eq!(actual, expected, "step {}: {:?}", i, op);
            prop_assert_eq!(
                w.escrow.get_dispute_timeout(),
                m.dispute_timeout,
                "step {}: dispute timeout setting",
                i
            );

            // Every balance is exactly what the model says.
            for who in [Who::Client, Who::PayeeA, Who::PayeeB, Who::Outsider] {
                prop_assert_eq!(w.balance(who), m.balances[who as usize], "step {}: {:?} balance", i, who);
            }
            prop_assert_eq!(w.held(), m.held, "step {}: contract balance", i);
            prop_assert_eq!(w.balance(Who::Outsider), 0);
            prop_assert_eq!(w.token.balance(&w.arbiter), 0, "the arbiter is never paid");

            // Conservation, and the contract holds exactly the open tasks.
            let parties: i128 = m.balances.iter().sum();
            prop_assert_eq!(parties + w.held(), total, "step {}: value created or destroyed", i);
            let open: i128 = m.tasks.iter().flatten()
                .filter(|t| !ended(t.state))
                .map(|t| t.amount)
                .sum();
            prop_assert_eq!(w.held(), open, "step {}: held != open escrows", i);

            // The stored task matches the model field by field.
            for (n, mt) in m.tasks.iter().enumerate() {
                match mt {
                    None => prop_assert_eq!(
                        outcome(w.escrow.try_get_task(&w.tid(n))),
                        Err(Error::TaskNotFound)
                    ),
                    Some(mt) => {
                        let t = w.escrow.get_task(&w.tid(n));
                        prop_assert_eq!(t.state, mt.state);
                        prop_assert_eq!(t.amount, mt.amount);
                        prop_assert_eq!(t.deadline, mt.deadline);
                        prop_assert_eq!(t.review_window, mt.window);
                        prop_assert_eq!(
                            w.escrow.get_task_dispute_timeout(&w.tid(n)),
                            mt.dispute_timeout
                        );
                        prop_assert_eq!(w.escrow.get_disputed_at(&w.tid(n)), mt.disputed_at);
                        prop_assert_eq!(t.payee, mt.payee.map(|p| w.addr(p).clone()));
                        prop_assert_eq!(t.evidence, mt.evidence.map(|e| w.evidence(e)));
                        prop_assert_eq!(t.submitted_at, mt.submitted_at);
                        prop_assert_eq!(t.rejections, mt.rejections);
                        prop_assert_eq!(t.rejected_at, mt.rejected_at);
                        prop_assert_eq!(&t.arbiter, &w.arbiter);
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// P3: terms are fixed at funding
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn p3_later_config_changes_do_not_touch_funded_tasks(
        amount in 1i128..=MAX_AMOUNT,
        window in MIN_REVIEW_WINDOW_SECS..=7200,
        new_window in MIN_REVIEW_WINDOW_SECS..=MAX_REVIEW_WINDOW_SECS,
        dispute_timeout in MIN_DISPUTE_TIMEOUT_SECS..=MAX_DISPUTE_TIMEOUT_SECS,
        new_dispute_timeout in MIN_DISPUTE_TIMEOUT_SECS..=MAX_DISPUTE_TIMEOUT_SECS,
        bps in 0u32..=BPS_DENOMINATOR,
    ) {
        let w = World::new(window, amount);
        w.escrow.set_dispute_timeout(&dispute_timeout);
        let id = w.tid(0);
        let payee = w.addr(Who::PayeeA).clone();
        w.escrow.fund(&id, w.addr(Who::Client), &w.token.address, &amount, &(START + 86_400));
        w.escrow.assign(&id, &payee);
        w.escrow.submit(&id, &w.evidence(1));

        let new_arbiter = Address::generate(&w.env);
        w.escrow.set_arbiter(&new_arbiter);
        w.escrow.set_review_window(&new_window);
        w.escrow.set_dispute_timeout(&new_dispute_timeout);

        let t = w.escrow.get_task(&id);
        prop_assert_eq!(&t.arbiter, &w.arbiter);
        prop_assert_eq!(t.review_window, window);
        prop_assert_eq!(w.escrow.get_task_dispute_timeout(&id), dispute_timeout);

        // The claim opens on the funded window, not the new one.
        w.advance(window - 1);
        prop_assert_eq!(outcome(w.escrow.try_claim(&id)), Err(Error::ReviewWindowOpen));
        w.advance(1);
        w.escrow.dispute(&id, w.addr(Who::Client));

        // The timeout fixed at funding governs, not the new setting: one
        // second before it, nobody may settle yet.
        w.advance(dispute_timeout - 1);
        prop_assert_eq!(
            outcome(w.escrow.try_settle_dispute_after_timeout(&id)),
            Err(Error::DisputeTimeoutNotPassed)
        );

        // Only the arbiter fixed at funding may resolve: its address is the one
        // `resolve` requires.
        w.escrow.resolve(&id, &bps);
        let auths = w.env.auths();
        prop_assert_eq!(auths.len(), 1);
        prop_assert_eq!(&auths[0].0, &w.arbiter);
        prop_assert_eq!(w.held(), 0);
    }
}

// ---------------------------------------------------------------------------
// P4: every time limit is exact
// ---------------------------------------------------------------------------

/// A world with task 0 funded by the client, deadline `deadline_in` seconds
/// from now, assigned to PayeeA when `assign` is set.
fn funded(window: u64, deadline_in: u64, assign: bool) -> (World, BytesN<32>, u64) {
    let w = World::new(window, 1_000);
    let id = w.tid(0);
    let deadline = START + deadline_in;
    w.escrow.fund(
        &id,
        w.addr(Who::Client),
        &w.token.address,
        &1_000,
        &deadline,
    );
    if assign {
        w.escrow.assign(&id, w.addr(Who::PayeeA));
    }
    (w, id, deadline)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    /// For random review windows, deadlines and submission times, each time
    /// limit refuses one second early (or late) and allows exactly on time.
    /// A shifted comparison (`<` for `<=`) in any of them fails this test.
    #[test]
    fn p4_time_limits_are_exact(
        window in MIN_REVIEW_WINDOW_SECS..=7 * 24 * 3600,
        deadline_in in 2u64..=MAX_DEADLINE_SECS,
        submit_frac in 0u64..=1_000,
        dispute_timeout in MIN_DISPUTE_TIMEOUT_SECS..=MAX_DISPUTE_TIMEOUT_SECS,
    ) {
        let at = |w: &World, t: u64| w.env.ledger().set_timestamp(t);

        // assign: allowed until the second before the deadline.
        let (w, id, deadline) = funded(window, deadline_in, false);
        at(&w, deadline);
        prop_assert_eq!(outcome(w.escrow.try_assign(&id, w.addr(Who::PayeeA))), Err(Error::DeadlinePassed));
        let (w, id, deadline) = funded(window, deadline_in, false);
        at(&w, deadline - 1);
        prop_assert_eq!(outcome(w.escrow.try_assign(&id, w.addr(Who::PayeeA))), Ok(()));

        // submit: allowed at the deadline, refused one second after.
        let (w, id, deadline) = funded(window, deadline_in, true);
        at(&w, deadline + 1);
        prop_assert_eq!(outcome(w.escrow.try_submit(&id, &w.evidence(1))), Err(Error::DeadlinePassed));
        at(&w, deadline);
        prop_assert_eq!(outcome(w.escrow.try_submit(&id, &w.evidence(1))), Ok(()));

        // refund of assigned work: only once the deadline has passed.
        let (w, id, deadline) = funded(window, deadline_in, true);
        at(&w, deadline);
        prop_assert_eq!(outcome(w.escrow.try_refund(&id)), Err(Error::DeadlineNotPassed));
        at(&w, deadline + 1);
        prop_assert_eq!(outcome(w.escrow.try_refund(&id)), Ok(()));

        // A submission at a random point before the deadline.
        let submitted_at = START + (deadline_in - 1) * submit_frac / 1_000;

        // reject: inside the review window only; claim: from its end.
        let (w, id, _) = funded(window, deadline_in, true);
        at(&w, submitted_at);
        w.escrow.submit(&id, &w.evidence(1));
        at(&w, submitted_at + window - 1);
        prop_assert_eq!(outcome(w.escrow.try_claim(&id)), Err(Error::ReviewWindowOpen));
        prop_assert_eq!(outcome(w.escrow.try_reject(&id)), Ok(()));

        let (w, id, _) = funded(window, deadline_in, true);
        at(&w, submitted_at);
        w.escrow.submit(&id, &w.evidence(1));
        at(&w, submitted_at + window);
        prop_assert_eq!(outcome(w.escrow.try_reject(&id)), Err(Error::ReviewWindowClosed));
        prop_assert_eq!(outcome(w.escrow.try_claim(&id)), Ok(()));
        prop_assert_eq!(w.balance(Who::PayeeA), 1_000);

        // After a rejection the payee keeps one full window to dispute, even
        // past the deadline: refund opens exactly when that window ends.
        let (w, id, deadline) = funded(window, deadline_in, true);
        at(&w, submitted_at);
        w.escrow.submit(&id, &w.evidence(1));
        w.escrow.reject(&id);
        let opens = core::cmp::max(deadline + 1, submitted_at + window);
        at(&w, opens - 1);
        prop_assert!(outcome(w.escrow.try_refund(&id)).is_err());
        at(&w, opens);
        prop_assert_eq!(outcome(w.escrow.try_refund(&id)), Ok(()));
        prop_assert_eq!(w.balance(Who::Client), 1_000);

        // The dispute timeout opens exactly `dispute_timeout` after the
        // dispute: one second early fails, on time settles 50/50.
        let w = World::new(window, 1_000);
        w.escrow.set_dispute_timeout(&dispute_timeout);
        let id = w.tid(0);
        w.escrow.fund(
            &id,
            w.addr(Who::Client),
            &w.token.address,
            &1_000,
            &(START + deadline_in),
        );
        w.escrow.assign(&id, w.addr(Who::PayeeA));
        w.escrow.dispute(&id, w.addr(Who::Client));
        at(&w, START + dispute_timeout - 1);
        prop_assert_eq!(
            outcome(w.escrow.try_settle_dispute_after_timeout(&id)),
            Err(Error::DisputeTimeoutNotPassed)
        );
        at(&w, START + dispute_timeout);
        prop_assert_eq!(outcome(w.escrow.try_settle_dispute_after_timeout(&id)), Ok(()));
        prop_assert_eq!(w.balance(Who::PayeeA), 500);
        prop_assert_eq!(w.balance(Who::Client), 500);
        prop_assert_eq!(w.held(), 0);
    }
}

// ---------------------------------------------------------------------------
// P5: seeded model-based differential test (issue #174)
// ---------------------------------------------------------------------------
//
// P2 above lets proptest generate (and shrink) call sequences. This section
// is the complementary, dependency-free harness: a deterministic seeded
// pseudo-random generator produces the sequence, the same reference `Model`
// predicts every result, and the contract and the model are compared after
// every operation — outcome/error, every balance, the amount held, and the
// stored task state. Because the sequence is a pure function of the seed, a
// failure is reproduced exactly by re-running that seed; the divergence
// report therefore carries the seed and the full sequence up to and
// including the diverging step, so a failing case can be pasted into a
// regression test without re-deriving it.
//
// `planted_bug` exists only to prove the harness can fail: it makes the
// reference model skim one stroop from every payee payout (see
// `Model::pay`), mimicking an off-by-one payout bug in the contract. The
// self-check below asserts that the harness reports that divergence, with
// the sequence, instead of passing silently.

use std::{string::String, vec::Vec};

/// SplitMix64: tiny, deterministic, seedable PRNG. No new dependency, and
/// the same seed yields the same sequence on every platform and run.
struct Rng(u64);

impl Rng {
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    /// Uniform-enough value in `0..n` (`n > 0`); modulo bias is irrelevant
    /// for test-case generation.
    fn below(&mut self, n: u64) -> u64 {
        self.next_u64() % n
    }

    fn range(&mut self, lo: u64, hi: u64) -> u64 {
        lo + self.below(hi - lo + 1)
    }

    fn pick_task(&mut self) -> usize {
        // Bias to task 0 so full lifecycles happen; the others check that
        // tasks do not interfere (mirrors the P2 strategy weights).
        match self.below(10) {
            0..=5 => 0,
            6..=8 => 1,
            _ => 2,
        }
    }
}

/// Generates `len` operations from `seed`. Pure: same seed, same sequence.
fn gen_ops(seed: u64, len: usize) -> Vec<Op> {
    let mut rng = Rng(seed);
    let mut ops = Vec::with_capacity(len);
    for _ in 0..len {
        let task = rng.pick_task();
        let op = match rng.below(36) {
            0..=2 => Op::Fund {
                task,
                // Mostly fundable amounts, sometimes invalid ones.
                amount: if rng.below(10) == 0 {
                    rng.range(0, 5) as i128 - 5
                } else {
                    rng.range(1, 1_000_000) as i128
                },
                deadline_in: match rng.below(10) {
                    0 => 0,
                    1 => rng.range(MAX_DEADLINE_SECS - 2, MAX_DEADLINE_SECS + 2),
                    _ => rng.range(1, 200_000),
                },
            },
            3..=5 => Op::Assign {
                task,
                to: match rng.below(6) {
                    0 => Who::Client,
                    1..=3 => Who::PayeeA,
                    _ => Who::PayeeB,
                },
            },
            6..=8 => Op::Submit { task },
            9..=10 => Op::Reject { task },
            11..=12 => Op::Approve { task },
            13..=14 => Op::Claim { task },
            15 => Op::Abandon { task },
            16..=17 => Op::Refund { task },
            18..=19 => Op::Dispute {
                task,
                by: match rng.below(4) {
                    0 => Who::Client,
                    1 => Who::PayeeA,
                    2 => Who::PayeeB,
                    _ => Who::Outsider,
                },
            },
            20..=21 => Op::Resolve {
                task,
                bps: if rng.below(10) == 0 {
                    BPS_DENOMINATOR + 1 + rng.below(10_000) as u32
                } else {
                    rng.below(BPS_DENOMINATOR as u64 + 1) as u32
                },
            },
            22..=23 => Op::SettleAfterTimeout { task },
            24 => Op::SetReviewWindow {
                secs: match rng.below(10) {
                    0 => rng.range(MIN_REVIEW_WINDOW_SECS - 1, MIN_REVIEW_WINDOW_SECS),
                    1 => rng.range(MAX_REVIEW_WINDOW_SECS, MAX_REVIEW_WINDOW_SECS + 1),
                    _ => rng.range(MIN_REVIEW_WINDOW_SECS, 7_200),
                },
            },
            25 => Op::SetDisputeTimeout {
                secs: match rng.below(10) {
                    0 => rng.range(MIN_DISPUTE_TIMEOUT_SECS - 1, MIN_DISPUTE_TIMEOUT_SECS),
                    1 => rng.range(MAX_DISPUTE_TIMEOUT_SECS, MAX_DISPUTE_TIMEOUT_SECS + 1),
                    _ => rng.range(MIN_DISPUTE_TIMEOUT_SECS, MAX_DISPUTE_TIMEOUT_SECS),
                },
            },
            26..=28 => Op::Advance {
                secs: match rng.below(3) {
                    0 => rng.range(1, 30),
                    1 => rng.range(30, 4_000),
                    _ => rng.range(50_000, 250_000),
                },
            },
            _ => Op::AdvanceToEdge {
                task,
                edge: match rng.below(4) {
                    0 => Edge::Deadline,
                    1 => Edge::ReviewEnds,
                    2 => Edge::DisputeWindowEnds,
                    _ => Edge::DisputeTimeoutEnds,
                },
                early: rng.below(2) == 0,
            },
        };
        ops.push(op);
    }
    ops
}

/// A contract/model mismatch, with everything needed to reproduce it: the
/// seed that generated the sequence and the sequence itself, up to and
/// including the diverging step.
#[derive(Debug)]
struct Divergence {
    seed: u64,
    step: usize,
    detail: String,
    sequence: Vec<Op>,
}

impl core::fmt::Display for Divergence {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        writeln!(
            f,
            "model/contract divergence at step {} (seed {}): {}",
            self.step, self.seed, self.detail
        )?;
        writeln!(
            f,
            "reproduce with gen_ops({}, {}) — failing sequence:",
            self.seed,
            self.sequence.len()
        )?;
        for (i, op) in self.sequence.iter().enumerate() {
            let marker = if i == self.step { " <-- diverges" } else { "" };
            writeln!(f, "  {i}: {op:?}{marker}")?;
        }
        Ok(())
    }
}

/// Runs `ops` against a fresh contract and the reference model, comparing
/// the outcome, every balance, the held amount and each stored task after
/// every operation. `planted_bug` corrupts the model (see the section
/// header) and must only be set by the self-check.
fn run_differential(seed: u64, ops: &[Op], planted_bug: bool) -> Result<(), Divergence> {
    // Vary the review window with the seed, deterministically.
    let window = MIN_REVIEW_WINDOW_SECS + seed % 7_140;
    // Enough for every possible fund (3 tasks of at most 1_000_000 in the
    // generator, plus the hand-written self-check), so a failed transfer
    // never hides a contract bug.
    let start_balance: i128 = 100_000_000;
    let w = World::new(window, start_balance);
    let mut m = Model {
        window,
        dispute_timeout: DEFAULT_DISPUTE_TIMEOUT_SECS,
        tasks: [None, None, None],
        balances: [start_balance, 0, 0, 0],
        held: 0,
        planted_bug,
    };

    let fail = |step: usize, detail: String| Divergence {
        seed,
        step,
        detail,
        sequence: ops[..=step].to_vec(),
    };

    for (i, op) in ops.iter().enumerate() {
        let step = (i % 250) as u8 + 1;
        let op = &match *op {
            Op::AdvanceToEdge { task, edge, early } => Op::Advance {
                secs: m.secs_to_edge(task, edge, early, w.now()),
            },
            ref other => other.clone(),
        };
        let expected = m.apply(op, w.now(), step);
        let actual = run(&w, op, step);
        if actual != expected {
            return Err(fail(
                i,
                std::format!("{op:?}: contract returned {actual:?}, model predicted {expected:?}"),
            ));
        }
        for who in [Who::Client, Who::PayeeA, Who::PayeeB, Who::Outsider] {
            let (actual, expected) = (w.balance(who), m.balances[who as usize]);
            if actual != expected {
                return Err(fail(
                    i,
                    std::format!("{op:?}: {who:?} balance is {actual}, model says {expected}"),
                ));
            }
        }
        if w.held() != m.held {
            return Err(fail(
                i,
                std::format!("{op:?}: contract holds {}, model says {}", w.held(), m.held),
            ));
        }
        let open: i128 = m
            .tasks
            .iter()
            .flatten()
            .filter(|t| !ended(t.state))
            .map(|t| t.amount)
            .sum();
        if w.held() != open {
            return Err(fail(
                i,
                std::format!(
                    "{op:?}: contract holds {}, open escrows sum to {open}",
                    w.held()
                ),
            ));
        }
        for (n, mt) in m.tasks.iter().enumerate() {
            match mt {
                None => {
                    if outcome(w.escrow.try_get_task(&w.tid(n))) != Err(Error::TaskNotFound) {
                        return Err(fail(
                            i,
                            std::format!("{op:?}: task {n} exists on-chain, model has none"),
                        ));
                    }
                }
                Some(mt) => {
                    let t = w.escrow.get_task(&w.tid(n));
                    if t.state != mt.state
                        || t.amount != mt.amount
                        || t.deadline != mt.deadline
                        || t.review_window != mt.window
                        || t.payee != mt.payee.map(|p| w.addr(p).clone())
                        || t.evidence != mt.evidence.map(|e| w.evidence(e))
                        || t.submitted_at != mt.submitted_at
                        || t.rejections != mt.rejections
                        || t.rejected_at != mt.rejected_at
                        || w.escrow.get_task_dispute_timeout(&w.tid(n)) != mt.dispute_timeout
                        || w.escrow.get_disputed_at(&w.tid(n)) != mt.disputed_at
                    {
                        return Err(fail(
                            i,
                            std::format!(
                                "{op:?}: stored task {n} is {t:?}, model says state={:?} \
                                 amount={} deadline={} payee={:?} rejections={}",
                                mt.state,
                                mt.amount,
                                mt.deadline,
                                mt.payee,
                                mt.rejections
                            ),
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

#[test]
fn p5_seeded_random_sequences_match_the_model() {
    // Fixed seed set: deterministic on every run, including the edge seeds
    // 0 and u64::MAX. Each sequence is 64 operations across three tasks.
    let seeds = (0u64..48).chain([u64::MAX, 0xdead_beef_cafe_f00d]);
    for seed in seeds {
        let ops = gen_ops(seed, 64);
        if let Err(divergence) = run_differential(seed, &ops, false) {
            panic!("{divergence}");
        }
    }
}

#[test]
fn p5_generator_is_deterministic() {
    // The reproduction promise in the divergence report rests on this.
    let a = std::format!("{:?}", gen_ops(42, 64));
    let b = std::format!("{:?}", gen_ops(42, 64));
    assert_eq!(a, b);
    assert_ne!(a, std::format!("{:?}", gen_ops(43, 64)));
}

#[test]
fn p5_planted_bug_is_detected_and_reported() {
    // A short lifecycle ending in a payee payout, where the planted
    // one-stroop skim must show up as a balance/held divergence.
    let ops = vec![
        Op::Fund {
            task: 0,
            amount: 1_001,
            deadline_in: 86_400,
        },
        Op::Assign {
            task: 0,
            to: Who::PayeeA,
        },
        Op::Submit { task: 0 },
        Op::Approve { task: 0 },
    ];

    // The correct model passes the very same sequence...
    run_differential(7, &ops, false).expect("correct model must match the contract");

    // ...and the buggy model is caught, at the payout step, with a report
    // naming the seed and showing the full failing sequence.
    let divergence = run_differential(7, &ops, true)
        .expect_err("planted bug must be detected, not pass silently");
    assert_eq!(divergence.step, 3, "divergence must be at the payout");
    let report = std::format!("{divergence}");
    assert!(
        report.contains("seed 7"),
        "report must carry the seed:\n{report}"
    );
    for needle in ["Fund", "Assign", "Submit", "Approve", "diverges"] {
        assert!(
            report.contains(needle),
            "report must show the failing sequence ({needle} missing):\n{report}"
        );
    }
}
