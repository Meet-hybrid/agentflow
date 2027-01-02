extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, Events, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Bytes, Event, Executable, IntoVal, Map, Symbol, Val, Vec,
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
    fn assert_event(&self, name: &str, id: &BytesN<32>, data: Map<Symbol, Val>) {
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
                        Symbol::new(&self.env, name).into_val(&self.env),
                        id.clone().into_val(&self.env),
                    ],
                    data.into_val(&self.env),
                ),
            ]
        );
    }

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
    /// `resolved` event for `id` with these fields. `amounts` is
    /// `(payee_amount, client_amount, fee_amount)`.
    fn assert_resolved_event(
        &self,
        id: &BytesN<32>,
        amounts: (i128, i128, i128),
        treasury: Option<&Address>,
        payee_bps: u32,
        by_timeout: bool,
    ) {
        let (payee_amount, client_amount, fee_amount) = amounts;
        let mut data: Map<Symbol, Val> = Map::from_array(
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
                    Symbol::new(&self.env, "fee_amount"),
                    fee_amount.into_val(&self.env),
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
        // `#[contractevent]` omits `Option::None` fields from the event map.
        if let Some(addr) = treasury {
            data.set(Symbol::new(&self.env, "treasury"), addr.into_val(&self.env));
        }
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

    fn assert_released_event(
        &self,
        id: &BytesN<32>,
        payee: &Address,
        amount: i128,
        fee_amount: i128,
        treasury: Option<&Address>,
        by_timeout: bool,
    ) {
        let mut data: Map<Symbol, Val> = Map::from_array(
            &self.env,
            [
                (Symbol::new(&self.env, "payee"), payee.into_val(&self.env)),
                (Symbol::new(&self.env, "amount"), amount.into_val(&self.env)),
                (
                    Symbol::new(&self.env, "fee_amount"),
                    fee_amount.into_val(&self.env),
                ),
                (
                    Symbol::new(&self.env, "by_timeout"),
                    by_timeout.into_val(&self.env),
                ),
            ],
        );
        if let Some(addr) = treasury {
            data.set(Symbol::new(&self.env, "treasury"), addr.into_val(&self.env));
        }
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
                        Symbol::new(&self.env, "released").into_val(&self.env),
                        id.clone().into_val(&self.env),
                    ],
                    data.into_val(&self.env),
                ),
            ]
        );
    }

    fn assert_refunded_event(
        &self,
        id: &BytesN<32>,
        client: &Address,
        amount: i128,
        fee_amount: i128,
        treasury: Option<&Address>,
    ) {
        let mut data: Map<Symbol, Val> = Map::from_array(
            &self.env,
            [
                (Symbol::new(&self.env, "client"), client.into_val(&self.env)),
                (Symbol::new(&self.env, "amount"), amount.into_val(&self.env)),
                (
                    Symbol::new(&self.env, "fee_amount"),
                    fee_amount.into_val(&self.env),
                ),
            ],
        );
        if let Some(addr) = treasury {
            data.set(Symbol::new(&self.env, "treasury"), addr.into_val(&self.env));
        }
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
                        Symbol::new(&self.env, "refunded").into_val(&self.env),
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

#[test]
fn escrow_events_match_topics_and_payload_schema() {
    let s = setup();

    let funded = s.fund(1);
    s.assert_event(
        "funded",
        &funded,
        Map::from_array(
            &s.env,
            [
                (
                    Symbol::new(&s.env, "client"),
                    s.client.clone().into_val(&s.env),
                ),
                (
                    Symbol::new(&s.env, "token"),
                    s.token.address.clone().into_val(&s.env),
                ),
                (Symbol::new(&s.env, "amount"), AMOUNT.into_val(&s.env)),
                (Symbol::new(&s.env, "deadline"), DEADLINE.into_val(&s.env)),
            ],
        ),
    );

    s.escrow.extend_deadline(&funded, &(DEADLINE + 60));
    s.assert_event(
        "deadline_extended",
        &funded,
        Map::from_array(
            &s.env,
            [(
                Symbol::new(&s.env, "new_deadline"),
                (DEADLINE + 60).into_val(&s.env),
            )],
        ),
    );

    s.escrow.assign(&funded, &s.agent);
    s.assert_event(
        "assigned",
        &funded,
        Map::from_array(
            &s.env,
            [(
                Symbol::new(&s.env, "payee"),
                s.agent.clone().into_val(&s.env),
            )],
        ),
    );
    let first_evidence = evidence(&s.env);
    s.escrow.submit(&funded, &first_evidence);
    s.assert_event(
        "submitted",
        &funded,
        Map::from_array(
            &s.env,
            [
                (
                    Symbol::new(&s.env, "evidence"),
                    first_evidence.into_val(&s.env),
                ),
                (Symbol::new(&s.env, "submitted_at"), START.into_val(&s.env)),
            ],
        ),
    );
    s.escrow.reject(&funded);
    s.assert_event(
        "rejected",
        &funded,
        Map::from_array(
            &s.env,
            [(Symbol::new(&s.env, "rejections"), 1u32.into_val(&s.env))],
        ),
    );
    let second_evidence = BytesN::from_array(&s.env, &[0xab; 32]);
    s.escrow.submit(&funded, &second_evidence);
    s.assert_event(
        "submitted",
        &funded,
        Map::from_array(
            &s.env,
            [
                (
                    Symbol::new(&s.env, "evidence"),
                    second_evidence.into_val(&s.env),
                ),
                (Symbol::new(&s.env, "submitted_at"), START.into_val(&s.env)),
            ],
        ),
    );
    s.escrow.approve(&funded);
    s.assert_released_event(&funded, &s.agent, AMOUNT, 0, None, false);

    let refunded = s.fund(2);
    s.escrow.refund(&refunded);
    s.assert_refunded_event(&refunded, &s.client, AMOUNT, 0, None);

    let abandoned = s.assigned(3);
    s.escrow.abandon(&abandoned);
    s.assert_event(
        "abandoned",
        &abandoned,
        Map::from_array(
            &s.env,
            [(
                Symbol::new(&s.env, "payee"),
                s.agent.clone().into_val(&s.env),
            )],
        ),
    );

    let disputed = s.assigned(4);
    s.escrow.dispute(&disputed, &s.agent);
    s.assert_event(
        "disputed",
        &disputed,
        Map::from_array(
            &s.env,
            [(Symbol::new(&s.env, "by"), s.agent.clone().into_val(&s.env))],
        ),
    );
    s.escrow.resolve(&disputed, &3_333);
    s.assert_resolved_event(&disputed, (1_666_500, 3_333_500, 0), None, 3_333, false);

    let claimed = s.submitted(5);
    s.set_time(START + REVIEW);
    s.escrow.claim(&claimed);
    s.assert_released_event(&claimed, &s.agent, AMOUNT, 0, None, true);

    let snapshot = include_str!("../event-schema.json");
    for event in [
        "funded",
        "reward_increased",
        "assigned",
        "submitted",
        "deadline_extended",
        "rejected",
        "abandoned",
        "released",
        "refunded",
        "disputed",
        "resolved",
        "task_migrated",
        "tasks_migrated",
        "contract_paused",
        "contract_unpaused",
        "admin_proposed",
        "admin_cancelled",
        "admin_accepted",
        "milestone_changed",
        "batch_funded",
        "mutually_cancelled",
        "upgrade_proposed",
        "upgrade_executed",
        "upgrade_cancelled",
    ] {
        assert!(snapshot.contains(&std::format!("\"name\": \"{event}\"")));
    }
    for field in [
        "\"topics\": [\"event_name\", \"task_id\"]",
        "\"client\": \"Address\"",
        "\"token\": \"Address\"",
        "\"amount\": \"i128\"",
        "\"deadline\": \"u64\"",
        "\"payee\": \"Address\"",
        "\"evidence\": \"BytesN<32>\"",
        "\"submitted_at\": \"u64\"",
        "\"rejections\": \"u32\"",
        "\"by_timeout\": \"bool\"",
        "\"by\": \"Address\"",
        "\"payee_amount\": \"i128\"",
        "\"client_amount\": \"i128\"",
        "\"payee_bps\": \"u32\"",
        "\"fee_amount\": \"i128\"",
        "\"treasury\": \"Option<Address>\"",
        "\"new_deadline\": \"u64\"",
        "\"to_version\": \"u32\"",
    ] {
        assert!(snapshot.contains(field), "schema snapshot missing {field}");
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

#[test]
fn batch_lookup_matches_single_reads_in_order_and_does_not_bump_ttl() {
    use soroban_sdk::testutils::storage::Persistent as _;

    let s = setup();
    let first = s.fund(1);
    let second = s.assigned(2);
    let missing = tid(&s.env, 9);
    let key = DataKey::Task(first.clone());
    let ttl = || {
        s.env.as_contract(&s.escrow.address, || {
            s.env.storage().persistent().get_ttl(&key)
        })
    };
    let before = ttl();
    let ids = vec![
        &s.env,
        second.clone(),
        missing,
        first.clone(),
        second.clone(),
    ];
    let tasks = s.escrow.get_tasks(&ids);
    assert_eq!(tasks.len(), ids.len());
    for (id, task) in ids.iter().zip(tasks.iter()) {
        if id == tid(&s.env, 9) {
            assert_eq!(task, None);
        } else {
            assert_eq!(task, Some(s.escrow.get_task(&id)));
        }
    }
    assert_eq!(ttl(), before);
}

#[test]
fn batch_lookup_enforces_limit() {
    let s = setup();
    let mut ids = Vec::new(&s.env);
    assert_eq!(s.escrow.get_tasks(&ids).len(), 0);
    for _ in 0..MAX_TASKS_PER_LOOKUP {
        ids.push_back(tid(&s.env, 9));
    }
    assert_eq!(s.escrow.get_tasks(&ids).len(), MAX_TASKS_PER_LOOKUP);
    ids.push_back(tid(&s.env, 9));
    assert_eq!(s.escrow.try_get_tasks(&ids), Err(Ok(Error::BatchTooLarge)));
}

// ----- Top-up ----------------------------------------------------------------

const TOP_UP: i128 = 1_234_567;

impl Setup {
    /// Asserts the last invocation published exactly one escrow event: the
    /// `reward_increased` event for `id` with these fields.
    fn assert_reward_increased_event(&self, id: &BytesN<32>, amount: i128, total: i128) {
        let data: Map<Symbol, Val> = Map::from_array(
            &self.env,
            [
                (Symbol::new(&self.env, "amount"), amount.into_val(&self.env)),
                (Symbol::new(&self.env, "total"), total.into_val(&self.env)),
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
                        Symbol::new(&self.env, "reward_increased").into_val(&self.env),
                        id.clone().into_val(&self.env),
                    ],
                    data.into_val(&self.env),
                ),
            ]
        );
    }

    /// A funded task whose reward was raised by `TOP_UP`.
    fn topped_up(&self, n: u8) -> BytesN<32> {
        let id = self.fund(n);
        self.escrow.top_up(&id, &TOP_UP);
        id
    }
}

#[test]
fn top_up_moves_tokens_raises_the_reward_and_requires_client_signature() {
    let s = setup();
    let id = s.fund(1);
    let client_before = s.balance(&s.client);

    s.escrow.top_up(&id, &TOP_UP);
    s.assert_signed_by(&s.client, "top_up");
    s.assert_reward_increased_event(&id, TOP_UP, AMOUNT + TOP_UP);

    let task = s.escrow.get_task(&id);
    assert_eq!(task.amount, AMOUNT + TOP_UP);
    assert_eq!(task.state, TaskState::Funded);
    assert_eq!(s.balance(&s.client), client_before - TOP_UP);
    assert_eq!(s.balance(&s.escrow.address), AMOUNT + TOP_UP);

    // Top-ups add up.
    s.escrow.top_up(&id, &1);
    s.assert_reward_increased_event(&id, 1, AMOUNT + TOP_UP + 1);
    assert_eq!(s.escrow.get_task(&id).amount, AMOUNT + TOP_UP + 1);
    assert_eq!(s.balance(&s.escrow.address), AMOUNT + TOP_UP + 1);
}

#[test]
fn top_up_fails_when_someone_else_signs() {
    let s = setup();
    let id = s.fund(1);
    for signer in [&s.agent, &s.stranger, &s.admin, &s.arbiter] {
        s.only_signer(signer, "top_up", (id.clone(), TOP_UP).into_val(&s.env));
        assert!(s.escrow.try_top_up(&id, &TOP_UP).is_err());
    }
    s.env.mock_all_auths();
    assert_eq!(s.escrow.get_task(&id).amount, AMOUNT);
    assert_eq!(s.balance(&s.escrow.address), AMOUNT);
}

#[test]
fn top_up_rejects_non_positive_amounts_and_overflow() {
    let s = setup();
    let id = s.fund(1);
    for amount in [0i128, -1, i128::MIN] {
        assert_eq!(
            s.escrow.try_top_up(&id, &amount),
            Err(Ok(Error::InvalidAmount)),
            "amount {amount}"
        );
    }
    // The new total would overflow: rejected before any transfer.
    assert_eq!(
        s.escrow.try_top_up(&id, &i128::MAX),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(s.escrow.get_task(&id).amount, AMOUNT);
    assert_eq!(s.balance(&s.escrow.address), AMOUNT);
}

#[test]
fn top_up_only_before_the_deadline() {
    let s = setup();
    let id = s.fund(1);
    s.set_time(DEADLINE - 1);
    s.escrow.top_up(&id, &TOP_UP);
    s.set_time(DEADLINE);
    assert_eq!(
        s.escrow.try_top_up(&id, &TOP_UP),
        Err(Ok(Error::DeadlinePassed))
    );
    s.set_time(DEADLINE + DAY);
    assert_eq!(
        s.escrow.try_top_up(&id, &TOP_UP),
        Err(Ok(Error::DeadlinePassed))
    );
    assert_eq!(s.escrow.get_task(&id).amount, AMOUNT + TOP_UP);
}

#[test]
fn top_up_only_while_funded() {
    let s = setup();
    let assigned = s.assigned(1);
    let submitted = s.submitted(2);
    let disputed = s.disputed(3);
    let released = s.submitted(4);
    s.escrow.approve(&released);
    let refunded = s.fund(5);
    s.escrow.refund(&refunded);
    let resolved = s.disputed(6);
    s.escrow.resolve(&resolved, &5_000);
    let held = s.balance(&s.escrow.address);

    for id in [assigned, submitted, disputed, released, refunded, resolved] {
        assert_eq!(
            s.escrow.try_top_up(&id, &TOP_UP),
            Err(Ok(Error::InvalidState))
        );
    }
    assert_eq!(s.balance(&s.escrow.address), held);
    assert_eq!(
        s.escrow.try_top_up(&tid(&s.env, 9), &TOP_UP),
        Err(Ok(Error::TaskNotFound))
    );
}

#[test]
fn top_up_survives_an_abandon_and_reassignment() {
    let s = setup();
    let id = s.topped_up(1);
    s.escrow.assign(&id, &s.agent);
    s.escrow.abandon(&id);
    // Back to Funded, so it may be topped up again.
    s.escrow.top_up(&id, &TOP_UP);
    assert_eq!(s.escrow.get_task(&id).amount, AMOUNT + 2 * TOP_UP);
}

#[test]
fn every_payout_pays_the_topped_up_total() {
    let total = AMOUNT + TOP_UP;

    // Refund.
    let s = setup();
    let id = s.topped_up(1);
    let before = s.balance(&s.client);
    s.escrow.refund(&id);
    assert_eq!(s.balance(&s.client), before + total);
    assert_eq!(s.balance(&s.escrow.address), 0);

    // Approve.
    let s = setup();
    let id = s.topped_up(1);
    s.escrow.assign(&id, &s.agent);
    s.escrow.submit(&id, &evidence(&s.env));
    s.escrow.approve(&id);
    assert_eq!(s.balance(&s.agent), total);
    assert_eq!(s.balance(&s.escrow.address), 0);

    // Claim after the review window.
    let s = setup();
    let id = s.topped_up(1);
    s.escrow.assign(&id, &s.agent);
    s.escrow.submit(&id, &evidence(&s.env));
    s.set_time(START + REVIEW);
    s.escrow.claim(&id);
    assert_eq!(s.balance(&s.agent), total);
    assert_eq!(s.balance(&s.escrow.address), 0);

    // Refund after the deadline.
    let s = setup();
    let id = s.topped_up(1);
    s.escrow.assign(&id, &s.agent);
    s.set_time(DEADLINE + 1);
    let before = s.balance(&s.client);
    s.escrow.refund(&id);
    assert_eq!(s.balance(&s.client), before + total);
    assert_eq!(s.balance(&s.escrow.address), 0);

    // Arbiter ruling, at an uneven split.
    let s = setup();
    let id = s.topped_up(1);
    s.escrow.assign(&id, &s.agent);
    s.escrow.dispute(&id, &s.client);
    let before = s.balance(&s.client);
    s.escrow.resolve(&id, &3_333);
    let to_payee = total * 3_333 / 10_000;
    assert_eq!(s.balance(&s.agent), to_payee);
    assert_eq!(s.balance(&s.client), before + total - to_payee);
    assert_eq!(s.balance(&s.escrow.address), 0);

    // Dispute-timeout settlement.
    let s = setup();
    let id = s.topped_up(1);
    s.escrow.assign(&id, &s.agent);
    s.escrow.dispute(&id, &s.agent);
    s.set_time(START + DEFAULT_DISPUTE_TIMEOUT_SECS);
    let before = s.balance(&s.client);
    s.escrow.settle_dispute_after_timeout(&id);
    let to_payee = total * TIMEOUT_PAYEE_BPS as i128 / BPS_DENOMINATOR as i128;
    assert_eq!(s.balance(&s.agent), to_payee);
    assert_eq!(s.balance(&s.client), before + total - to_payee);
    assert_eq!(s.balance(&s.escrow.address), 0);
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

// ----- Deadline extension ----------------------------------------------------

#[test]
fn extend_deadline_is_allowed_while_task_is_active() {
    let s = setup();
    let new_deadline = DEADLINE + 3_600;

    let funded = s.fund(1);
    s.escrow.extend_deadline(&funded, &new_deadline);
    s.assert_signed_by(&s.client, "extend_deadline");
    assert_eq!(s.escrow.get_task(&funded).deadline, new_deadline);

    let assigned = s.assigned(2);
    s.escrow.extend_deadline(&assigned, &new_deadline);
    assert_eq!(s.escrow.get_task(&assigned).deadline, new_deadline);

    let submitted = s.submitted(3);
    s.escrow.extend_deadline(&submitted, &new_deadline);
    assert_eq!(s.escrow.get_task(&submitted).deadline, new_deadline);
}

#[test]
fn extend_deadline_emits_an_event() {
    let s = setup();
    let id = s.fund(1);
    let new_deadline = DEADLINE + 3_600;
    s.escrow.extend_deadline(&id, &new_deadline);

    let events = s.env.events().all();
    assert_eq!(
        events.events(),
        &[DeadlineExtended {
            task_id: id,
            new_deadline,
        }
        .to_xdr(&s.env, &s.escrow.address)]
    );
}

#[test]
fn extend_deadline_fails_for_non_client() {
    let s = setup();
    let id = s.assigned(1);
    let new_deadline = DEADLINE + 3_600;
    for signer in [&s.agent, &s.stranger, &s.admin] {
        s.only_signer(
            signer,
            "extend_deadline",
            (id.clone(), new_deadline).into_val(&s.env),
        );
        assert!(s.escrow.try_extend_deadline(&id, &new_deadline).is_err());
    }
    s.env.mock_all_auths();
    assert_eq!(s.escrow.get_task(&id).deadline, DEADLINE);
}

#[test]
fn extend_deadline_rejects_shorter_or_equal_deadline() {
    let s = setup();
    let id = s.fund(1);
    for new_deadline in [DEADLINE - 1, DEADLINE] {
        assert_eq!(
            s.escrow.try_extend_deadline(&id, &new_deadline),
            Err(Ok(Error::InvalidDeadline)),
            "deadline {new_deadline}"
        );
    }
    assert_eq!(s.escrow.get_task(&id).deadline, DEADLINE);
}

#[test]
fn extend_deadline_must_be_within_the_max_horizon() {
    let s = setup();
    let id = s.fund(1);
    assert_eq!(
        s.escrow
            .try_extend_deadline(&id, &(START + MAX_DEADLINE_SECS + 1)),
        Err(Ok(Error::InvalidDeadline))
    );
    // The maximum horizon itself is allowed.
    let farthest = START + MAX_DEADLINE_SECS;
    s.escrow.extend_deadline(&id, &farthest);
    assert_eq!(s.escrow.get_task(&id).deadline, farthest);
}

#[test]
fn extend_deadline_requires_a_future_deadline() {
    let s = setup();
    let id = s.assigned(1);
    s.set_time(DEADLINE + 10);
    // Later than the old deadline, but already in the past.
    assert_eq!(
        s.escrow.try_extend_deadline(&id, &(DEADLINE + 5)),
        Err(Ok(Error::InvalidDeadline))
    );
    let future = DEADLINE + 3_600;
    s.escrow.extend_deadline(&id, &future);
    assert_eq!(s.escrow.get_task(&id).deadline, future);
}

#[test]
fn extend_deadline_is_rejected_in_terminal_and_disputed_states() {
    let s = setup();
    let new_deadline = DEADLINE + 3_600;

    let released = s.submitted(1);
    s.escrow.approve(&released);
    assert_eq!(
        s.escrow.try_extend_deadline(&released, &new_deadline),
        Err(Ok(Error::InvalidState))
    );

    let refunded = s.fund(2);
    s.escrow.refund(&refunded);
    assert_eq!(
        s.escrow.try_extend_deadline(&refunded, &new_deadline),
        Err(Ok(Error::InvalidState))
    );

    let disputed = s.assigned(3);
    s.escrow.dispute(&disputed, &s.client);
    assert_eq!(
        s.escrow.try_extend_deadline(&disputed, &new_deadline),
        Err(Ok(Error::InvalidState))
    );

    let resolved = s.assigned(4);
    s.escrow.dispute(&resolved, &s.client);
    s.escrow.resolve(&resolved, &5_000);
    assert_eq!(
        s.escrow.try_extend_deadline(&resolved, &new_deadline),
        Err(Ok(Error::InvalidState))
    );
}

#[test]
fn extend_deadline_reports_an_unknown_task() {
    let s = setup();
    assert_eq!(
        s.escrow
            .try_extend_deadline(&tid(&s.env, 9), &(START + 10_000)),
        Err(Ok(Error::TaskNotFound))
    );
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
fn upgrades_require_admin_timelock_and_can_be_cancelled() {
    let s = setup();
    let wasm_hash = BytesN::from_array(&s.env, &[0x42; 32]);

    s.only_signer(
        &s.stranger,
        "propose_upgrade",
        (wasm_hash.clone(),).into_val(&s.env),
    );
    assert!(s.escrow.try_propose_upgrade(&wasm_hash).is_err());
    s.env.mock_all_auths();

    s.escrow.propose_upgrade(&wasm_hash);
    s.assert_signed_by(&s.admin, "propose_upgrade");
    s.only_signer(&s.stranger, "execute_upgrade", ().into_val(&s.env));
    assert!(s.escrow.try_execute_upgrade().is_err());
    s.env.mock_all_auths();
    assert_eq!(
        s.escrow.try_execute_upgrade(),
        Err(Ok(Error::UpgradeTooEarly))
    );

    s.escrow.cancel_upgrade();
    s.assert_signed_by(&s.admin, "cancel_upgrade");
    assert_eq!(
        s.escrow.try_execute_upgrade(),
        Err(Ok(Error::UpgradeNotProposed))
    );
}

/// The smallest WASM the network accepts: a module header and the section that
/// names the protocol version it was built for.
fn minimal_wasm(env: &Env) -> Bytes {
    let mut wasm = std::vec![0, b'a', b's', b'm', 1, 0, 0, 0];
    let name = b"contractenvmetav0";
    wasm.extend([0, 1 + name.len() as u8 + 12, name.len() as u8]);
    wasm.extend(name);
    wasm.extend([0; 4]);
    wasm.extend(env.ledger().get().protocol_version.to_be_bytes());
    wasm.extend([0; 4]);
    Bytes::from_slice(env, &wasm)
}

#[test]
fn upgrade_replaces_the_code_once_the_timelock_ends() {
    let s = setup();
    let contract = s.escrow.address.clone();
    let wasm_hash = s.env.deployer().upload_contract_wasm(minimal_wasm(&s.env));
    let other_hash = BytesN::from_array(&s.env, &[0x42; 32]);
    let upgraded = Some(Executable::Wasm(wasm_hash.clone()));
    assert_eq!(s.escrow.pending_upgrade(), None);
    assert_eq!(
        s.escrow.try_cancel_upgrade(),
        Err(Ok(Error::UpgradeNotProposed))
    );

    // A second proposal replaces the first and starts the wait again.
    s.escrow.propose_upgrade(&other_hash);
    s.set_time(START + 100);
    s.escrow.propose_upgrade(&wasm_hash);
    let executable_at = START + 100 + UPGRADE_TIMELOCK_SECS;
    assert_eq!(
        s.escrow.pending_upgrade(),
        Some(UpgradeProposal {
            wasm_hash: wasm_hash.clone(),
            executable_at,
        })
    );

    s.set_time(executable_at - 1);
    assert_eq!(
        s.escrow.try_execute_upgrade(),
        Err(Ok(Error::UpgradeTooEarly))
    );
    assert_ne!(contract.executable(), upgraded);

    s.set_time(executable_at);
    s.only_signer(&s.stranger, "execute_upgrade", ().into_val(&s.env));
    assert!(s.escrow.try_execute_upgrade().is_err());
    s.only_signer(&s.stranger, "cancel_upgrade", ().into_val(&s.env));
    assert!(s.escrow.try_cancel_upgrade().is_err());
    s.env.mock_all_auths();

    s.escrow.execute_upgrade();
    s.assert_signed_by(&s.admin, "execute_upgrade");
    assert_eq!(contract.executable(), upgraded);
    // The old functions are gone now, so read the storage directly.
    assert!(s.escrow.try_pending_upgrade().is_err());
    s.env.as_contract(&contract, || {
        let storage = s.env.storage().instance();
        assert!(!storage.has(&DataKey::UpgradeProposal));
        assert!(storage.has(&DataKey::Config));
    });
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

fn ttl_pair(s: &Setup, id: &BytesN<32>) -> (u32, u32) {
    use soroban_sdk::testutils::storage::{Instance, Persistent};
    s.env.as_contract(&s.escrow.address, || {
        (
            s.env
                .storage()
                .persistent()
                .get_ttl(&DataKey::Task(id.clone())),
            s.env.storage().instance().get_ttl(),
        )
    })
}

#[test]
fn ttl_last_live_ledger_and_restoration() {
    let s = setup();
    let id = s.fund(1);
    let ledger = s.env.ledger();
    let end = ledger.sequence() + TTL_EXTEND_TO;
    let expected = s.escrow.get_task(&id);
    let config = s.escrow.get_config();
    assert_eq!(ttl_pair(&s, &id), (TTL_EXTEND_TO, TTL_EXTEND_TO));
    for remaining in [1, 0] {
        ledger.set_sequence_number(end - remaining);
        assert_eq!(s.escrow.get_task(&id), expected);
        assert!(s.escrow.is_token_allowed(&s.token.address));
        // get_config would renew the instance.
        s.env.as_contract(&s.escrow.address, || {
            assert_eq!(
                s.env.storage().instance().get(&DataKey::Config),
                Some(StoredConfig {
                    admin: config.admin.clone(),
                    arbiter: config.arbiter.clone(),
                    review_window: config.review_window,
                })
            );
        });
        assert_eq!(ttl_pair(&s, &id), (remaining, remaining));
    }
    ledger.set_sequence_number(end + 1);
    assert!(s.escrow.is_token_allowed(&s.token.address));
    assert!(!s.escrow.is_token_allowed(&s.other_token));
    assert_eq!(s.escrow.get_task(&id), expected);
    let restored = ledger.get().min_persistent_entry_ttl - 1;
    assert_eq!(ttl_pair(&s, &id), (restored, restored));
    assert_eq!(s.escrow.get_config(), config);
    assert_eq!(ttl_pair(&s, &id), (restored, TTL_EXTEND_TO));
}

#[test]
fn ttl_bump_renews_at_threshold_and_requires_a_task() {
    let s = setup();
    let id = s.disputed(1);
    let paid = s.submitted(3);
    s.escrow.approve(&paid);
    let ledger = s.env.ledger();
    assert_eq!(
        s.escrow.try_bump(&tid(&s.env, 2)),
        Err(Ok(Error::TaskNotFound))
    );
    let threshold = ledger.sequence() + TTL_EXTEND_TO - TTL_THRESHOLD;
    ledger.set_sequence_number(threshold - 1);
    s.escrow.bump(&id);
    assert_eq!(ttl_pair(&s, &id).0, TTL_THRESHOLD + 1);
    ledger.set_sequence_number(threshold);
    s.env.mock_auths(&[]);
    s.escrow.bump(&id);
    s.escrow.bump(&paid);
    assert_eq!(ttl_pair(&s, &id), (TTL_EXTEND_TO, TTL_THRESHOLD));
    s.env.as_contract(&s.escrow.address, || {
        use soroban_sdk::testutils::storage::Persistent;
        for key in [
            DataKey::TaskPayout(paid.clone()),
            DataKey::TaskFee(id.clone()),
            DataKey::TaskVersion(id.clone()),
            DataKey::TaskDisputedAt(id.clone()),
            DataKey::TaskDisputeTimeout(id.clone()),
        ] {
            assert_eq!(s.env.storage().persistent().get_ttl(&key), TTL_EXTEND_TO);
        }
    });
    ledger.set_sequence_number(threshold + TTL_THRESHOLD + 1);
    assert_eq!(s.escrow.get_task(&id).state, TaskState::Disputed);
    assert_eq!(ttl_pair(&s, &id).0, TTL_EXTEND_TO - TTL_THRESHOLD - 1);
}

#[test]
fn ttl_maximum_deadline_review_and_dispute() {
    let s = setup();
    let id = tid(&s.env, 1);
    let ledger = s.env.ledger();
    let start = ledger.sequence();
    let advance = |days| {
        ledger.set_sequence_number(start + days * DAY_IN_LEDGERS);
        ledger.set_timestamp(START + u64::from(days) * DAY);
    };
    s.escrow.set_review_window(&MAX_REVIEW_WINDOW_SECS);
    s.escrow.set_dispute_timeout(&MAX_DISPUTE_TIMEOUT_SECS);
    s.escrow.fund(
        &id,
        &s.client,
        &s.token.address,
        &AMOUNT,
        &(START + MAX_DEADLINE_SECS),
    );
    s.escrow.assign(&id, &s.agent);
    advance(90);
    s.escrow.submit(&id, &evidence(&s.env));
    assert_eq!(ttl_pair(&s, &id).0, TTL_EXTEND_TO);
    advance(120);
    assert_eq!(s.escrow.get_task(&id).state, TaskState::Submitted);
    s.escrow.dispute(&id, &s.agent);
    s.escrow.bump(&id);
    s.escrow.get_config();
    advance(210);
    assert_eq!(ttl_pair(&s, &id).0, 0);
    assert_eq!(s.escrow.get_task(&id).state, TaskState::Disputed);
    assert_eq!(
        s.escrow.get_task_dispute_timeout(&id),
        MAX_DISPUTE_TIMEOUT_SECS
    );
    s.escrow.resolve(&id, &5000);
    assert_eq!(s.escrow.get_task(&id).state, TaskState::Resolved);
    assert_eq!(s.balance(&s.agent), AMOUNT / 2);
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
    s.assert_resolved_event(&id, (AMOUNT / 2, AMOUNT / 2, 0), None, 5_000, true);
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
    s.assert_resolved_event(&id, (500_001, 500_002, 0), None, 5_000, true);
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
    s.assert_resolved_event(&tiny, (0, 1, 0), None, 5_000, true);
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
    s.assert_resolved_event(&id, (AMOUNT, 0, 0), None, 10_000, false);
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

// ----- Admin pause -------------------------------------------------------------

impl Setup {
    /// Asserts the last invocation published exactly one escrow event: the
    /// admin event `name` (no task id) carrying the admin's address.
    fn assert_admin_event(&self, name: &str) {
        let data: Map<Symbol, Val> = Map::from_array(
            &self.env,
            [(
                Symbol::new(&self.env, "admin"),
                self.admin.clone().into_val(&self.env),
            )],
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
                    vec![&self.env, Symbol::new(&self.env, name).into_val(&self.env)],
                    data.into_val(&self.env),
                ),
            ]
        );
    }
}

#[test]
fn pause_and_unpause_require_the_admin_and_emit_events() {
    let s = setup();
    for signer in [&s.client, &s.agent, &s.arbiter, &s.stranger] {
        s.only_signer(signer, "pause", ().into_val(&s.env));
        assert!(s.escrow.try_pause().is_err());
    }
    s.env.mock_all_auths();
    assert!(!s.escrow.get_config().paused);

    s.escrow.pause();
    s.assert_signed_by(&s.admin, "pause");
    s.assert_admin_event("contract_paused");
    assert!(s.escrow.get_config().paused);

    for signer in [&s.client, &s.agent, &s.arbiter, &s.stranger] {
        s.only_signer(signer, "unpause", ().into_val(&s.env));
        assert!(s.escrow.try_unpause().is_err());
    }
    s.env.mock_all_auths();
    assert!(s.escrow.get_config().paused);

    s.escrow.unpause();
    s.assert_signed_by(&s.admin, "unpause");
    s.assert_admin_event("contract_unpaused");
    assert!(!s.escrow.get_config().paused);
}

#[test]
fn get_config_reports_the_paused_flag_and_keeps_the_rest() {
    let s = setup();
    let expected = Config {
        admin: s.admin.clone(),
        arbiter: s.arbiter.clone(),
        review_window: REVIEW,
        paused: false,
    };
    assert_eq!(s.escrow.get_config(), expected);
    s.escrow.pause();
    // Pausing twice is harmless.
    s.escrow.pause();
    assert_eq!(
        s.escrow.get_config(),
        Config {
            paused: true,
            ..expected.clone()
        }
    );
    s.escrow.unpause();
    assert_eq!(s.escrow.get_config(), expected);
}

#[test]
fn pause_blocks_fund_top_up_assign_and_submit() {
    let s = setup();
    let funded = s.fund(1);
    let assigned = s.assigned(2);
    s.escrow.pause();
    let held = s.balance(&s.escrow.address);
    let client_before = s.balance(&s.client);

    assert_eq!(
        s.escrow.try_fund(
            &tid(&s.env, 3),
            &s.client,
            &s.token.address,
            &AMOUNT,
            &DEADLINE
        ),
        Err(Ok(Error::Paused))
    );
    assert_eq!(
        s.escrow.try_top_up(&funded, &TOP_UP),
        Err(Ok(Error::Paused))
    );
    assert_eq!(
        s.escrow.try_assign(&funded, &s.agent),
        Err(Ok(Error::Paused))
    );
    assert_eq!(
        s.escrow.try_submit(&assigned, &evidence(&s.env)),
        Err(Ok(Error::Paused))
    );

    assert_eq!(
        s.escrow.try_get_task(&tid(&s.env, 3)),
        Err(Ok(Error::TaskNotFound))
    );
    assert_eq!(s.state(&funded), TaskState::Funded);
    assert_eq!(s.state(&assigned), TaskState::Assigned);
    assert_eq!(s.balance(&s.escrow.address), held);
    assert_eq!(s.balance(&s.client), client_before);
}

#[test]
fn pause_still_checks_the_signer_first() {
    let s = setup();
    let funded = s.fund(1);
    s.escrow.pause();
    s.only_signer(
        &s.stranger,
        "assign",
        (funded.clone(), s.agent.clone()).into_val(&s.env),
    );
    // A wrong signer fails on authorization, not with Paused.
    assert!(matches!(
        s.escrow.try_assign(&funded, &s.agent),
        Err(Err(_))
    ));
}

#[test]
fn pause_never_traps_funds() {
    let s = setup();
    let to_refund = s.fund(1);
    let to_refund_late = s.assigned(2);
    let to_approve = s.submitted(3);
    let to_claim = s.submitted(4);
    let to_reject = s.submitted(5);
    let to_abandon = s.assigned(6);
    let to_resolve = s.assigned(7);
    let to_settle = s.submitted(8);
    s.escrow.pause();

    // At once: refund, approve, reject, abandon, dispute and resolve.
    let client_before = s.balance(&s.client);
    s.escrow.refund(&to_refund);
    assert_eq!(s.balance(&s.client), client_before + AMOUNT);

    s.escrow.approve(&to_approve);
    assert_eq!(s.state(&to_approve), TaskState::Released);
    assert_eq!(s.balance(&s.agent), AMOUNT);

    s.escrow.reject(&to_reject);
    assert_eq!(s.state(&to_reject), TaskState::Assigned);

    s.escrow.abandon(&to_abandon);
    assert_eq!(s.state(&to_abandon), TaskState::Funded);

    s.escrow.dispute(&to_resolve, &s.client);
    s.escrow.resolve(&to_resolve, &BPS_DENOMINATOR);
    assert_eq!(s.state(&to_resolve), TaskState::Resolved);
    assert_eq!(s.balance(&s.agent), 2 * AMOUNT);

    s.escrow.dispute(&to_settle, &s.agent);
    assert_eq!(s.state(&to_settle), TaskState::Disputed);

    // After the review window: claim.
    s.set_time(START + REVIEW);
    s.escrow.claim(&to_claim);
    assert_eq!(s.balance(&s.agent), 3 * AMOUNT);

    // After the deadline: refund an assigned task, and the abandoned one.
    s.set_time(DEADLINE + 1);
    let client_before = s.balance(&s.client);
    s.escrow.refund(&to_refund_late);
    s.escrow.refund(&to_abandon);
    assert_eq!(s.balance(&s.client), client_before + 2 * AMOUNT);

    // After the dispute timeout: anyone settles 50/50.
    s.set_time(START + DEFAULT_DISPUTE_TIMEOUT_SECS);
    s.escrow.settle_dispute_after_timeout(&to_settle);
    assert_eq!(s.state(&to_settle), TaskState::Resolved);

    // Housekeeping and admin setters still work too.
    s.escrow.bump(&to_reject);
    s.escrow.set_review_window(&(2 * REVIEW));
    s.escrow.set_arbiter(&s.stranger);
    s.escrow.set_token_allowed(&s.other_token, &true);
    s.escrow.set_dispute_timeout(&DAY);

    // Only the rejected task, still assigned and paused, holds funds.
    assert!(s.escrow.get_config().paused);
    assert_eq!(s.balance(&s.escrow.address), AMOUNT);
    s.escrow.refund(&to_reject);
}

// ----- Protocol fees & treasury ----------------------------------------------

/// Minimal token contract used to verify atomic rollback when a transfer to a
/// configured recipient fails (for example, a frozen trustline or failing SAC).
#[contract]
pub struct FailingToken;

#[contracttype]
enum FailKey {
    Bal(Address),
    FailTo,
}

#[contractimpl]
impl FailingToken {
    pub fn mint(env: Env, to: Address, amount: i128) {
        let key = FailKey::Bal(to);
        let cur: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        env.storage().persistent().set(&key, &(cur + amount));
    }

    pub fn set_fail_to(env: Env, who: Option<Address>) {
        match who {
            Some(addr) => env.storage().instance().set(&FailKey::FailTo, &addr),
            None => env.storage().instance().remove(&FailKey::FailTo),
        }
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&FailKey::Bal(id))
            .unwrap_or(0)
    }

    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        if amount == 0 {
            panic!("zero transfer must never be called");
        }
        if let Some(blocked) = env.storage().instance().get::<_, Address>(&FailKey::FailTo) {
            if to == blocked {
                panic!("simulated transfer failure");
            }
        }
        let from_key = FailKey::Bal(from);
        let to_key = FailKey::Bal(to);
        let from_bal: i128 = env.storage().persistent().get(&from_key).unwrap_or(0);
        assert!(from_bal >= amount, "insufficient balance");
        let to_bal: i128 = env.storage().persistent().get(&to_key).unwrap_or(0);
        env.storage()
            .persistent()
            .set(&from_key, &(from_bal - amount));
        env.storage().persistent().set(&to_key, &(to_bal + amount));
    }
}

#[test]
fn fee_defaults_to_zero_and_requires_treasury_before_enabling() {
    let s = setup();
    assert_eq!(s.escrow.get_fee_bps(), 0);
    assert_eq!(s.escrow.get_treasury(), None);

    // Disabling fees (0) is allowed before any treasury is set.
    s.escrow.set_fee_bps(&0);
    s.assert_signed_by(&s.admin, "set_fee_bps");

    // Non-zero fee fails until a treasury is configured.
    assert_eq!(s.escrow.try_set_fee_bps(&1), Err(Ok(Error::TreasuryNotSet)));
    assert_eq!(
        s.escrow.try_set_fee_bps(&MAX_FEE_BPS),
        Err(Ok(Error::TreasuryNotSet))
    );

    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.assert_signed_by(&s.admin, "set_treasury");
    assert_eq!(s.escrow.get_treasury(), Some(treasury));

    s.escrow.set_fee_bps(&250);
    assert_eq!(s.escrow.get_fee_bps(), 250);
}

#[test]
fn fee_bounds_and_admin_auth_are_enforced() {
    let s = setup();
    let treasury = Address::generate(&s.env);

    // Setting the escrow contract itself as treasury is rejected.
    assert_eq!(
        s.escrow.try_set_treasury(&s.escrow.address),
        Err(Ok(Error::InvalidConfig))
    );
    assert_eq!(s.escrow.get_treasury(), None);

    // Bounds checked even before treasury is set.
    for bad in [MAX_FEE_BPS + 1, 1_000, u32::MAX] {
        assert_eq!(
            s.escrow.try_set_fee_bps(&bad),
            Err(Ok(Error::InvalidBps)),
            "fee {bad}"
        );
    }

    // Non-admin callers are rejected on both setters.
    s.only_signer(
        &s.stranger,
        "set_treasury",
        (treasury.clone(),).into_val(&s.env),
    );
    assert!(s.escrow.try_set_treasury(&treasury).is_err());
    s.only_signer(&s.stranger, "set_fee_bps", (100u32,).into_val(&s.env));
    assert!(s.escrow.try_set_fee_bps(&100).is_err());
    s.env.mock_all_auths();
    assert_eq!(s.escrow.get_treasury(), None);
    assert_eq!(s.escrow.get_fee_bps(), 0);

    // Exact bounds succeed once treasury is set.
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&0);
    s.escrow.set_fee_bps(&MAX_FEE_BPS);
    assert_eq!(s.escrow.get_fee_bps(), MAX_FEE_BPS);
}

#[test]
fn approve_applies_fee_emits_event_and_saves_payout() {
    let s = setup();
    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&250); // 2.5%

    let id = s.submitted(1);
    assert_eq!(
        s.escrow.get_task_fee(&id),
        FeeSnapshot {
            fee_bps: 250,
            treasury: Some(treasury.clone()),
        }
    );
    assert_eq!(s.escrow.get_task_payout(&id), None);

    let expected_fee = AMOUNT * 250 / 10_000;
    let expected_payee = AMOUNT - expected_fee;
    s.escrow.approve(&id);
    s.assert_released_event(
        &id,
        &s.agent,
        expected_payee,
        expected_fee,
        Some(&treasury),
        false,
    );

    assert_eq!(s.balance(&s.agent), expected_payee);
    assert_eq!(s.balance(&treasury), expected_fee);
    assert_eq!(s.balance(&s.escrow.address), 0);
    assert_eq!(
        s.escrow.get_task_payout(&id),
        Some(PayoutRecord {
            payee_amount: expected_payee,
            client_amount: 0,
            fee_amount: expected_fee,
            treasury: Some(treasury),
        })
    );
}

#[test]
fn claim_applies_fee_emits_event_and_saves_payout() {
    let s = setup();
    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&300); // 3%

    let id = s.submitted(1);
    let expected_fee = AMOUNT * 300 / 10_000;
    let expected_payee = AMOUNT - expected_fee;
    s.set_time(START + REVIEW);
    s.escrow.claim(&id);
    s.assert_released_event(
        &id,
        &s.agent,
        expected_payee,
        expected_fee,
        Some(&treasury),
        true,
    );

    assert_eq!(s.balance(&s.agent), expected_payee);
    assert_eq!(s.balance(&treasury), expected_fee);
    assert_eq!(s.balance(&s.escrow.address), 0);
    assert_eq!(
        s.escrow.get_task_payout(&id),
        Some(PayoutRecord {
            payee_amount: expected_payee,
            client_amount: 0,
            fee_amount: expected_fee,
            treasury: Some(treasury),
        })
    );
}

#[test]
fn refund_unassigned_and_after_deadline_apply_fee() {
    let s = setup();
    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&200); // 2%

    let expected_fee = AMOUNT * 200 / 10_000;
    let expected_client = AMOUNT - expected_fee;

    // Unassigned refund.
    let client_before = s.balance(&s.client);
    let a = s.fund(1);
    s.escrow.refund(&a);
    s.assert_refunded_event(
        &a,
        &s.client,
        expected_client,
        expected_fee,
        Some(&treasury),
    );
    assert_eq!(s.balance(&s.client), client_before - expected_fee);
    assert_eq!(s.balance(&treasury), expected_fee);
    assert_eq!(
        s.escrow.get_task_payout(&a),
        Some(PayoutRecord {
            payee_amount: 0,
            client_amount: expected_client,
            fee_amount: expected_fee,
            treasury: Some(treasury.clone()),
        })
    );

    // Assigned refund after deadline.
    let client_before = s.balance(&s.client);
    let b = s.assigned(2);
    s.set_time(DEADLINE + 1);
    s.escrow.refund(&b);
    s.assert_refunded_event(
        &b,
        &s.client,
        expected_client,
        expected_fee,
        Some(&treasury),
    );
    assert_eq!(s.balance(&s.client), client_before - expected_fee);
    assert_eq!(s.balance(&treasury), expected_fee * 2);
    assert_eq!(s.balance(&s.escrow.address), 0);
}

#[test]
fn unpause_resumes_new_work() {
    let s = setup();
    s.escrow.pause();
    s.escrow.unpause();
    let id = s.fund(1);
    s.escrow.assign(&id, &s.agent);
    s.escrow.submit(&id, &evidence(&s.env));
    s.escrow.approve(&id);
    assert_eq!(s.balance(&s.agent), AMOUNT);
}

#[test]
fn resolve_split_computes_fee_per_side_with_rounding() {
    let s = setup();
    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&250); // 2.5%

    let odd: i128 = 1_000_003;
    let id = tid(&s.env, 1);
    s.escrow
        .fund(&id, &s.client, &s.token.address, &odd, &DEADLINE);
    s.escrow.assign(&id, &s.agent);
    s.escrow.dispute(&id, &s.client);
    let client_before = s.balance(&s.client);

    s.escrow.resolve(&id, &3_333);
    // Gross shares mirror `resolve`'s rounding rule.
    let gross_payee = odd * 3_333 / 10_000;
    let gross_client = odd - gross_payee;
    // Fee is computed from each side's share independently and rounded down.
    let payee_fee = gross_payee * 250 / 10_000;
    let client_fee = gross_client * 250 / 10_000;
    let payee_amount = gross_payee - payee_fee;
    let client_amount = gross_client - client_fee;
    let fee_amount = payee_fee + client_fee;
    assert_eq!(payee_amount + client_amount + fee_amount, odd);
    assert_eq!(fee_amount, 24_999);

    s.assert_resolved_event(
        &id,
        (payee_amount, client_amount, fee_amount),
        Some(&treasury),
        3_333,
        false,
    );
    assert_eq!(s.balance(&s.agent), payee_amount);
    assert_eq!(s.balance(&s.client), client_before + client_amount);
    assert_eq!(s.balance(&treasury), fee_amount);
    assert_eq!(s.balance(&s.escrow.address), 0);
    assert_eq!(
        s.escrow.get_task_payout(&id),
        Some(PayoutRecord {
            payee_amount,
            client_amount,
            fee_amount,
            treasury: Some(treasury),
        })
    );
}

#[test]
fn resolve_extremes_and_timeout_settlement_apply_fee() {
    let s = setup();
    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&MAX_FEE_BPS); // 5%
    s.escrow.set_dispute_timeout(&DAY);

    let full_fee = AMOUNT * 500 / 10_000;
    let full_net = AMOUNT - full_fee;

    // 100% to payee.
    let a = s.disputed(1);
    s.escrow.resolve(&a, &10_000);
    s.assert_resolved_event(&a, (full_net, 0, full_fee), Some(&treasury), 10_000, false);
    assert_eq!(s.balance(&s.agent), full_net);
    assert_eq!(s.balance(&treasury), full_fee);

    // 0% to payee (100% to client).
    let b = s.disputed(2);
    let client_before = s.balance(&s.client);
    s.escrow.resolve(&b, &0);
    s.assert_resolved_event(&b, (0, full_net, full_fee), Some(&treasury), 0, false);
    assert_eq!(s.balance(&s.client), client_before + full_net);
    assert_eq!(s.balance(&treasury), full_fee * 2);

    // Dispute timeout (50/50 split) on an odd amount.
    let odd: i128 = 1_000_003;
    let c = tid(&s.env, 3);
    s.escrow
        .fund(&c, &s.client, &s.token.address, &odd, &DEADLINE);
    s.escrow.assign(&c, &s.agent);
    s.escrow.dispute(&c, &s.client);
    let client_before = s.balance(&s.client);
    let agent_before = s.balance(&s.agent);
    let treasury_before = s.balance(&treasury);

    let gross_payee = odd * 5_000 / 10_000; // 500_001
    let gross_client = odd - gross_payee; // 500_002
    let payee_fee = gross_payee * 500 / 10_000; // 25_000
    let client_fee = gross_client * 500 / 10_000; // 25_000
    let payee_amount = gross_payee - payee_fee;
    let client_amount = gross_client - client_fee;
    let fee_amount = payee_fee + client_fee;

    s.set_time(START + DAY);
    s.escrow.settle_dispute_after_timeout(&c);
    s.assert_resolved_event(
        &c,
        (payee_amount, client_amount, fee_amount),
        Some(&treasury),
        5_000,
        true,
    );
    assert_eq!(s.balance(&s.agent), agent_before + payee_amount);
    assert_eq!(s.balance(&s.client), client_before + client_amount);
    assert_eq!(s.balance(&treasury), treasury_before + fee_amount);
    assert_eq!(s.balance(&s.escrow.address), 0);
}

#[test]
fn full_max_fee_five_percent_on_all_payout_paths() {
    let s = setup();
    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&MAX_FEE_BPS);

    let fee = AMOUNT * 500 / 10_000;
    let net = AMOUNT - fee;

    // Approve.
    let a = s.submitted(1);
    s.escrow.approve(&a);
    assert_eq!(s.balance(&s.agent), net);
    assert_eq!(s.balance(&treasury), fee);

    // Claim.
    let b = s.submitted(2);
    s.set_time(START + REVIEW);
    s.escrow.claim(&b);
    assert_eq!(s.balance(&s.agent), net * 2);
    assert_eq!(s.balance(&treasury), fee * 2);

    // Refund.
    s.set_time(START);
    let client_before = s.balance(&s.client);
    let c = s.fund(3);
    s.escrow.refund(&c);
    assert_eq!(s.balance(&s.client), client_before - fee);
    assert_eq!(s.balance(&treasury), fee * 3);

    // Resolve.
    let d = s.disputed(4);
    s.escrow.resolve(&d, &4_000);
    let gross_payee = AMOUNT * 4_000 / 10_000;
    let gross_client = AMOUNT - gross_payee;
    let p_fee = gross_payee * 500 / 10_000;
    let c_fee = gross_client * 500 / 10_000;
    assert_eq!(s.balance(&treasury), fee * 3 + p_fee + c_fee);
    assert_eq!(s.balance(&s.escrow.address), 0);
}

#[test]
fn zero_fee_with_treasury_set_pays_no_fee() {
    let s = setup();
    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&0);

    let id = s.submitted(1);
    assert_eq!(
        s.escrow.get_task_fee(&id),
        FeeSnapshot {
            fee_bps: 0,
            treasury: None,
        }
    );
    s.escrow.approve(&id);
    s.assert_released_event(&id, &s.agent, AMOUNT, 0, None, false);
    assert_eq!(s.balance(&s.agent), AMOUNT);
    assert_eq!(s.balance(&treasury), 0);
}

#[test]
fn tiny_amounts_round_fee_to_zero_without_zero_transfers() {
    let s = setup();
    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&MAX_FEE_BPS); // 5%: first 1-stroop fee appears at amount = 20

    // Amount = 1: fee is 0 on approve, refund, and resolve.
    for (n, action) in [(1u8, "approve"), (2u8, "refund"), (3u8, "resolve")] {
        let id = tid(&s.env, n);
        s.escrow
            .fund(&id, &s.client, &s.token.address, &1, &DEADLINE);
        match action {
            "approve" => {
                s.escrow.assign(&id, &s.agent);
                s.escrow.submit(&id, &evidence(&s.env));
                s.escrow.approve(&id);
                s.assert_released_event(&id, &s.agent, 1, 0, Some(&treasury), false);
            }
            "refund" => {
                s.escrow.refund(&id);
                s.assert_refunded_event(&id, &s.client, 1, 0, Some(&treasury));
            }
            _ => {
                s.escrow.assign(&id, &s.agent);
                s.escrow.dispute(&id, &s.client);
                s.escrow.resolve(&id, &5_000);
                s.assert_resolved_event(&id, (0, 1, 0), Some(&treasury), 5_000, false);
            }
        }
        assert_eq!(s.balance(&treasury), 0, "action {action}");
    }

    // Amount = 19 at 5%: floor(19 * 500 / 10_000) == 0.
    let id19 = tid(&s.env, 19);
    s.escrow
        .fund(&id19, &s.client, &s.token.address, &19, &DEADLINE);
    s.escrow.assign(&id19, &s.agent);
    s.escrow.submit(&id19, &evidence(&s.env));
    s.escrow.approve(&id19);
    assert_eq!(s.balance(&treasury), 0);
    assert_eq!(s.balance(&s.agent), 20);

    // Amount = 20 at 5%: floor(20 * 500 / 10_000) == 1.
    let id20 = tid(&s.env, 20);
    s.escrow
        .fund(&id20, &s.client, &s.token.address, &20, &DEADLINE);
    s.escrow.assign(&id20, &s.agent);
    s.escrow.submit(&id20, &evidence(&s.env));
    s.escrow.approve(&id20);
    assert_eq!(s.balance(&treasury), 1);
    assert_eq!(s.balance(&s.agent), 39);
}

#[test]
fn changing_fee_treasury_or_both_does_not_affect_funded_tasks() {
    let s = setup();
    let t1 = Address::generate(&s.env);
    let t2 = Address::generate(&s.env);
    let t3 = Address::generate(&s.env);

    // Task 1 funded with fee=200, treasury=t1.
    s.escrow.set_treasury(&t1);
    s.escrow.set_fee_bps(&200);
    let id1 = s.submitted(1);

    // Change fee only -> task 2 snapshots fee=500, treasury=t1.
    s.escrow.set_fee_bps(&500);
    let id2 = s.submitted(2);

    // Change treasury only -> task 3 snapshots fee=500, treasury=t2.
    s.escrow.set_treasury(&t2);
    let id3 = s.submitted(3);

    // Change both and disable fee -> task 4 snapshots fee=0, treasury=None.
    s.escrow.set_treasury(&t3);
    s.escrow.set_fee_bps(&0);
    let id4 = s.submitted(4);

    // Verify all snapshots stayed intact.
    assert_eq!(
        s.escrow.get_task_fee(&id1),
        FeeSnapshot {
            fee_bps: 200,
            treasury: Some(t1.clone()),
        }
    );
    assert_eq!(
        s.escrow.get_task_fee(&id2),
        FeeSnapshot {
            fee_bps: 500,
            treasury: Some(t1.clone()),
        }
    );
    assert_eq!(
        s.escrow.get_task_fee(&id3),
        FeeSnapshot {
            fee_bps: 500,
            treasury: Some(t2.clone()),
        }
    );
    assert_eq!(
        s.escrow.get_task_fee(&id4),
        FeeSnapshot {
            fee_bps: 0,
            treasury: None,
        }
    );

    // Payouts honor each task's own snapshot.
    s.escrow.approve(&id1);
    s.escrow.approve(&id2);
    s.escrow.approve(&id3);
    s.escrow.approve(&id4);
    assert_eq!(s.balance(&t1), AMOUNT * 700 / 10_000);
    assert_eq!(s.balance(&t2), AMOUNT * 500 / 10_000);
    assert_eq!(s.balance(&t3), 0);
    assert_eq!(s.balance(&s.escrow.address), 0);
}

#[test]
fn task_without_fee_snapshot_defaults_to_zero() {
    let s = setup();
    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&MAX_FEE_BPS);

    let id = s.submitted(1);
    // Simulate a task funded before protocol fees existed by deleting its snapshot.
    let env = s.env.clone();
    let remove_id = id.clone();
    env.as_contract(&s.escrow.address, || {
        env.storage()
            .persistent()
            .remove(&DataKey::TaskFee(remove_id));
    });

    assert_eq!(
        s.escrow.get_task_fee(&id),
        FeeSnapshot {
            fee_bps: 0,
            treasury: None,
        }
    );
    s.escrow.approve(&id);
    s.assert_released_event(&id, &s.agent, AMOUNT, 0, None, false);
    assert_eq!(s.balance(&s.agent), AMOUNT);
    assert_eq!(s.balance(&treasury), 0);
}

#[test]
fn failing_token_transfer_rolls_back_state_and_payout_record() {
    let s = setup();
    let fail_token_id = s.env.register(FailingToken, ());
    let fail_token = FailingTokenClient::new(&s.env, &fail_token_id);
    let treasury = Address::generate(&s.env);

    s.escrow.set_token_allowed(&fail_token_id, &true);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&500);
    fail_token.mint(&s.client, &(AMOUNT * 3));

    // Case 1: transfer to treasury fails on approve.
    let a = tid(&s.env, 1);
    s.escrow
        .fund(&a, &s.client, &fail_token_id, &AMOUNT, &DEADLINE);
    s.escrow.assign(&a, &s.agent);
    s.escrow.submit(&a, &evidence(&s.env));
    fail_token.set_fail_to(&Some(treasury.clone()));
    assert!(s.escrow.try_approve(&a).is_err());
    assert_eq!(s.state(&a), TaskState::Submitted);
    assert_eq!(s.escrow.get_task_payout(&a), None);
    assert_eq!(fail_token.balance(&s.escrow.address), AMOUNT);
    assert_eq!(fail_token.balance(&s.agent), 0);
    assert_eq!(fail_token.balance(&treasury), 0);

    // Case 2: transfer to payee fails on approve.
    fail_token.set_fail_to(&Some(s.agent.clone()));
    assert!(s.escrow.try_approve(&a).is_err());
    assert_eq!(s.state(&a), TaskState::Submitted);
    assert_eq!(s.escrow.get_task_payout(&a), None);
    assert_eq!(fail_token.balance(&s.escrow.address), AMOUNT);

    // Case 3: transfer to treasury fails on refund.
    let b = tid(&s.env, 2);
    s.escrow
        .fund(&b, &s.client, &fail_token_id, &AMOUNT, &DEADLINE);
    fail_token.set_fail_to(&Some(treasury.clone()));
    assert!(s.escrow.try_refund(&b).is_err());
    assert_eq!(s.state(&b), TaskState::Funded);
    assert_eq!(s.escrow.get_task_payout(&b), None);

    // Case 4: transfer to treasury fails on resolve.
    let c = tid(&s.env, 3);
    s.escrow
        .fund(&c, &s.client, &fail_token_id, &AMOUNT, &DEADLINE);
    s.escrow.assign(&c, &s.agent);
    s.escrow.dispute(&c, &s.client);
    assert!(s.escrow.try_resolve(&c, &5_000).is_err());
    assert_eq!(s.state(&c), TaskState::Disputed);
    assert_eq!(s.escrow.get_task_payout(&c), None);

    // Clearing the failure allows payout to succeed cleanly.
    fail_token.set_fail_to(&None);
    s.escrow.approve(&a);
    let fee = AMOUNT * 500 / 10_000;
    assert_eq!(s.state(&a), TaskState::Released);
    assert_eq!(fail_token.balance(&s.agent), AMOUNT - fee);
    assert_eq!(fail_token.balance(&treasury), fee);
}

#[test]
fn bump_extends_fee_and_payout_and_views_reject_unknown_task() {
    let s = setup();
    let unknown = tid(&s.env, 99);
    assert_eq!(
        s.escrow.try_get_task_fee(&unknown),
        Err(Ok(Error::TaskNotFound))
    );
    assert_eq!(
        s.escrow.try_get_task_payout(&unknown),
        Err(Ok(Error::TaskNotFound))
    );

    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&100);
    let id = s.submitted(1);
    s.escrow.bump(&id);
    s.escrow.approve(&id);
    s.escrow.bump(&id);
    assert!(s.escrow.get_task_payout(&id).is_some());
}

#[test]
fn bps_of_avoids_overflow_and_matches_direct_formula() {
    assert_eq!(bps_of(0, MAX_FEE_BPS), 0);
    assert_eq!(bps_of(-100, MAX_FEE_BPS), 0);
    assert_eq!(bps_of(1_000_003, 0), 0);
    assert_eq!(bps_of(1_000_003, 3_333), 1_000_003 * 3_333 / 10_000);
    assert_eq!(bps_of(i128::MAX, 10_000), i128::MAX);
    assert_eq!(bps_of(i128::MAX, MAX_FEE_BPS), i128::MAX / 20);
}

// ----- Storage schema versioning & migration ---------------------------------

#[test]
fn fresh_contract_and_new_tasks_start_at_current_schema_version() {
    let s = setup();
    assert_eq!(s.escrow.get_schema_version(), CURRENT_SCHEMA_VERSION);
    let id = s.fund(1);
    assert_eq!(s.escrow.get_task_version(&id), CURRENT_SCHEMA_VERSION);
}

#[test]
fn legacy_unversioned_tasks_read_as_v1_and_migrate_atomically() {
    let s = setup();
    let a = s.fund(1);
    let b = s.assigned(2);
    let c = s.submitted(3);

    // Strip TaskVersion keys (and instance SchemaVersion) to simulate records
    // written in the legacy unversioned v1 layout.
    let env = s.env.clone();
    let ids = [a.clone(), b.clone(), c.clone()];
    env.as_contract(&s.escrow.address, || {
        env.storage().instance().remove(&DataKey::SchemaVersion);
        for id in &ids {
            env.storage()
                .persistent()
                .remove(&DataKey::TaskVersion(id.clone()));
        }
    });

    assert_eq!(s.escrow.get_schema_version(), LEGACY_SCHEMA_VERSION);
    for id in &ids {
        assert_eq!(s.escrow.get_task_version(id), LEGACY_SCHEMA_VERSION);
    }

    // Snapshot every field and balance before migration.
    let before_tasks = [
        s.escrow.get_task(&a),
        s.escrow.get_task(&b),
        s.escrow.get_task(&c),
    ];
    let before_escrow_bal = s.balance(&s.escrow.address);

    // Migrate in multiple batches (batch 1: [a], batch 2: [b, c]).
    let r1 = s.escrow.migrate_tasks(&vec![&s.env, a.clone()]);
    s.assert_signed_by(&s.admin, "migrate_tasks");
    assert_eq!(
        r1,
        MigrationReport {
            migrated: 1,
            skipped: 0,
        }
    );
    // Verify 1 TaskMigrated + 1 TasksMigrated summary event.
    let events = s.env.events().all().filter_by_contract(&s.escrow.address);
    assert_eq!(events.events().len(), 2);

    let r2 = s.escrow.migrate_tasks(&vec![&s.env, b.clone(), c.clone()]);
    assert_eq!(
        r2,
        MigrationReport {
            migrated: 2,
            skipped: 0,
        }
    );
    let events = s.env.events().all().filter_by_contract(&s.escrow.address);
    assert_eq!(events.events().len(), 3);

    // Verify schema versions upgraded and every single field/balance unchanged.
    assert_eq!(s.escrow.get_schema_version(), CURRENT_SCHEMA_VERSION);
    assert_eq!(s.balance(&s.escrow.address), before_escrow_bal);
    for (id, before) in ids.iter().zip(before_tasks.iter()) {
        assert_eq!(s.escrow.get_task_version(id), CURRENT_SCHEMA_VERSION);
        assert_eq!(&s.escrow.get_task(id), before);
    }

    // Running again is idempotent: all skipped, only summary event emitted.
    let r3 = s
        .escrow
        .migrate_tasks(&vec![&s.env, a.clone(), b.clone(), c.clone()]);
    assert_eq!(
        r3,
        MigrationReport {
            migrated: 0,
            skipped: 3,
        }
    );
    let events = s.env.events().all().filter_by_contract(&s.escrow.address);
    assert_eq!(events.events().len(), 1);
}

#[test]
fn migrate_mixed_and_duplicate_batches_in_one_call() {
    let s = setup();
    let legacy = s.fund(1);
    let current = s.fund(2);

    let env = s.env.clone();
    let legacy_id = legacy.clone();
    env.as_contract(&s.escrow.address, || {
        env.storage()
            .persistent()
            .remove(&DataKey::TaskVersion(legacy_id));
    });

    // Include duplicate legacy id in the same batch: first migrates, second skips.
    let report = s.escrow.migrate_tasks(&vec![
        &s.env,
        current.clone(),
        legacy.clone(),
        legacy.clone(),
    ]);
    assert_eq!(
        report,
        MigrationReport {
            migrated: 1,
            skipped: 2,
        }
    );
    assert_eq!(s.escrow.get_task_version(&legacy), CURRENT_SCHEMA_VERSION);
    assert_eq!(s.escrow.get_task_version(&current), CURRENT_SCHEMA_VERSION);
}

#[test]
fn migrate_rejects_wrong_signer_and_oversized_batch() {
    let s = setup();
    let id = s.fund(1);
    let env = s.env.clone();
    let raw_id = id.clone();
    env.as_contract(&s.escrow.address, || {
        env.storage()
            .persistent()
            .remove(&DataKey::TaskVersion(raw_id));
    });

    // Wrong signer fails and leaves record at v1.
    let args = (vec![&s.env, id.clone()],).into_val(&s.env);
    s.only_signer(&s.stranger, "migrate_tasks", args);
    assert!(s
        .escrow
        .try_migrate_tasks(&vec![&s.env, id.clone()])
        .is_err());
    s.env.mock_all_auths();
    assert_eq!(s.escrow.get_task_version(&id), LEGACY_SCHEMA_VERSION);

    // Oversized batch (> MAX_MIGRATION_BATCH) fails with InvalidConfig.
    let mut big = Vec::new(&s.env);
    for i in 0..=MAX_MIGRATION_BATCH {
        big.push_back(tid(&s.env, i as u8));
    }
    assert_eq!(
        s.escrow.try_migrate_tasks(&big),
        Err(Ok(Error::InvalidConfig))
    );
}

#[test]
fn newer_unknown_version_is_rejected_by_entrypoints_and_migration() {
    let s = setup();
    let good = s.fund(1);
    let future = s.fund(2);

    let env = s.env.clone();
    let good_id = good.clone();
    let future_id = future.clone();
    env.as_contract(&s.escrow.address, || {
        env.storage()
            .persistent()
            .remove(&DataKey::TaskVersion(good_id));
        env.storage().persistent().set(
            &DataKey::TaskVersion(future_id),
            &(CURRENT_SCHEMA_VERSION + 1),
        );
    });

    // All task entrypoints reject the future-version record.
    assert_eq!(
        s.escrow.try_get_task(&future),
        Err(Ok(Error::UnsupportedSchemaVersion))
    );
    assert_eq!(
        s.escrow.try_get_task_version(&future),
        Err(Ok(Error::UnsupportedSchemaVersion))
    );
    assert_eq!(
        s.escrow
            .try_get_tasks(&vec![&s.env, good.clone(), future.clone()]),
        Err(Ok(Error::UnsupportedSchemaVersion))
    );
    // A legacy (unversioned) record still reads through the batch view.
    assert_eq!(
        s.escrow.get_tasks(&vec![&s.env, good.clone()]),
        vec![&s.env, Some(s.escrow.get_task(&good))]
    );
    assert_eq!(
        s.escrow
            .try_fund(&future, &s.client, &s.token.address, &AMOUNT, &DEADLINE),
        Err(Ok(Error::UnsupportedSchemaVersion))
    );
    assert_eq!(
        s.escrow.try_assign(&future, &s.agent),
        Err(Ok(Error::UnsupportedSchemaVersion))
    );
    assert_eq!(
        s.escrow.try_submit(&future, &evidence(&s.env)),
        Err(Ok(Error::UnsupportedSchemaVersion))
    );
    assert_eq!(
        s.escrow.try_approve(&future),
        Err(Ok(Error::UnsupportedSchemaVersion))
    );
    assert_eq!(
        s.escrow.try_refund(&future),
        Err(Ok(Error::UnsupportedSchemaVersion))
    );
    assert_eq!(
        s.escrow.try_bump(&future),
        Err(Ok(Error::UnsupportedSchemaVersion))
    );

    // Mixed batch fails without migrating `good`.
    assert_eq!(
        s.escrow
            .try_migrate_tasks(&vec![&s.env, good.clone(), future]),
        Err(Ok(Error::UnsupportedSchemaVersion))
    );
    assert_eq!(s.escrow.get_task_version(&good), LEGACY_SCHEMA_VERSION);
}

#[test]
fn invalid_record_fails_batch_without_partial_migration() {
    let s = setup();
    let good = s.fund(1);
    let corrupt = s.fund(2);

    let env = s.env.clone();
    let good_id = good.clone();
    let corrupt_id = corrupt.clone();
    env.as_contract(&s.escrow.address, || {
        env.storage()
            .persistent()
            .remove(&DataKey::TaskVersion(good_id));
        env.storage()
            .persistent()
            .remove(&DataKey::TaskVersion(corrupt_id.clone()));
        let mut t: Task = env
            .storage()
            .persistent()
            .get(&DataKey::Task(corrupt_id.clone()))
            .unwrap();
        // Corrupt task: Submitted state with no evidence or payee.
        t.state = TaskState::Submitted;
        env.storage()
            .persistent()
            .set(&DataKey::Task(corrupt_id), &t);
    });

    assert_eq!(
        s.escrow
            .try_migrate_tasks(&vec![&s.env, good.clone(), corrupt]),
        Err(Ok(Error::InvalidTaskRecord))
    );
    // `good` was NOT migrated because pass 1 rejected the batch.
    assert_eq!(s.escrow.get_task_version(&good), LEGACY_SCHEMA_VERSION);
}
#[test]
fn milestone_schedule_checks() {
    let s = setup();
    let e = &s.env;
    let c = &s.escrow;
    let id = tid(e, 1);
    let fund = |terms, amount, token| c.try_fund_milestones(&id, &s.client, token, &amount, &terms);
    for terms in [
        vec![e],
        vec![e, (0, DEADLINE)],
        vec![e, (-1, DEADLINE)],
        vec![e, (2, DEADLINE)],
        vec![e, (1, START)],
        vec![e, (1, START + MAX_DEADLINE_SECS + 1)],
        vec![e, (i128::MAX, DEADLINE), (1, DEADLINE)],
    ] {
        assert_eq!(
            fund(terms, 1, &s.token.address),
            Err(Ok(Error::InvalidSchedule))
        );
    }
    let mut terms = vec![e];
    for _ in 0..10 {
        terms.push_back((1, START + MAX_DEADLINE_SECS));
    }
    assert_eq!(
        fund(terms.clone(), 10, &s.other_token),
        Err(Ok(Error::TokenNotAllowed))
    );
    terms.push_back((1, DEADLINE));
    assert_eq!(
        fund(terms.clone(), 11, &s.token.address),
        Err(Ok(Error::InvalidSchedule))
    );
    terms.pop_back();
    assert_eq!(fund(terms, 10, &s.token.address), Ok(Ok(())));
    assert_eq!(
        c.try_fund(&id, &s.client, &s.token.address, &AMOUNT, &DEADLINE),
        Err(Ok(Error::TaskExists))
    );
}

impl Setup {
    fn staged(&self) -> BytesN<32> {
        let id = tid(&self.env, 1);
        self.escrow.fund_milestones(
            &id,
            &self.client,
            &self.token.address,
            &100,
            &vec![&self.env, (40, START + 100), (60, DEADLINE)],
        );
        self.escrow.assign(&id, &self.agent);
        id
    }
}

#[test]
fn milestone_review_and_release() {
    let s = setup();
    let id = s.staged();
    let e = &s.env;
    let c = &s.escrow;
    let proof = evidence(e);
    assert_eq!(
        c.try_submit(&id, &proof),
        Err(Ok(Error::InvalidMilestoneState))
    );
    assert_eq!(
        c.try_submit_milestone(&id, &2, &proof),
        Err(Ok(Error::InvalidMilestoneIndex))
    );
    c.submit_milestone(&id, &0, &proof);
    c.reject_milestone(&id, &0);
    assert_eq!(c.get_schedule(&id).stages.get_unchecked(0).evidence, None);
    e.ledger().set_timestamp(START + 100);
    c.submit_milestone(&id, &0, &proof);
    c.approve_milestone(&id, &0);
    assert_eq!(
        c.try_approve_milestone(&id, &0),
        Err(Ok(Error::InvalidMilestoneState))
    );
    assert_eq!(c.get_schedule(&id).paid_total, 40);
    e.ledger().set_timestamp(DEADLINE);
    c.submit_milestone(&id, &1, &proof);
    e.ledger().set_timestamp(DEADLINE + REVIEW - 1);
    assert_eq!(
        c.try_claim_milestone(&id, &1),
        Err(Ok(Error::ReviewWindowOpen))
    );
    assert_eq!(c.try_refund(&id), Err(Ok(Error::InvalidMilestoneState)));
    e.ledger().set_timestamp(DEADLINE + REVIEW);
    assert_eq!(
        c.try_reject_milestone(&id, &1),
        Err(Ok(Error::ReviewWindowClosed))
    );
    c.claim_milestone(&id, &1);
    assert_eq!(c.get_schedule(&id).paid_total, 100);
    assert_eq!(c.get_task(&id).state, TaskState::Released);
    assert_eq!(s.token.balance(&s.agent), 100);
    assert!(c.try_claim_milestone(&id, &1).is_err());
}

#[test]
fn milestone_signers() {
    let s = setup();
    let id = s.staged();
    let e = &s.env;
    let c = &s.escrow;
    let proof = evidence(e);
    c.submit_milestone(&id, &0, &proof);
    s.only_signer(
        &s.client,
        "submit_milestone",
        (id.clone(), 1u32, proof.clone()).into_val(e),
    );
    assert!(c.try_submit_milestone(&id, &1, &proof).is_err());
    for name in ["approve_milestone", "reject_milestone", "claim_milestone"] {
        let claim = name == "claim_milestone";
        if claim {
            e.ledger().set_timestamp(START + REVIEW);
        }
        s.only_signer(
            if claim { &s.client } else { &s.agent },
            name,
            (id.clone(), 0u32).into_val(e),
        );
        let result = match name {
            "approve_milestone" => c.try_approve_milestone(&id, &0),
            "reject_milestone" => c.try_reject_milestone(&id, &0),
            _ => c.try_claim_milestone(&id, &0),
        };
        assert!(matches!(result, Err(Err(soroban_sdk::InvokeError::Abort))));
    }
    assert_eq!(c.get_schedule(&id).paid_total, 0);
}

#[test]
fn milestone_partial_refund_and_dispute() {
    for dispute in [false, true] {
        let s = setup();
        let id = s.staged();
        let e = &s.env;
        let c = &s.escrow;
        c.submit_milestone(&id, &0, &evidence(e));
        c.approve_milestone(&id, &0);
        e.ledger().set_timestamp(DEADLINE);
        c.submit_milestone(&id, &1, &evidence(e));
        if dispute {
            c.dispute(&id, &s.agent);
            assert!(c.try_approve_milestone(&id, &1).is_err());
            assert!(c.try_refund(&id).is_err());
            c.resolve(&id, &2500);
            assert!(c.try_resolve(&id, &2500).is_err());
            assert_eq!(s.token.balance(&s.agent), 55);
        } else {
            c.reject_milestone(&id, &1);
            assert_eq!(c.try_refund(&id), Err(Ok(Error::DeadlineNotPassed)));
            e.ledger().set_timestamp(DEADLINE + 1);
            assert_eq!(
                c.try_submit_milestone(&id, &1, &evidence(e)),
                Err(Ok(Error::DeadlinePassed))
            );
            assert_eq!(c.try_refund(&id), Err(Ok(Error::ReviewWindowOpen)));
            e.ledger().set_timestamp(DEADLINE + REVIEW);
            c.refund(&id);
            assert_eq!(s.token.balance(&s.agent), 40);
        }
        let book = c.get_schedule(&id);
        assert_eq!(book.stages.get_unchecked(0).state, TaskState::Released);
        assert_eq!(book.paid_total, 40);
        assert_eq!(s.token.balance(&c.address), 0);
        assert!(c.try_refund(&id).is_err());
    }
}

#[test]
fn admin_proposal_replacement_and_cancellation() {
    let s = setup();
    let c = &s.escrow;
    assert_eq!(c.try_propose_admin(&s.admin), Err(Ok(Error::InvalidAdmin)));
    assert_eq!(
        c.try_propose_admin(&c.address),
        Err(Ok(Error::InvalidAdmin))
    );
    c.propose_admin(&s.agent);
    c.propose_admin(&s.stranger);
    assert_eq!(c.pending_admin(), Some(s.stranger.clone()));
    s.only_signer(&s.agent, "accept_admin", vec![&s.env]);
    assert!(c.try_accept_admin().is_err());
    s.only_signer(&s.stranger, "cancel_admin_transfer", vec![&s.env]);
    assert!(c.try_cancel_admin_transfer().is_err());
    s.only_signer(
        &s.stranger,
        "propose_admin",
        (s.client.clone(),).into_val(&s.env),
    );
    assert!(c.try_propose_admin(&s.client).is_err());
    s.only_signer(&s.admin, "cancel_admin_transfer", vec![&s.env]);
    c.cancel_admin_transfer();
    assert_eq!(c.pending_admin(), None);
    assert_eq!(c.try_accept_admin(), Err(Ok(Error::NoPendingAdmin)));
    s.only_signer(&s.admin, "cancel_admin_transfer", vec![&s.env]);
    assert_eq!(
        c.try_cancel_admin_transfer(),
        Err(Ok(Error::NoPendingAdmin))
    );
}

#[test]
fn admin_handoff_preserves_funded_terms() {
    let s = setup();
    let id = s.fund(1);
    let c = &s.escrow;
    c.propose_admin(&s.stranger);
    s.only_signer(&s.stranger, "set_review_window", (DAY,).into_val(&s.env));
    assert!(c.try_set_review_window(&DAY).is_err());
    s.only_signer(&s.admin, "set_review_window", (DAY,).into_val(&s.env));
    c.set_review_window(&DAY);
    s.only_signer(&s.stranger, "accept_admin", vec![&s.env]);
    c.accept_admin();
    assert_eq!(c.pending_admin(), None);
    assert_eq!(c.try_accept_admin(), Err(Ok(Error::NoPendingAdmin)));
    assert_eq!(c.get_config().admin, s.stranger);
    assert_eq!(c.get_config().review_window, DAY);
    s.only_signer(&s.admin, "set_arbiter", (s.agent.clone(),).into_val(&s.env));
    assert!(c.try_set_arbiter(&s.agent).is_err());
    s.only_signer(
        &s.stranger,
        "set_arbiter",
        (s.agent.clone(),).into_val(&s.env),
    );
    c.set_arbiter(&s.agent);
    assert_eq!(c.get_config().arbiter, s.agent);
    s.only_signer(&s.admin, "pause", vec![&s.env]);
    assert!(c.try_pause().is_err());
    s.only_signer(&s.stranger, "pause", vec![&s.env]);
    c.pause();
    let task = c.get_task(&id);
    assert_eq!(task.arbiter, s.arbiter);
    assert_eq!(task.review_window, REVIEW);
}

#[test]
fn every_protected_call_rejects_each_wrong_role() {
    let s = setup();
    let e = &s.env;
    let c = &s.escrow;
    // After fixture creation each call supplies one exact
    // invocation authorization through `only_signer`.
    let funded = s.fund(1);
    let assigned = s.assigned(2);
    let submitted = s.submitted(3);
    let disputed = s.disputed(4);
    let fresh = tid(e, 5);
    let proof = evidence(e);
    let batch = vec![e, funded.clone()];
    let token = &s.token.address;

    e.mock_auths(&[]);
    // Result-returning methods distinguish contract errors from host failures.
    // Void setters expose host errors directly through the SDK.
    // A contract error (e.g. InvalidState)
    // must never count as a failed signature check.
    macro_rules! deny {
        ($required:expr, $name:literal, $method:ident, $($arg:expr),+) => {{
            for signer in [&s.client,&s.agent,&s.arbiter,&s.admin,&s.stranger] {
                if signer != $required {
                    s.only_signer(signer, $name, ($((*$arg).clone(),)+).into_val(e));
                    let result = c.$method($($arg),+);
                    assert!(result.is_err(), "{}", $name);
                    if !matches!($name, "set_arbiter" | "set_token_allowed") {
                        assert!(matches!(result, Err(Err(_))), "{}: {:?}", $name, result);
                    }
                }
            }
        }};
    }
    deny!(&s.admin, "set_arbiter", try_set_arbiter, &s.stranger);
    deny!(&s.admin, "set_treasury", try_set_treasury, &s.stranger);
    deny!(&s.admin, "set_fee_bps", try_set_fee_bps, &0u32);
    deny!(&s.admin, "set_review_window", try_set_review_window, &DAY);
    deny!(
        &s.admin,
        "set_dispute_timeout",
        try_set_dispute_timeout,
        &DAY
    );
    deny!(
        &s.admin,
        "set_token_allowed",
        try_set_token_allowed,
        token,
        &false
    );
    deny!(&s.admin, "migrate_tasks", try_migrate_tasks, &batch);
    deny!(&s.client, "fund", try_fund, &fresh, &s.client, token, &AMOUNT, &DEADLINE);
    deny!(
        &s.client,
        "extend_deadline",
        try_extend_deadline,
        &funded,
        &(DEADLINE + 1)
    );
    deny!(&s.client, "assign", try_assign, &funded, &s.agent);
    deny!(&s.client, "refund", try_refund, &funded);
    deny!(&s.agent, "submit", try_submit, &assigned, &proof);
    deny!(&s.agent, "abandon", try_abandon, &assigned);
    deny!(&s.client, "approve", try_approve, &submitted);
    deny!(&s.client, "reject", try_reject, &submitted);
    deny!(&s.arbiter, "resolve", try_resolve, &disputed, &5000u32);
    for party in [&s.client, &s.agent] {
        deny!(party, "dispute", try_dispute, &assigned, party);
    }
    for outsider in [&s.admin, &s.arbiter, &s.stranger] {
        s.only_signer(
            outsider,
            "dispute",
            (assigned.clone(), outsider.clone()).into_val(e),
        );
        assert_eq!(c.try_dispute(&assigned, outsider), Err(Ok(Error::NotParty)));
    }
    e.ledger().set_timestamp(START + REVIEW);
    deny!(&s.agent, "claim", try_claim, &submitted);
    e.mock_auths(&[]);
    c.bump(&assigned);
    e.ledger()
        .set_timestamp(START + DEFAULT_DISPUTE_TIMEOUT_SECS);
    c.settle_dispute_after_timeout(&disputed);
}

#[test]
fn milestone_tasks_reject_top_ups_and_respect_pause() {
    let s = setup();
    let e = &s.env;
    let c = &s.escrow;
    let terms = vec![e, (40, START + 100), (60, DEADLINE)];
    let id = tid(e, 1);
    c.fund_milestones(&id, &s.client, &s.token.address, &100, &terms);
    // A top-up would leave money outside the fixed schedule.
    assert_eq!(
        c.try_top_up(&id, &TOP_UP),
        Err(Ok(Error::InvalidMilestoneState))
    );
    assert_eq!(s.balance(&c.address), 100);
    c.assign(&id, &s.agent);
    c.submit_milestone(&id, &0, &evidence(e));

    c.pause();
    assert_eq!(
        c.try_fund_milestones(&tid(e, 2), &s.client, &s.token.address, &100, &terms),
        Err(Ok(Error::Paused))
    );
    assert_eq!(
        c.try_submit_milestone(&id, &1, &evidence(e)),
        Err(Ok(Error::Paused))
    );
    // Payouts and refunds keep working while paused.
    c.approve_milestone(&id, &0);
    assert_eq!(s.balance(&s.agent), 40);
    s.set_time(DEADLINE + 1);
    c.refund(&id);
    assert_eq!(s.balance(&c.address), 0);
}

// ----- Batch funding (#137) ------------------------------------------------

#[test]
fn batch_fund_single_and_full_batch_succeed_with_events_and_snapshots() {
    let s = setup();
    let treasury = Address::generate(&s.env);
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&250);

    // Single-item batch.
    let single_id = tid(&s.env, 100);
    let single_inputs = vec![
        &s.env,
        BatchFundInput {
            task_id: single_id.clone(),
            amount: 500,
            deadline: DEADLINE,
        },
    ];
    let ret_single = s
        .escrow
        .batch_fund(&s.client, &s.token.address, &single_inputs);
    assert_eq!(ret_single, vec![&s.env, single_id.clone()]);
    assert_eq!(s.state(&single_id), TaskState::Funded);
    assert_eq!(s.balance(&s.escrow.address), 500);
    assert_eq!(
        s.escrow.get_task_fee(&single_id),
        FeeSnapshot {
            fee_bps: 250,
            treasury: Some(treasury.clone()),
        }
    );

    // Full 10-task batch.
    let mut full_inputs = soroban_sdk::Vec::new(&s.env);
    let mut expected_ids = soroban_sdk::Vec::new(&s.env);
    let mut expected_sum: i128 = 0;
    for i in 1..=MAX_FUND_BATCH {
        let id = tid(&s.env, 100 + i as u8);
        let amt = (i as i128) * 1_000;
        expected_sum += amt;
        expected_ids.push_back(id.clone());
        full_inputs.push_back(BatchFundInput {
            task_id: id,
            amount: amt,
            deadline: DEADLINE + i as u64,
        });
    }
    let before_client = s.balance(&s.client);
    let ret_full = s
        .escrow
        .batch_fund(&s.client, &s.token.address, &full_inputs);
    let events = s.env.events().all().filter_by_contract(&s.escrow.address);
    assert_eq!(ret_full, expected_ids);
    assert_eq!(s.balance(&s.client), before_client - expected_sum);
    assert_eq!(s.balance(&s.escrow.address), 500 + expected_sum);

    // Events emitted for each funded task with batch_index and batch_size.
    let mut expected_events = soroban_sdk::Vec::new(&s.env);
    for i in 1..=MAX_FUND_BATCH {
        let mut data: Map<Symbol, Val> = Map::new(&s.env);
        data.set(Symbol::new(&s.env, "client"), s.client.into_val(&s.env));
        data.set(
            Symbol::new(&s.env, "token"),
            s.token.address.into_val(&s.env),
        );
        data.set(
            Symbol::new(&s.env, "amount"),
            ((i as i128) * 1_000).into_val(&s.env),
        );
        data.set(
            Symbol::new(&s.env, "deadline"),
            (DEADLINE + i as u64).into_val(&s.env),
        );
        data.set(Symbol::new(&s.env, "batch_index"), (i - 1).into_val(&s.env));
        data.set(
            Symbol::new(&s.env, "batch_size"),
            MAX_FUND_BATCH.into_val(&s.env),
        );
        expected_events.push_back((
            s.escrow.address.clone(),
            vec![
                &s.env,
                Symbol::new(&s.env, "batch_funded").into_val(&s.env),
                tid(&s.env, 100 + i as u8).into_val(&s.env),
            ],
            data.into_val(&s.env),
        ));
    }
    assert_eq!(events, expected_events);

    // Approving one task from the batch applies the snapshotted fee.
    let first_batch_id = tid(&s.env, 101);
    s.escrow.assign(&first_batch_id, &s.agent);
    s.escrow.submit(&first_batch_id, &evidence(&s.env));
    s.escrow.approve(&first_batch_id);
    assert_eq!(s.balance(&s.agent), 1_000 - (1_000 * 250 / 10_000));
    assert_eq!(s.balance(&treasury), 1_000 * 250 / 10_000);
}

#[test]
fn batch_fund_rejects_invalid_batch_atomically() {
    let s = setup();
    let client_before = s.balance(&s.client);

    // Empty batch.
    let empty: soroban_sdk::Vec<BatchFundInput> = soroban_sdk::Vec::new(&s.env);
    assert_eq!(
        s.escrow.try_batch_fund(&s.client, &s.token.address, &empty),
        Err(Ok(Error::InvalidConfig))
    );

    // More than 10 inputs.
    let mut too_many = soroban_sdk::Vec::new(&s.env);
    for i in 0..=MAX_FUND_BATCH {
        too_many.push_back(BatchFundInput {
            task_id: tid(&s.env, 10 + i as u8),
            amount: 100,
            deadline: DEADLINE,
        });
    }
    assert_eq!(
        s.escrow
            .try_batch_fund(&s.client, &s.token.address, &too_many),
        Err(Ok(Error::InvalidConfig))
    );

    // Duplicate task_id inside the batch leaves no task funded.
    let dup = vec![
        &s.env,
        BatchFundInput {
            task_id: tid(&s.env, 21),
            amount: 100,
            deadline: DEADLINE,
        },
        BatchFundInput {
            task_id: tid(&s.env, 21),
            amount: 200,
            deadline: DEADLINE,
        },
    ];
    assert_eq!(
        s.escrow.try_batch_fund(&s.client, &s.token.address, &dup),
        Err(Ok(Error::TaskExists))
    );
    assert_eq!(
        s.escrow.try_get_task(&tid(&s.env, 21)),
        Err(Ok(Error::TaskNotFound))
    );

    // One bad reward fails the whole batch.
    let bad_reward = vec![
        &s.env,
        BatchFundInput {
            task_id: tid(&s.env, 22),
            amount: 100,
            deadline: DEADLINE,
        },
        BatchFundInput {
            task_id: tid(&s.env, 23),
            amount: 0,
            deadline: DEADLINE,
        },
    ];
    assert_eq!(
        s.escrow
            .try_batch_fund(&s.client, &s.token.address, &bad_reward),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        s.escrow.try_get_task(&tid(&s.env, 22)),
        Err(Ok(Error::TaskNotFound))
    );

    // One bad deadline fails the whole batch.
    let bad_deadline = vec![
        &s.env,
        BatchFundInput {
            task_id: tid(&s.env, 24),
            amount: 100,
            deadline: DEADLINE,
        },
        BatchFundInput {
            task_id: tid(&s.env, 25),
            amount: 100,
            deadline: START + MAX_DEADLINE_SECS + 1,
        },
    ];
    assert_eq!(
        s.escrow
            .try_batch_fund(&s.client, &s.token.address, &bad_deadline),
        Err(Ok(Error::InvalidDeadline))
    );
    assert_eq!(
        s.escrow.try_get_task(&tid(&s.env, 24)),
        Err(Ok(Error::TaskNotFound))
    );

    // Disallowed token fails the whole batch.
    let bad_token = Address::generate(&s.env);
    let one = vec![
        &s.env,
        BatchFundInput {
            task_id: tid(&s.env, 26),
            amount: 100,
            deadline: DEADLINE,
        },
    ];
    assert_eq!(
        s.escrow.try_batch_fund(&s.client, &bad_token, &one),
        Err(Ok(Error::TokenNotAllowed))
    );

    // Already-existing task id fails repeated batch call.
    let existing = s.fund(27);
    let repeat_batch = vec![
        &s.env,
        BatchFundInput {
            task_id: tid(&s.env, 28),
            amount: 100,
            deadline: DEADLINE,
        },
        BatchFundInput {
            task_id: existing,
            amount: 100,
            deadline: DEADLINE,
        },
    ];
    assert_eq!(
        s.escrow
            .try_batch_fund(&s.client, &s.token.address, &repeat_batch),
        Err(Ok(Error::TaskExists))
    );
    assert_eq!(
        s.escrow.try_get_task(&tid(&s.env, 28)),
        Err(Ok(Error::TaskNotFound))
    );
    assert_eq!(s.balance(&s.client), client_before - AMOUNT);
}

#[test]
fn batch_fund_transfer_failure_leaves_no_funded_task() {
    let s = setup();
    let fail_token_id = s.env.register(FailingToken, ());
    let fail_token = FailingTokenClient::new(&s.env, &fail_token_id);
    s.escrow.set_token_allowed(&fail_token_id, &true);
    fail_token.mint(&s.client, &1_000);
    fail_token.set_fail_to(&Some(s.escrow.address.clone()));

    let a = tid(&s.env, 31);
    let b = tid(&s.env, 32);
    let inputs = vec![
        &s.env,
        BatchFundInput {
            task_id: a.clone(),
            amount: 400,
            deadline: DEADLINE,
        },
        BatchFundInput {
            task_id: b.clone(),
            amount: 600,
            deadline: DEADLINE,
        },
    ];
    assert!(s
        .escrow
        .try_batch_fund(&s.client, &fail_token_id, &inputs)
        .is_err());
    assert_eq!(s.escrow.try_get_task(&a), Err(Ok(Error::TaskNotFound)));
    assert_eq!(s.escrow.try_get_task(&b), Err(Ok(Error::TaskNotFound)));
    assert_eq!(fail_token.balance(&s.client), 1_000);
    assert_eq!(fail_token.balance(&s.escrow.address), 0);
}

// ----- Mutual cancel (#138) ------------------------------------------------

#[test]
fn mutual_cancel_requires_both_client_and_payee_signatures() {
    // Reset auths by creating a fresh non-mocked setup.
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(START);
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let admin = Address::generate(&env);
    let arbiter = Address::generate(&env);
    let escrow_id = env.register(
        TaskEscrow,
        (admin, arbiter, REVIEW, vec![&env, sac.address()]),
    );
    let escrow = TaskEscrowClient::new(&env, &escrow_id);
    let client = Address::generate(&env);
    let payee = Address::generate(&env);
    let stranger = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address()).mint(&client, &AMOUNT);

    let task_id = tid(&env, 1);
    escrow.fund(&task_id, &client, &sac.address(), &AMOUNT, &DEADLINE);
    escrow.assign(&task_id, &payee);

    // Clear mocked auths: test only client signing.
    env.set_auths(&[]);
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &client,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &escrow_id,
            fn_name: "mutual_cancel",
            args: (&task_id, 5_000u32).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(escrow.try_mutual_cancel(&task_id, &5_000).is_err());

    // Only payee signing.
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &payee,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &escrow_id,
            fn_name: "mutual_cancel",
            args: (&task_id, 5_000u32).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(escrow.try_mutual_cancel(&task_id, &5_000).is_err());

    // Wrong signer (stranger + client).
    env.mock_auths(&[
        soroban_sdk::testutils::MockAuth {
            address: &client,
            invoke: &soroban_sdk::testutils::MockAuthInvoke {
                contract: &escrow_id,
                fn_name: "mutual_cancel",
                args: (&task_id, 5_000u32).into_val(&env),
                sub_invokes: &[],
            },
        },
        soroban_sdk::testutils::MockAuth {
            address: &stranger,
            invoke: &soroban_sdk::testutils::MockAuthInvoke {
                contract: &escrow_id,
                fn_name: "mutual_cancel",
                args: (&task_id, 5_000u32).into_val(&env),
                sub_invokes: &[],
            },
        },
    ]);
    assert!(escrow.try_mutual_cancel(&task_id, &5_000).is_err());

    // Both client and payee signing succeeds.
    env.mock_auths(&[
        soroban_sdk::testutils::MockAuth {
            address: &client,
            invoke: &soroban_sdk::testutils::MockAuthInvoke {
                contract: &escrow_id,
                fn_name: "mutual_cancel",
                args: (&task_id, 5_000u32).into_val(&env),
                sub_invokes: &[],
            },
        },
        soroban_sdk::testutils::MockAuth {
            address: &payee,
            invoke: &soroban_sdk::testutils::MockAuthInvoke {
                contract: &escrow_id,
                fn_name: "mutual_cancel",
                args: (&task_id, 5_000u32).into_val(&env),
                sub_invokes: &[],
            },
        },
    ]);
    escrow.mutual_cancel(&task_id, &5_000);
    assert_eq!(escrow.get_task(&task_id).state, TaskState::Cancelled);
}

#[test]
fn mutual_cancel_allowed_and_blocked_states_and_terminal_locks() {
    let s = setup();

    // Allowed in Assigned.
    let assigned_id = s.assigned(1);
    s.escrow.mutual_cancel(&assigned_id, &2_500);
    assert_eq!(s.state(&assigned_id), TaskState::Cancelled);
    assert_eq!(
        s.escrow.try_mutual_cancel(&assigned_id, &2_500),
        Err(Ok(Error::InvalidState))
    );
    assert_eq!(
        s.escrow.try_approve(&assigned_id),
        Err(Ok(Error::InvalidState))
    );
    assert_eq!(
        s.escrow.try_claim(&assigned_id),
        Err(Ok(Error::InvalidState))
    );
    assert_eq!(
        s.escrow.try_refund(&assigned_id),
        Err(Ok(Error::InvalidState))
    );
    assert_eq!(
        s.escrow.try_dispute(&assigned_id, &s.client),
        Err(Ok(Error::InvalidState))
    );

    // Allowed in Submitted.
    let submitted_id = s.submitted(2);
    s.escrow.mutual_cancel(&submitted_id, &7_500);
    assert_eq!(s.state(&submitted_id), TaskState::Cancelled);

    // Blocked in Funded (no payee).
    let funded_id = s.fund(3);
    assert_eq!(
        s.escrow.try_mutual_cancel(&funded_id, &5_000),
        Err(Ok(Error::InvalidState))
    );

    // Blocked after abandon (back to Funded).
    let abandoned_id = s.assigned(4);
    s.escrow.abandon(&abandoned_id);
    assert_eq!(
        s.escrow.try_mutual_cancel(&abandoned_id, &5_000),
        Err(Ok(Error::InvalidState))
    );

    // Blocked in Disputed.
    let disputed_id = s.assigned(5);
    s.escrow.dispute(&disputed_id, &s.client);
    assert_eq!(
        s.escrow.try_mutual_cancel(&disputed_id, &5_000),
        Err(Ok(Error::InvalidState))
    );

    // Blocked in Released (approved).
    let approved_id = s.submitted(6);
    s.escrow.approve(&approved_id);
    assert_eq!(
        s.escrow.try_mutual_cancel(&approved_id, &5_000),
        Err(Ok(Error::InvalidState))
    );

    // Blocked in Released (claimed).
    let claimed_id = s.submitted(7);
    s.env.ledger().set_timestamp(START + REVIEW + 1);
    s.escrow.claim(&claimed_id);
    assert_eq!(
        s.escrow.try_mutual_cancel(&claimed_id, &5_000),
        Err(Ok(Error::InvalidState))
    );

    // Blocked in Refunded.
    let refunded_id = s.fund(8);
    s.escrow.refund(&refunded_id);
    assert_eq!(
        s.escrow.try_mutual_cancel(&refunded_id, &5_000),
        Err(Ok(Error::InvalidState))
    );
}

#[test]
fn mutual_cancel_split_bounds_rounding_zero_and_fee_conservation() {
    let s = setup();
    let treasury = Address::generate(&s.env);

    // Out-of-bounds bps (> 10000).
    let oob_id = s.assigned(1);
    assert_eq!(
        s.escrow.try_mutual_cancel(&oob_id, &10_001),
        Err(Ok(Error::InvalidBps))
    );

    // 0 bps: pays client all funds.
    let zero_bps_id = s.assigned(2);
    let client_before = s.balance(&s.client);
    let agent_before = s.balance(&s.agent);
    s.escrow.mutual_cancel(&zero_bps_id, &0);
    assert_eq!(s.balance(&s.client), client_before + AMOUNT);
    assert_eq!(s.balance(&s.agent), agent_before);

    // 10000 bps: pays payee all funds.
    let full_bps_id = s.assigned(3);
    let client_before = s.balance(&s.client);
    let agent_before = s.balance(&s.agent);
    s.escrow.mutual_cancel(&full_bps_id, &10_000);
    assert_eq!(s.balance(&s.client), client_before);
    assert_eq!(s.balance(&s.agent), agent_before + AMOUNT);

    // Odd amount (1 stroop) at 5000 bps: payee gets 0, client gets 1 (no zero-amount transfer failure).
    let one_stroop = tid(&s.env, 4);
    s.escrow
        .fund(&one_stroop, &s.client, &s.token.address, &1, &DEADLINE);
    s.escrow.assign(&one_stroop, &s.agent);
    let client_before = s.balance(&s.client);
    let agent_before = s.balance(&s.agent);
    s.escrow.mutual_cancel(&one_stroop, &5_000);
    assert_eq!(s.balance(&s.agent), agent_before);
    assert_eq!(s.balance(&s.client), client_before + 1);

    // Odd amount (1_000_003) at 3_333 bps with 5% protocol fee.
    s.escrow.set_treasury(&treasury);
    s.escrow.set_fee_bps(&500);
    let odd_id = tid(&s.env, 5);
    let odd_amt = 1_000_003;
    s.escrow
        .fund(&odd_id, &s.client, &s.token.address, &odd_amt, &DEADLINE);
    s.escrow.assign(&odd_id, &s.agent);
    let client_before = s.balance(&s.client);
    let agent_before = s.balance(&s.agent);
    s.escrow.mutual_cancel(&odd_id, &3_333);

    let gross_payee = odd_amt * 3_333 / 10_000;
    let gross_client = odd_amt - gross_payee;
    let payee_fee = gross_payee * 500 / 10_000;
    let client_fee = gross_client * 500 / 10_000;
    let expected_payee = gross_payee - payee_fee;
    let expected_client = gross_client - client_fee;
    let expected_fee = payee_fee + client_fee;

    assert_eq!(s.balance(&s.agent), agent_before + expected_payee);
    assert_eq!(s.balance(&s.client), client_before + expected_client);
    assert_eq!(s.balance(&treasury), expected_fee);
    assert_eq!(expected_payee + expected_client + expected_fee, odd_amt);
    // Only the first task, never cancelled, still holds its reward.
    assert_eq!(s.balance(&s.escrow.address), AMOUNT);
}

#[test]
fn mutual_cancel_splits_only_the_unpaid_milestone_balance() {
    let s = setup();
    // Another task's money sits in the same contract and must not move.
    let other = s.fund(2);
    let id = s.staged();
    let e = &s.env;
    let c = &s.escrow;
    c.submit_milestone(&id, &0, &evidence(e));
    c.approve_milestone(&id, &0);
    assert_eq!(s.balance(&s.agent), 40);
    let client_before = s.balance(&s.client);

    c.mutual_cancel(&id, &5_000);

    // 60 was left: 30 each, on top of the 40 already paid.
    assert_eq!(s.balance(&s.agent), 70);
    assert_eq!(s.balance(&s.client), client_before + 30);
    assert_eq!(s.balance(&c.address), AMOUNT);
    assert_eq!(s.state(&other), TaskState::Funded);
    let book = c.get_schedule(&id);
    assert_eq!(book.stages.get_unchecked(0).state, TaskState::Released);
    assert_eq!(book.stages.get_unchecked(1).state, TaskState::Cancelled);
    assert!(c.try_mutual_cancel(&id, &5_000).is_err());
}

#[test]
fn pause_blocks_batch_funding_but_not_mutual_cancel() {
    let s = setup();
    let assigned = s.assigned(1);
    s.escrow.pause();
    let tasks = vec![
        &s.env,
        BatchFundInput {
            task_id: tid(&s.env, 2),
            amount: AMOUNT,
            deadline: DEADLINE,
        },
    ];
    assert_eq!(
        s.escrow.try_batch_fund(&s.client, &s.token.address, &tasks),
        Err(Ok(Error::Paused))
    );
    s.escrow.mutual_cancel(&assigned, &0);
    assert_eq!(s.balance(&s.escrow.address), 0);
}
