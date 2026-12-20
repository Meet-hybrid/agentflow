extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, Events, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, IntoVal, Map, Symbol, Val, Vec,
};

const START: u64 = 1_000_000;
const REVIEW: u64 = 3_600;
const DEADLINE: u64 = START + 86_400;
const AMOUNT: i128 = 5_000_000;
const DAY: u64 = 86_400;

struct Setup {
    env: Env,
    escrow: TaskEscrowClient<'static>,
    token: TokenClient<'static>,
    other_token: Address,
    admin: Address,
    arbiter: Address,
    client: Address,
    agent: Address,
    stranger: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(START);

    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer.clone());
    let other = env.register_stellar_asset_contract_v2(issuer);
    let token = TokenClient::new(&env, &sac.address());

    let admin = Address::generate(&env);
    let arbiter = Address::generate(&env);
    let id = env.register(
        TaskEscrow,
        (
            admin.clone(),
            arbiter.clone(),
            REVIEW,
            vec![&env, sac.address()],
        ),
    );
    let escrow = TaskEscrowClient::new(&env, &id);

    let client = Address::generate(&env);
    let agent = Address::generate(&env);
    let stranger = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address())
        .mock_all_auths()
        .mint(&client, &(AMOUNT * 10));
    StellarAssetClient::new(&env, &other.address())
        .mock_all_auths()
        .mint(&client, &(AMOUNT * 10));

    Setup {
        env,
        escrow,
        token,
        other_token: other.address(),
        admin,
        arbiter,
        client,
        agent,
        stranger,
    }
}

fn tid(env: &Env, n: u8) -> BytesN<32> {
    BytesN::from_array(env, &[n; 32])
}

fn evidence(env: &Env) -> BytesN<32> {
    BytesN::from_array(env, &[0xee; 32])
}

impl Setup {
    fn fund(&self, n: u8) -> BytesN<32> {
        let id = tid(&self.env, n);
        self.escrow
            .fund(&id, &self.client, &self.token.address, &AMOUNT, &DEADLINE);
        id
    }

    fn assigned(&self, n: u8) -> BytesN<32> {
        let id = self.fund(n);
        self.escrow.assign(&id, &self.agent);
        id
    }

    fn submitted(&self, n: u8) -> BytesN<32> {
        let id = self.assigned(n);
        self.escrow.submit(&id, &evidence(&self.env));
        id
    }

    fn disputed(&self, n: u8) -> BytesN<32> {
        let id = self.assigned(n);
        self.escrow.dispute(&id, &self.client);
        id
    }

    /// Asserts the last invocation published exactly one escrow event: the
    /// `resolved` event for `id` with these fields.
    fn assert_resolved_event(
        &self,
        id: &BytesN<32>,
        payee_amount: i128,
        client_amount: i128,
        payee_bps: u32,
        by_timeout: bool,
    ) {
        let data: Map<Symbol, Val> = Map::from_array(
            &self.env,
            [
                (
                    Symbol::new(&self.env, "payee_amount"),
                    payee_amount.into_val(&self.env),
                ),
                (
                    Symbol::new(&self.env, "client_amount"),
                    client_amount.into_val(&self.env),
                ),
                (
                    Symbol::new(&self.env, "payee_bps"),
                    payee_bps.into_val(&self.env),
                ),
                (
                    Symbol::new(&self.env, "by_timeout"),
                    by_timeout.into_val(&self.env),
                ),
            ],
        );
        assert_eq!(
            self.env
                .events()
                .all()
                .filter_by_contract(&self.escrow.address),
            vec![
                &self.env,
                (
                    self.escrow.address.clone(),
                    vec![
                        &self.env,
                        Symbol::new(&self.env, "resolved").into_val(&self.env),
                        id.clone().into_val(&self.env),
                    ],
                    data.into_val(&self.env),
                ),
            ]
        );
    }

    fn state(&self, id: &BytesN<32>) -> TaskState {
        self.escrow.get_task(id).state
    }

    fn balance(&self, who: &Address) -> i128 {
        self.token.balance(who)
    }

    fn set_time(&self, t: u64) {
        self.env.ledger().set_timestamp(t);
    }

    /// Asserts the last invocation required exactly `signer`'s authorization
    /// for `function` on the escrow contract.
    fn assert_signed_by(&self, signer: &Address, function: &str) {
        let auths = self.env.auths();
        assert_eq!(auths.len(), 1, "expected one authorizer for {function}");
        assert_eq!(&auths[0].0, signer, "wrong authorizer for {function}");
        match &auths[0].1.function {
            AuthorizedFunction::Contract((contract, name, _)) => {
                assert_eq!(contract, &self.escrow.address);
                assert_eq!(name, &Symbol::new(&self.env, function));
            }
            _ => panic!("expected a contract authorization"),
        }
    }

    /// Mocks a signature from `signer` only, for one call to `function`.
    fn only_signer(&self, signer: &Address, function: &'static str, args: Vec<Val>) {
        self.env.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &self.escrow.address,
                fn_name: function,
                args,
                sub_invokes: &[],
            },
        }]);
    }
}

// ----- Funding ---------------------------------------------------------------

#[test]
fn fund_escrows_tokens_and_requires_client_signature() {
    let s = setup();
    let before = s.balance(&s.client);
    let id = s.fund(1);

    let auths = s.env.auths();
    assert_eq!(auths[0].0, s.client);
    assert_eq!(s.balance(&s.client), before - AMOUNT);
    assert_eq!(s.balance(&s.escrow.address), AMOUNT);

    let task = s.escrow.get_task(&id);
    assert_eq!(task.state, TaskState::Funded);
    assert_eq!(task.amount, AMOUNT);
    assert_eq!(task.arbiter, s.arbiter);
    assert_eq!(task.review_window, REVIEW);
    assert_eq!(task.payee, None);
}

#[test]
fn fund_rejects_duplicate_task_id() {
    let s = setup();
    let id = s.fund(1);
    let res = s
        .escrow
        .try_fund(&id, &s.client, &s.token.address, &AMOUNT, &DEADLINE);
    assert_eq!(res, Err(Ok(Error::TaskExists)));
    assert_eq!(s.balance(&s.escrow.address), AMOUNT);
}

#[test]
fn fund_rejects_reuse_of_a_finished_task_id() {
    let s = setup();
    let id = s.fund(1);
    s.escrow.refund(&id);
    let res = s
        .escrow
        .try_fund(&id, &s.client, &s.token.address, &AMOUNT, &DEADLINE);
    assert_eq!(res, Err(Ok(Error::TaskExists)));
}

#[test]
fn fund_rejects_bad_amounts() {
    let s = setup();
    for amount in [0i128, -1, i128::MIN] {
        let res = s.escrow.try_fund(
            &tid(&s.env, 1),
            &s.client,
            &s.token.address,
            &amount,
            &DEADLINE,
        );
        assert_eq!(res, Err(Ok(Error::InvalidAmount)));
    }
}

#[test]
fn fund_rejects_token_not_on_allowlist() {
    let s = setup();
    let res = s.escrow.try_fund(
        &tid(&s.env, 1),
        &s.client,
        &s.other_token,
        &AMOUNT,
        &DEADLINE,
    );
    assert_eq!(res, Err(Ok(Error::TokenNotAllowed)));
}

#[test]
fn fund_rejects_bad_deadlines() {
    let s = setup();
    for deadline in [START - 1, START, START + MAX_DEADLINE_SECS + 1] {
        let res = s.escrow.try_fund(
            &tid(&s.env, 1),
            &s.client,
            &s.token.address,
            &AMOUNT,
            &deadline,
        );
        assert_eq!(res, Err(Ok(Error::InvalidDeadline)), "deadline {deadline}");
    }
    // The maximum horizon itself is allowed.
    s.escrow.fund(
        &tid(&s.env, 2),
        &s.client,
        &s.token.address,
        &AMOUNT,
        &(START + MAX_DEADLINE_SECS),
    );
}

#[test]
fn fund_fails_when_someone_else_signs() {
    let s = setup();
    let id = tid(&s.env, 1);
    let args = (
        id.clone(),
        s.client.clone(),
        s.token.address.clone(),
        AMOUNT,
        DEADLINE,
    )
        .into_val(&s.env);
    s.only_signer(&s.stranger, "fund", args);
    let res = s
        .escrow
        .try_fund(&id, &s.client, &s.token.address, &AMOUNT, &DEADLINE);
    assert!(res.is_err());
    assert_eq!(s.balance(&s.escrow.address), 0);
}

#[test]
fn unknown_task_is_reported() {
    let s = setup();
    assert_eq!(
        s.escrow.try_get_task(&tid(&s.env, 9)),
        Err(Ok(Error::TaskNotFound))
    );
    assert_eq!(
        s.escrow.try_approve(&tid(&s.env, 9)),
        Err(Ok(Error::TaskNotFound))
    );
}

// ----- Happy path ------------------------------------------------------------

#[test]
fn assign_submit_approve_pays_exact_amount_to_payee() {
    let s = setup();
    let id = s.fund(1);

    s.escrow.assign(&id, &s.agent);
    s.assert_signed_by(&s.client, "assign");
    assert_eq!(s.state(&id), TaskState::Assigned);

    s.escrow.submit(&id, &evidence(&s.env));
    s.assert_signed_by(&s.agent, "submit");
    let task = s.escrow.get_task(&id);
    assert_eq!(task.state, TaskState::Submitted);
    assert_eq!(task.evidence, Some(evidence(&s.env)));
    assert_eq!(task.submitted_at, START);

    s.escrow.approve(&id);
    s.assert_signed_by(&s.client, "approve");
    assert_eq!(s.state(&id), TaskState::Released);
    assert_eq!(s.balance(&s.agent), AMOUNT);
    assert_eq!(s.balance(&s.escrow.address), 0);
}

#[test]
fn second_approve_is_rejected_and_pays_nothing() {
    let s = setup();
    let id = s.submitted(1);
    s.escrow.approve(&id);
    assert_eq!(s.escrow.try_approve(&id), Err(Ok(Error::InvalidState)));
    assert_eq!(s.escrow.try_claim(&id), Err(Ok(Error::InvalidState)));
    assert_eq!(s.escrow.try_refund(&id), Err(Ok(Error::InvalidState)));
    assert_eq!(s.balance(&s.agent), AMOUNT);
}

#[test]
fn tasks_are_isolated_from_each_other() {
    let s = setup();
    let a = s.submitted(1);
    let b = s.fund(2);
    s.escrow.approve(&a);
    assert_eq!(s.balance(&s.escrow.address), AMOUNT);
    assert_eq!(s.state(&b), TaskState::Funded);
}

// ----- Authorization -------------------------------------------------------

#[test]
fn approve_fails_for_payee_or_stranger() {
    let s = setup();
    let id = s.submitted(1);
    for signer in [&s.agent, &s.stranger] {
        s.only_signer(signer, "approve", (id.clone(),).into_val(&s.env));
        assert!(s.escrow.try_approve(&id).is_err());
    }
    s.env.mock_all_auths();
    assert_eq!(s.state(&id), TaskState::Submitted);
    assert_eq!(s.balance(&s.agent), 0);
}

#[test]
fn assign_fails_for_non_client() {
    let s = setup();
    let id = s.fund(1);
    s.only_signer(
        &s.agent,
        "assign",
        (id.clone(), s.agent.clone()).into_val(&s.env),
    );
    assert!(s.escrow.try_assign(&id, &s.agent).is_err());
    s.env.mock_all_auths();
    assert_eq!(s.state(&id), TaskState::Funded);
}

#[test]
fn submit_fails_for_non_payee() {
    let s = setup();
    let id = s.assigned(1);
    for signer in [&s.client, &s.stranger] {
        s.only_signer(
            signer,
            "submit",
            (id.clone(), evidence(&s.env)).into_val(&s.env),
        );
        assert!(s.escrow.try_submit(&id, &evidence(&s.env)).is_err());
    }
    s.env.mock_all_auths();
    assert_eq!(s.state(&id), TaskState::Assigned);
}

#[test]
fn refund_fails_for_non_client() {
    let s = setup();
    let id = s.fund(1);
    s.only_signer(&s.stranger, "refund", (id.clone(),).into_val(&s.env));
    assert!(s.escrow.try_refund(&id).is_err());
    s.env.mock_all_auths();
    assert_eq!(s.balance(&s.escrow.address), AMOUNT);
}

#[test]
fn claim_fails_for_client_or_stranger() {
    let s = setup();
    let id = s.submitted(1);
    s.set_time(START + REVIEW);
    for signer in [&s.client, &s.stranger] {
        s.only_signer(signer, "claim", (id.clone(),).into_val(&s.env));
        assert!(s.escrow.try_claim(&id).is_err());
    }
    s.env.mock_all_auths();
    assert_eq!(s.balance(&s.agent), 0);
}

// ----- State and timing rules --------------------------------------------

#[test]
fn approve_requires_a_submission() {
    let s = setup();
    let id = s.fund(1);
    assert_eq!(s.escrow.try_approve(&id), Err(Ok(Error::InvalidState)));
    s.escrow.assign(&id, &s.agent);
    assert_eq!(s.escrow.try_approve(&id), Err(Ok(Error::InvalidState)));
}

#[test]
fn assign_rules() {
    let s = setup();
    let id = s.fund(1);
    assert_eq!(
        s.escrow.try_assign(&id, &s.client),
        Err(Ok(Error::InvalidPayee))
    );
    s.set_time(DEADLINE);
    assert_eq!(
        s.escrow.try_assign(&id, &s.agent),
        Err(Ok(Error::DeadlinePassed))
    );
    s.set_time(START);
    s.escrow.assign(&id, &s.agent);
    assert_eq!(
        s.escrow.try_assign(&id, &s.stranger),
        Err(Ok(Error::InvalidState))
    );
}

#[test]
fn submit_is_allowed_until_the_deadline_inclusive() {
    let s = setup();
    let id = s.assigned(1);
    s.set_time(DEADLINE + 1);
    assert_eq!(
        s.escrow.try_submit(&id, &evidence(&s.env)),
        Err(Ok(Error::DeadlinePassed))
    );
    s.set_time(DEADLINE);
    s.escrow.submit(&id, &evidence(&s.env));
    assert_eq!(s.state(&id), TaskState::Submitted);
}

#[test]
fn reject_then_resubmit_then_approve() {
    let s = setup();
    let id = s.submitted(1);
    s.escrow.reject(&id);
    s.assert_signed_by(&s.client, "reject");
    let task = s.escrow.get_task(&id);
    assert_eq!(task.state, TaskState::Assigned);
    assert_eq!(task.rejections, 1);
    assert_eq!(task.evidence, None);

    s.escrow
        .submit(&id, &BytesN::from_array(&s.env, &[0xab; 32]));
    s.escrow.approve(&id);
    assert_eq!(s.balance(&s.agent), AMOUNT);
}

#[test]
fn reject_must_happen_within_the_review_window() {
    let s = setup();
    let id = s.submitted(1);
    s.set_time(START + REVIEW);
    assert_eq!(s.escrow.try_reject(&id), Err(Ok(Error::ReviewWindowClosed)));
}

#[test]
fn claim_only_after_review_window() {
    let s = setup();
    let id = s.submitted(1);
    s.set_time(START + REVIEW - 1);
    assert_eq!(s.escrow.try_claim(&id), Err(Ok(Error::ReviewWindowOpen)));
    s.set_time(START + REVIEW);
    s.escrow.claim(&id);
    s.assert_signed_by(&s.agent, "claim");
    assert_eq!(s.state(&id), TaskState::Released);
    assert_eq!(s.balance(&s.agent), AMOUNT);
    assert_eq!(s.escrow.try_claim(&id), Err(Ok(Error::InvalidState)));
}

#[test]
fn review_window_change_does_not_affect_funded_tasks() {
    let s = setup();
    let id = s.submitted(1);
    s.escrow.set_review_window(&(REVIEW * 10));
    s.assert_signed_by(&s.admin, "set_review_window");
    s.set_time(START + REVIEW);
    s.escrow.claim(&id);
    assert_eq!(s.balance(&s.agent), AMOUNT);
}

// ----- Refunds ---------------------------------------------------------------

#[test]
fn refund_while_unassigned_returns_full_amount() {
    let s = setup();
    let before = s.balance(&s.client);
    let id = s.fund(1);
    s.escrow.refund(&id);
    s.assert_signed_by(&s.client, "refund");
    assert_eq!(s.state(&id), TaskState::Refunded);
    assert_eq!(s.balance(&s.client), before);
    assert_eq!(s.escrow.try_refund(&id), Err(Ok(Error::InvalidState)));
    assert_eq!(s.balance(&s.client), before);
}

#[test]
fn refund_of_assigned_task_waits_for_deadline() {
    let s = setup();
    let id = s.assigned(1);
    s.set_time(DEADLINE);
    assert_eq!(s.escrow.try_refund(&id), Err(Ok(Error::DeadlineNotPassed)));
    s.set_time(DEADLINE + 1);
    s.escrow.refund(&id);
    assert_eq!(s.state(&id), TaskState::Refunded);
}

#[test]
fn refund_is_blocked_while_a_submission_is_pending() {
    let s = setup();
    let id = s.submitted(1);
    s.set_time(DEADLINE + REVIEW * 2);
    assert_eq!(s.escrow.try_refund(&id), Err(Ok(Error::InvalidState)));
}

#[test]
fn after_a_late_rejection_payee_gets_a_window_to_dispute() {
    let s = setup();
    let id = s.assigned(1);
    // Submit right at the deadline; client rejects shortly after it.
    s.set_time(DEADLINE);
    s.escrow.submit(&id, &evidence(&s.env));
    s.set_time(DEADLINE + 10);
    s.escrow.reject(&id);

    assert_eq!(s.escrow.try_refund(&id), Err(Ok(Error::ReviewWindowOpen)));
    s.escrow.dispute(&id, &s.agent);
    assert_eq!(s.state(&id), TaskState::Disputed);
}

#[test]
fn refund_after_rejection_window_expires() {
    let s = setup();
    let id = s.submitted(1);
    s.set_time(START + 10);
    s.escrow.reject(&id);
    s.set_time(DEADLINE + 1);
    s.escrow.refund(&id);
    assert_eq!(s.state(&id), TaskState::Refunded);
}

#[test]
fn abandon_returns_task_to_funded_for_reassignment_or_refund() {
    let s = setup();
    let id = s.submitted(1);
    s.escrow.abandon(&id);
    s.assert_signed_by(&s.agent, "abandon");
    let task = s.escrow.get_task(&id);
    assert_eq!(task.state, TaskState::Funded);
    assert_eq!(task.payee, None);
    s.escrow.refund(&id);
    assert_eq!(s.balance(&s.escrow.address), 0);
}

// ----- Disputes --------------------------------------------------------------

#[test]
fn dispute_only_by_a_party_and_in_an_active_state() {
    let s = setup();
    let id = s.fund(1);
    assert_eq!(
        s.escrow.try_dispute(&id, &s.client),
        Err(Ok(Error::InvalidState))
    );
    s.escrow.assign(&id, &s.agent);
    assert_eq!(
        s.escrow.try_dispute(&id, &s.stranger),
        Err(Ok(Error::NotParty))
    );
    s.escrow.dispute(&id, &s.client);
    s.assert_signed_by(&s.client, "dispute");
    assert_eq!(s.state(&id), TaskState::Disputed);
}

#[test]
fn dispute_requires_the_disputer_signature() {
    let s = setup();
    let id = s.assigned(1);
    s.only_signer(
        &s.client,
        "dispute",
        (id.clone(), s.agent.clone()).into_val(&s.env),
    );
    assert!(s.escrow.try_dispute(&id, &s.agent).is_err());
    s.env.mock_all_auths();
    assert_eq!(s.state(&id), TaskState::Assigned);
}

#[test]
fn disputed_funds_are_frozen_until_resolved() {
    let s = setup();
    let id = s.submitted(1);
    s.escrow.dispute(&id, &s.agent);
    s.set_time(DEADLINE + REVIEW * 2);
    assert_eq!(s.escrow.try_approve(&id), Err(Ok(Error::InvalidState)));
    assert_eq!(s.escrow.try_claim(&id), Err(Ok(Error::InvalidState)));
    assert_eq!(s.escrow.try_refund(&id), Err(Ok(Error::InvalidState)));
    assert_eq!(s.escrow.try_abandon(&id), Err(Ok(Error::InvalidState)));
    assert_eq!(s.balance(&s.escrow.address), AMOUNT);
}

#[test]
fn resolve_splits_exactly_with_no_rounding_loss() {
    let s = setup();
    let odd: i128 = 1_000_003;
    let id = tid(&s.env, 1);
    s.escrow
        .fund(&id, &s.client, &s.token.address, &odd, &DEADLINE);
    s.escrow.assign(&id, &s.agent);
    s.escrow.dispute(&id, &s.client);
    let client_before = s.balance(&s.client);

    s.escrow.resolve(&id, &3_333);
    s.assert_signed_by(&s.arbiter, "resolve");
    let payee_amount = odd * 3_333 / 10_000;
    assert_eq!(s.balance(&s.agent), payee_amount);
    assert_eq!(s.balance(&s.client), client_before + odd - payee_amount);
    assert_eq!(s.balance(&s.escrow.address), 0);
    assert_eq!(s.state(&id), TaskState::Resolved);
    assert_eq!(
        s.escrow.try_resolve(&id, &10_000),
        Err(Ok(Error::InvalidState))
    );
}

#[test]
fn resolve_extremes_pay_one_side_fully() {
    let s = setup();
    let a = s.assigned(1);
    s.escrow.dispute(&a, &s.agent);
    s.escrow.resolve(&a, &10_000);
    assert_eq!(s.balance(&s.agent), AMOUNT);

    let b = s.assigned(2);
    s.escrow.dispute(&b, &s.agent);
    let client_before = s.balance(&s.client);
    s.escrow.resolve(&b, &0);
    assert_eq!(s.balance(&s.client), client_before + AMOUNT);
    assert_eq!(s.balance(&s.agent), AMOUNT);
}

#[test]
fn resolve_rejects_bps_over_100_percent() {
    let s = setup();
    let id = s.assigned(1);
    s.escrow.dispute(&id, &s.client);
    assert_eq!(
        s.escrow.try_resolve(&id, &10_001),
        Err(Ok(Error::InvalidBps))
    );
}

#[test]
fn only_the_tasks_arbiter_can_resolve() {
    let s = setup();
    let id = s.assigned(1);
    s.escrow.dispute(&id, &s.client);
    for signer in [&s.client, &s.agent, &s.admin] {
        s.only_signer(signer, "resolve", (id.clone(), 10_000u32).into_val(&s.env));
        assert!(s.escrow.try_resolve(&id, &10_000).is_err());
    }
    s.env.mock_all_auths();
    assert_eq!(s.state(&id), TaskState::Disputed);
}

#[test]
fn changing_the_arbiter_does_not_affect_funded_tasks() {
    let s = setup();
    let id = s.assigned(1);
    let new_arbiter = Address::generate(&s.env);
    s.escrow.set_arbiter(&new_arbiter);
    s.assert_signed_by(&s.admin, "set_arbiter");
    s.escrow.dispute(&id, &s.client);

    s.only_signer(&new_arbiter, "resolve", (id.clone(), 0u32).into_val(&s.env));
    assert!(s.escrow.try_resolve(&id, &0).is_err());
    s.env.mock_all_auths();
    s.escrow.resolve(&id, &0);
    s.assert_signed_by(&s.arbiter, "resolve");

    // New tasks use the new arbiter.
    let next = s.fund(2);
    assert_eq!(s.escrow.get_task(&next).arbiter, new_arbiter);
}

// ----- Admin -----------------------------------------------------------------

#[test]
fn admin_functions_require_admin() {
    let s = setup();
    s.only_signer(
        &s.stranger,
        "set_arbiter",
        (s.stranger.clone(),).into_val(&s.env),
    );
    assert!(s.escrow.try_set_arbiter(&s.stranger).is_err());
    s.only_signer(
        &s.stranger,
        "set_token_allowed",
        (s.other_token.clone(), true).into_val(&s.env),
    );
    assert!(s
        .escrow
        .try_set_token_allowed(&s.other_token, &true)
        .is_err());
    s.env.mock_all_auths();
    assert_eq!(s.escrow.get_config().arbiter, s.arbiter);
    assert!(!s.escrow.is_token_allowed(&s.other_token));
}

#[test]
fn token_allowlist_can_be_updated_by_admin() {
    let s = setup();
    s.escrow.set_token_allowed(&s.other_token, &true);
    s.escrow.fund(
        &tid(&s.env, 1),
        &s.client,
        &s.other_token,
        &AMOUNT,
        &DEADLINE,
    );
    s.escrow.set_token_allowed(&s.other_token, &false);
    assert_eq!(
        s.escrow.try_fund(
            &tid(&s.env, 2),
            &s.client,
            &s.other_token,
            &AMOUNT,
            &DEADLINE
        ),
        Err(Ok(Error::TokenNotAllowed))
    );
}

#[test]
fn review_window_bounds_are_enforced() {
    let s = setup();
    assert_eq!(
        s.escrow.try_set_review_window(&0),
        Err(Ok(Error::InvalidConfig))
    );
    assert_eq!(
        s.escrow
            .try_set_review_window(&(MAX_REVIEW_WINDOW_SECS + 1)),
        Err(Ok(Error::InvalidConfig))
    );
}

#[test]
fn bump_extends_existing_tasks_only() {
    let s = setup();
    let id = s.fund(1);
    s.escrow.bump(&id);
    assert_eq!(
        s.escrow.try_bump(&tid(&s.env, 9)),
        Err(Ok(Error::TaskNotFound))
    );
}

// ----- Dispute timeout -------------------------------------------------------

#[test]
fn dispute_timeout_defaults_to_30_days_and_is_snapshotted_at_funding() {
    let s = setup();
    assert_eq!(DEFAULT_DISPUTE_TIMEOUT_SECS, 30 * DAY);
    assert_eq!(s.escrow.get_dispute_timeout(), DEFAULT_DISPUTE_TIMEOUT_SECS);

    let before = s.fund(1);
    assert_eq!(
        s.escrow.get_task_dispute_timeout(&before),
        DEFAULT_DISPUTE_TIMEOUT_SECS
    );

    s.escrow.set_dispute_timeout(&DAY);
    s.assert_signed_by(&s.admin, "set_dispute_timeout");
    assert_eq!(s.escrow.get_dispute_timeout(), DAY);
    // The already-funded task keeps its snapshot; new tasks get the setting.
    assert_eq!(
        s.escrow.get_task_dispute_timeout(&before),
        DEFAULT_DISPUTE_TIMEOUT_SECS
    );
    let after = s.fund(2);
    assert_eq!(s.escrow.get_task_dispute_timeout(&after), DAY);
}

#[test]
fn dispute_timeout_bounds_are_enforced_and_admin_only() {
    let s = setup();
    for bad in [
        0,
        MIN_DISPUTE_TIMEOUT_SECS - 1,
        MAX_DISPUTE_TIMEOUT_SECS + 1,
    ] {
        assert_eq!(
            s.escrow.try_set_dispute_timeout(&bad),
            Err(Ok(Error::InvalidConfig)),
            "timeout {bad}"
        );
    }
    assert_eq!(MIN_DISPUTE_TIMEOUT_SECS, DAY);
    assert_eq!(MAX_DISPUTE_TIMEOUT_SECS, 90 * DAY);
    s.escrow.set_dispute_timeout(&MIN_DISPUTE_TIMEOUT_SECS);
    s.escrow.set_dispute_timeout(&MAX_DISPUTE_TIMEOUT_SECS);

    s.only_signer(&s.stranger, "set_dispute_timeout", (DAY,).into_val(&s.env));
    assert!(s.escrow.try_set_dispute_timeout(&DAY).is_err());
    s.env.mock_all_auths();
    assert_eq!(s.escrow.get_dispute_timeout(), MAX_DISPUTE_TIMEOUT_SECS);
}

#[test]
fn dispute_records_the_dispute_time() {
    let s = setup();
    let id = s.assigned(1);
    assert_eq!(s.escrow.get_disputed_at(&id), None);
    s.set_time(START + 123);
    s.escrow.dispute(&id, &s.agent);
    assert_eq!(s.escrow.get_disputed_at(&id), Some(START + 123));
}

#[test]
fn anyone_settles_50_50_once_the_timeout_passes() {
    let s = setup();
    s.escrow.set_dispute_timeout(&DAY);
    let id = s.disputed(1);
    let client_before = s.balance(&s.client);

    // One second before the timeout: too early, nothing moves.
    s.set_time(START + DAY - 1);
    assert_eq!(
        s.escrow.try_settle_dispute_after_timeout(&id),
        Err(Ok(Error::DisputeTimeoutNotPassed))
    );
    assert_eq!(s.state(&id), TaskState::Disputed);
    assert_eq!(s.balance(&s.escrow.address), AMOUNT);
    assert_eq!(s.balance(&s.agent), 0);

    // Exactly at the timeout: allowed, and needs no signature at all, so
    // any address (here, literally nobody signing) can trigger it.
    s.set_time(START + DAY);
    s.env.mock_auths(&[]);
    s.escrow.settle_dispute_after_timeout(&id);
    assert!(s.env.auths().is_empty());
    // Events are per-invocation, so check before any other contract call.
    s.assert_resolved_event(&id, AMOUNT / 2, AMOUNT / 2, 5_000, true);
    s.env.mock_all_auths();

    assert_eq!(s.state(&id), TaskState::Resolved);
    assert_eq!(s.balance(&s.agent), AMOUNT / 2);
    assert_eq!(s.balance(&s.client), client_before + AMOUNT / 2);
    assert_eq!(s.balance(&s.escrow.address), 0);

    // A second settlement and a normal resolve both fail and pay nothing.
    s.set_time(START + DAY + 1);
    assert_eq!(
        s.escrow.try_settle_dispute_after_timeout(&id),
        Err(Ok(Error::InvalidState))
    );
    assert_eq!(
        s.escrow.try_resolve(&id, &10_000),
        Err(Ok(Error::InvalidState))
    );
    assert_eq!(s.balance(&s.agent), AMOUNT / 2);
    assert_eq!(s.balance(&s.client), client_before + AMOUNT / 2);
}

#[test]
fn timeout_settlement_after_the_timeout_with_odd_and_tiny_amounts() {
    let s = setup();
    s.escrow.set_dispute_timeout(&DAY);

    // Odd amount: the payee share rounds down, the client keeps the rest,
    // exactly as in `resolve`.
    let odd: i128 = 1_000_003;
    let id = tid(&s.env, 1);
    s.escrow
        .fund(&id, &s.client, &s.token.address, &odd, &DEADLINE);
    s.escrow.assign(&id, &s.agent);
    s.escrow.dispute(&id, &s.agent);
    let client_before = s.balance(&s.client);
    s.set_time(START + DAY + 999);
    s.escrow.settle_dispute_after_timeout(&id);
    s.assert_resolved_event(&id, 500_001, 500_002, 5_000, true);
    assert_eq!(s.balance(&s.agent), 500_001);
    assert_eq!(s.balance(&s.client), client_before + 500_002);

    // A single stroop: the payee share is zero, the client gets it all,
    // and no zero transfer is attempted.
    s.set_time(START);
    let tiny = tid(&s.env, 2);
    s.escrow
        .fund(&tiny, &s.client, &s.token.address, &1, &DEADLINE);
    s.escrow.assign(&tiny, &s.agent);
    s.escrow.dispute(&tiny, &s.client);
    let client_before = s.balance(&s.client);
    s.set_time(START + DAY);
    s.escrow.settle_dispute_after_timeout(&tiny);
    s.assert_resolved_event(&tiny, 0, 1, 5_000, true);
    assert_eq!(s.balance(&s.agent), 500_001);
    assert_eq!(s.balance(&s.client), client_before + 1);
    assert_eq!(s.balance(&s.escrow.address), 0);
}

#[test]
fn arbiter_still_resolves_inside_the_timeout() {
    let s = setup();
    s.escrow.set_dispute_timeout(&DAY);
    let id = s.disputed(1);
    s.set_time(START + DAY - 1);
    s.escrow.resolve(&id, &10_000);
    s.assert_signed_by(&s.arbiter, "resolve");
    s.assert_resolved_event(&id, AMOUNT, 0, 10_000, false);
    assert_eq!(s.balance(&s.agent), AMOUNT);

    // And the timeout path is then closed.
    s.set_time(START + DAY);
    assert_eq!(
        s.escrow.try_settle_dispute_after_timeout(&id),
        Err(Ok(Error::InvalidState))
    );
}

#[test]
fn timeout_settlement_requires_a_disputed_task() {
    let s = setup();
    assert_eq!(
        s.escrow.try_settle_dispute_after_timeout(&tid(&s.env, 9)),
        Err(Ok(Error::TaskNotFound))
    );
    let funded = s.fund(1);
    let assigned = s.assigned(2);
    let submitted = s.submitted(3);
    // Even long after any timeout, non-disputed tasks cannot be settled.
    s.set_time(START + MAX_DISPUTE_TIMEOUT_SECS + DAY);
    for id in [&funded, &assigned, &submitted] {
        assert_eq!(
            s.escrow.try_settle_dispute_after_timeout(id),
            Err(Ok(Error::InvalidState))
        );
    }
    assert_eq!(s.balance(&s.escrow.address), AMOUNT * 3);
}

#[test]
fn changing_the_dispute_timeout_does_not_affect_funded_tasks() {
    let s = setup();
    // Funded under the 30-day default; shortening the setting afterwards
    // must not let anyone settle this task after a day.
    let id = s.disputed(1);
    s.escrow.set_dispute_timeout(&DAY);
    s.set_time(START + DAY);
    assert_eq!(
        s.escrow.try_settle_dispute_after_timeout(&id),
        Err(Ok(Error::DisputeTimeoutNotPassed))
    );
    s.set_time(START + DEFAULT_DISPUTE_TIMEOUT_SECS);
    s.escrow.settle_dispute_after_timeout(&id);
    assert_eq!(s.balance(&s.agent), AMOUNT / 2);

    // The other way: funded under a 1-day setting, lengthening it
    // afterwards must not delay settlement.
    s.set_time(START);
    let next = s.disputed(2);
    s.escrow.set_dispute_timeout(&MAX_DISPUTE_TIMEOUT_SECS);
    s.set_time(START + DAY);
    s.escrow.settle_dispute_after_timeout(&next);
    assert_eq!(s.state(&next), TaskState::Resolved);
}

#[test]
fn tasks_without_a_snapshot_use_the_default_timeout() {
    let s = setup();
    s.escrow.set_dispute_timeout(&DAY);
    let id = s.assigned(1);
    // Simulate a task funded before snapshots existed by deleting its
    // snapshot key: the task still loads, and the 30-day default applies
    // even though the current setting is one day.
    let env = s.env.clone();
    let remove_id = id.clone();
    env.as_contract(&s.escrow.address, || {
        env.storage()
            .persistent()
            .remove(&DataKey::TaskDisputeTimeout(remove_id));
    });
    assert_eq!(s.state(&id), TaskState::Assigned);
    assert_eq!(
        s.escrow.get_task_dispute_timeout(&id),
        DEFAULT_DISPUTE_TIMEOUT_SECS
    );
    s.escrow.dispute(&id, &s.client);
    s.set_time(START + DAY);
    assert_eq!(
        s.escrow.try_settle_dispute_after_timeout(&id),
        Err(Ok(Error::DisputeTimeoutNotPassed))
    );
    s.set_time(START + DEFAULT_DISPUTE_TIMEOUT_SECS);
    s.escrow.settle_dispute_after_timeout(&id);
    assert_eq!(s.balance(&s.agent), AMOUNT / 2);
}

#[test]
fn dispute_without_a_recorded_time_stays_with_the_arbiter() {
    let s = setup();
    let id = s.disputed(1);
    // Simulate a task already disputed before dispute times were recorded.
    let env = s.env.clone();
    let remove_id = id.clone();
    env.as_contract(&s.escrow.address, || {
        env.storage()
            .persistent()
            .remove(&DataKey::TaskDisputedAt(remove_id));
    });
    assert_eq!(s.state(&id), TaskState::Disputed);
    assert_eq!(s.escrow.get_disputed_at(&id), None);
    // No start time, so the timeout can never be shown to have passed.
    s.set_time(START + MAX_DISPUTE_TIMEOUT_SECS + DAY);
    assert_eq!(
        s.escrow.try_settle_dispute_after_timeout(&id),
        Err(Ok(Error::DisputeTimeoutNotPassed))
    );
    // The arbiter can still rule.
    s.escrow.resolve(&id, &0);
    assert_eq!(s.state(&id), TaskState::Resolved);
}

// ----- Batch funding (#137) --------------------------------------------------

#[test]
fn fund_batch_one_task_succeeds() {
    let s = setup();
    let before = s.balance(&s.client);
    let id = tid(&s.env, 41);
    let items = vec![
        &s.env,
        BatchFundItem {
            task_id: id.clone(),
            amount: AMOUNT,
            deadline: DEADLINE,
        },
    ];
    let funded = s.escrow.fund_batch(&s.client, &s.token.address, &items);
    let events = s.env.events().all().filter_by_contract(&s.escrow.address);
    assert_eq!(events.events().len(), 1);
    assert_eq!(funded, vec![&s.env, id.clone()]);
    assert_eq!(s.state(&id), TaskState::Funded);
    assert_eq!(s.balance(&s.client), before - AMOUNT);
    assert_eq!(s.balance(&s.escrow.address), AMOUNT);
}

#[test]
fn fund_batch_full_batch_of_ten_succeeds() {
    let s = setup();
    // Mint extra so client has enough for 10 tasks of AMOUNT.
    StellarAssetClient::new(&s.env, &s.token.address)
        .mock_all_auths()
        .mint(&s.client, &(AMOUNT * 10));
    let before = s.balance(&s.client);

    let mut items = Vec::new(&s.env);
    let mut expected_ids = Vec::new(&s.env);
    for i in 0..10u8 {
        let id = tid(&s.env, 100 + i);
        expected_ids.push_back(id.clone());
        items.push_back(BatchFundItem {
            task_id: id,
            amount: AMOUNT,
            deadline: DEADLINE + i as u64,
        });
    }

    let funded = s.escrow.fund_batch(&s.client, &s.token.address, &items);
    let events = s.env.events().all().filter_by_contract(&s.escrow.address);
    assert_eq!(events.events().len(), 10);
    assert_eq!(funded, expected_ids);
    assert_eq!(s.balance(&s.client), before - AMOUNT * 10);
    assert_eq!(s.balance(&s.escrow.address), AMOUNT * 10);
    for id in expected_ids.iter() {
        assert_eq!(s.state(&id), TaskState::Funded);
    }
}

#[test]
fn fund_batch_rejects_empty_and_over_limit() {
    let s = setup();
    let empty: Vec<BatchFundItem> = Vec::new(&s.env);
    assert_eq!(
        s.escrow.try_fund_batch(&s.client, &s.token.address, &empty),
        Err(Ok(Error::InvalidBatchSize))
    );

    let mut eleven = Vec::new(&s.env);
    for i in 0..11u8 {
        eleven.push_back(BatchFundItem {
            task_id: tid(&s.env, 120 + i),
            amount: 100,
            deadline: DEADLINE,
        });
    }
    assert_eq!(
        s.escrow
            .try_fund_batch(&s.client, &s.token.address, &eleven),
        Err(Ok(Error::InvalidBatchSize))
    );
    assert_eq!(s.balance(&s.escrow.address), 0);
}

#[test]
fn fund_batch_rejects_duplicate_and_existing_task_ids() {
    let s = setup();
    let before = s.balance(&s.client);
    let dup = tid(&s.env, 50);
    let dup_items = vec![
        &s.env,
        BatchFundItem {
            task_id: dup.clone(),
            amount: 1_000,
            deadline: DEADLINE,
        },
        BatchFundItem {
            task_id: dup.clone(),
            amount: 2_000,
            deadline: DEADLINE,
        },
    ];
    assert_eq!(
        s.escrow
            .try_fund_batch(&s.client, &s.token.address, &dup_items),
        Err(Ok(Error::TaskExists))
    );
    assert_eq!(s.balance(&s.client), before);
    assert_eq!(s.escrow.try_get_task(&dup), Err(Ok(Error::TaskNotFound)));

    // Existing task id also fails the whole batch.
    let existing = s.fund(51);
    let fresh = tid(&s.env, 52);
    let after_one = s.balance(&s.client);
    let mixed = vec![
        &s.env,
        BatchFundItem {
            task_id: fresh.clone(),
            amount: 1_000,
            deadline: DEADLINE,
        },
        BatchFundItem {
            task_id: existing,
            amount: 1_000,
            deadline: DEADLINE,
        },
    ];
    assert_eq!(
        s.escrow.try_fund_batch(&s.client, &s.token.address, &mixed),
        Err(Ok(Error::TaskExists))
    );
    assert_eq!(s.balance(&s.client), after_one);
    assert_eq!(s.escrow.try_get_task(&fresh), Err(Ok(Error::TaskNotFound)));
}

#[test]
fn fund_batch_rejects_bad_reward_deadline_and_token_atomically() {
    let s = setup();
    let before = s.balance(&s.client);
    let ok_id = tid(&s.env, 60);

    let bad_reward = vec![
        &s.env,
        BatchFundItem {
            task_id: ok_id.clone(),
            amount: 1_000,
            deadline: DEADLINE,
        },
        BatchFundItem {
            task_id: tid(&s.env, 61),
            amount: 0,
            deadline: DEADLINE,
        },
    ];
    assert_eq!(
        s.escrow
            .try_fund_batch(&s.client, &s.token.address, &bad_reward),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(s.escrow.try_get_task(&ok_id), Err(Ok(Error::TaskNotFound)));

    let bad_deadline = vec![
        &s.env,
        BatchFundItem {
            task_id: ok_id.clone(),
            amount: 1_000,
            deadline: DEADLINE,
        },
        BatchFundItem {
            task_id: tid(&s.env, 62),
            amount: 1_000,
            deadline: START + MAX_DEADLINE_SECS + 1,
        },
    ];
    assert_eq!(
        s.escrow
            .try_fund_batch(&s.client, &s.token.address, &bad_deadline),
        Err(Ok(Error::InvalidDeadline))
    );
    assert_eq!(s.escrow.try_get_task(&ok_id), Err(Ok(Error::TaskNotFound)));

    let disallowed = vec![
        &s.env,
        BatchFundItem {
            task_id: ok_id.clone(),
            amount: 1_000,
            deadline: DEADLINE,
        },
    ];
    assert_eq!(
        s.escrow
            .try_fund_batch(&s.client, &s.other_token, &disallowed),
        Err(Ok(Error::TokenNotAllowed))
    );
    assert_eq!(s.balance(&s.client), before);
}

#[test]
fn fund_batch_transfer_failure_leaves_no_funded_task() {
    let s = setup();
    let balance = s.balance(&s.client);
    let id1 = tid(&s.env, 70);
    let id2 = tid(&s.env, 71);
    let items = vec![
        &s.env,
        BatchFundItem {
            task_id: id1.clone(),
            amount: balance,
            deadline: DEADLINE,
        },
        BatchFundItem {
            task_id: id2.clone(),
            amount: 1,
            deadline: DEADLINE,
        },
    ];
    assert!(s
        .escrow
        .try_fund_batch(&s.client, &s.token.address, &items)
        .is_err());
    assert_eq!(s.balance(&s.client), balance);
    assert_eq!(s.balance(&s.escrow.address), 0);
    assert_eq!(s.escrow.try_get_task(&id1), Err(Ok(Error::TaskNotFound)));
    assert_eq!(s.escrow.try_get_task(&id2), Err(Ok(Error::TaskNotFound)));
}

#[test]
fn fund_batch_authorizes_client_once() {
    let s = setup();
    let id1 = tid(&s.env, 72);
    let id2 = tid(&s.env, 73);
    let items = vec![
        &s.env,
        BatchFundItem {
            task_id: id1.clone(),
            amount: 1_000,
            deadline: DEADLINE,
        },
        BatchFundItem {
            task_id: id2.clone(),
            amount: 2_000,
            deadline: DEADLINE,
        },
    ];
    s.escrow
        .mock_auths(&[MockAuth {
            address: &s.client,
            invoke: &MockAuthInvoke {
                contract: &s.escrow.address,
                fn_name: "fund_batch",
                args: (s.client.clone(), s.token.address.clone(), items.clone()).into_val(&s.env),
                sub_invokes: &[MockAuthInvoke {
                    contract: &s.token.address,
                    fn_name: "transfer",
                    args: (s.client.clone(), s.escrow.address.clone(), 3_000i128).into_val(&s.env),
                    sub_invokes: &[],
                }],
            },
        }])
        .fund_batch(&s.client, &s.token.address, &items);
    assert_eq!(s.state(&id1), TaskState::Funded);
    assert_eq!(s.state(&id2), TaskState::Funded);
}

// ----- Mutual cancel (#138) -------------------------------------------------

#[test]
fn mutual_cancel_assigned_and_submitted_splits_and_marks_cancelled() {
    let s = setup();
    let client_start = s.balance(&s.client);
    let id_assigned = s.assigned(80);
    s.escrow
        .mock_auths(&[
            MockAuth {
                address: &s.client,
                invoke: &MockAuthInvoke {
                    contract: &s.escrow.address,
                    fn_name: "mutual_cancel",
                    args: (id_assigned.clone(), 2_500u32).into_val(&s.env),
                    sub_invokes: &[],
                },
            },
            MockAuth {
                address: &s.agent,
                invoke: &MockAuthInvoke {
                    contract: &s.escrow.address,
                    fn_name: "mutual_cancel",
                    args: (id_assigned.clone(), 2_500u32).into_val(&s.env),
                    sub_invokes: &[],
                },
            },
        ])
        .mutual_cancel(&id_assigned, &2_500);
    assert_eq!(s.state(&id_assigned), TaskState::Cancelled);
    assert_eq!(s.balance(&s.agent), AMOUNT / 4);
    assert_eq!(s.balance(&s.client), client_start - AMOUNT / 4);

    // Also works in Submitted state.
    let id_submitted = s.submitted(81);
    s.escrow.mutual_cancel(&id_submitted, &5_000);
    assert_eq!(s.state(&id_submitted), TaskState::Cancelled);
    assert_eq!(s.balance(&s.agent), AMOUNT / 4 + AMOUNT / 2);

    // Repeated cancel and any other state transition fail.
    assert_eq!(
        s.escrow.try_mutual_cancel(&id_submitted, &0),
        Err(Ok(Error::InvalidState))
    );
    assert_eq!(
        s.escrow.try_approve(&id_submitted),
        Err(Ok(Error::InvalidState))
    );
    assert_eq!(
        s.escrow.try_claim(&id_submitted),
        Err(Ok(Error::InvalidState))
    );
    assert_eq!(
        s.escrow.try_refund(&id_submitted),
        Err(Ok(Error::InvalidState))
    );
    assert_eq!(
        s.escrow.try_dispute(&id_submitted, &s.client),
        Err(Ok(Error::InvalidState))
    );
}

#[test]
fn mutual_cancel_requires_both_signatures() {
    let s = setup();
    let id = s.assigned(82);

    // Only client signs.
    assert!(s
        .escrow
        .mock_auths(&[MockAuth {
            address: &s.client,
            invoke: &MockAuthInvoke {
                contract: &s.escrow.address,
                fn_name: "mutual_cancel",
                args: (id.clone(), 5_000u32).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .try_mutual_cancel(&id, &5_000)
        .is_err());

    // Only payee signs.
    assert!(s
        .escrow
        .mock_auths(&[MockAuth {
            address: &s.agent,
            invoke: &MockAuthInvoke {
                contract: &s.escrow.address,
                fn_name: "mutual_cancel",
                args: (id.clone(), 5_000u32).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .try_mutual_cancel(&id, &5_000)
        .is_err());

    // Wrong signer (stranger + client).
    assert!(s
        .escrow
        .mock_auths(&[
            MockAuth {
                address: &s.client,
                invoke: &MockAuthInvoke {
                    contract: &s.escrow.address,
                    fn_name: "mutual_cancel",
                    args: (id.clone(), 5_000u32).into_val(&s.env),
                    sub_invokes: &[],
                },
            },
            MockAuth {
                address: &s.stranger,
                invoke: &MockAuthInvoke {
                    contract: &s.escrow.address,
                    fn_name: "mutual_cancel",
                    args: (id.clone(), 5_000u32).into_val(&s.env),
                    sub_invokes: &[],
                },
            },
        ])
        .try_mutual_cancel(&id, &5_000)
        .is_err());

    assert_eq!(s.state(&id), TaskState::Assigned);
}

#[test]
fn mutual_cancel_rejects_blocked_states_and_invalid_bps() {
    let s = setup();
    let funded = s.fund(83);
    assert_eq!(
        s.escrow.try_mutual_cancel(&funded, &0),
        Err(Ok(Error::InvalidState))
    );

    let disputed = s.disputed(84);
    assert_eq!(
        s.escrow.try_mutual_cancel(&disputed, &0),
        Err(Ok(Error::InvalidState))
    );

    let released = s.submitted(85);
    s.escrow.approve(&released);
    assert_eq!(
        s.escrow.try_mutual_cancel(&released, &0),
        Err(Ok(Error::InvalidState))
    );

    let refunded = s.fund(86);
    s.escrow.refund(&refunded);
    assert_eq!(
        s.escrow.try_mutual_cancel(&refunded, &0),
        Err(Ok(Error::InvalidState))
    );

    let resolved = s.disputed(87);
    s.escrow.resolve(&resolved, &5_000);
    assert_eq!(
        s.escrow.try_mutual_cancel(&resolved, &0),
        Err(Ok(Error::InvalidState))
    );

    let assigned = s.assigned(88);
    assert_eq!(
        s.escrow.try_mutual_cancel(&assigned, &10_001),
        Err(Ok(Error::InvalidBps))
    );
}

#[test]
fn mutual_cancel_extremes_and_odd_amounts_conserve_every_stroop() {
    let s = setup();
    let client_before = s.balance(&s.client);

    // 0 bps -> all to client.
    let id_zero = s.assigned(89);
    s.escrow.mutual_cancel(&id_zero, &0);
    assert_eq!(s.balance(&s.agent), 0);
    assert_eq!(s.balance(&s.client), client_before);

    // 10000 bps -> all to payee.
    let id_full = s.assigned(90);
    s.escrow.mutual_cancel(&id_full, &10_000);
    assert_eq!(s.balance(&s.agent), AMOUNT);
    assert_eq!(s.balance(&s.client), client_before - AMOUNT);

    // 1 stroop at 5000 bps -> 0 payee, 1 client.
    let id_one = tid(&s.env, 91);
    s.escrow
        .fund(&id_one, &s.client, &s.token.address, &1, &DEADLINE);
    s.escrow.assign(&id_one, &s.agent);
    s.escrow.mutual_cancel(&id_one, &5_000);
    assert_eq!(s.balance(&s.agent), AMOUNT);
    assert_eq!(s.balance(&s.client), client_before - AMOUNT);

    // Odd amount 1001 at 3333 bps -> 333 payee, 668 client.
    let id_odd = tid(&s.env, 92);
    s.escrow
        .fund(&id_odd, &s.client, &s.token.address, &1_001, &DEADLINE);
    s.escrow.assign(&id_odd, &s.agent);
    s.escrow.mutual_cancel(&id_odd, &3_333);
    assert_eq!(s.balance(&s.agent), AMOUNT + 333);
    assert_eq!(s.balance(&s.client), client_before - AMOUNT - 333);
    assert_eq!(s.balance(&s.escrow.address), 0);
}
