# Manual funding, review, and dispute checklist

Use this checklist against the Stellar **testnet** deployment. These actions sign real testnet transactions; use accounts and XLM that you control, and never enter a mainnet secret. Check Freighter is on Testnet before every transaction.

## Before starting

- [ ] Follow the [testnet run guide](../deployment/testnet.md) to start the API, worker, database, and web app.
- [ ] Confirm the app reports the Stellar testnet network and the configured escrow contract matches the deployment guide.
- [ ] Install Freighter and create/fund testnet accounts for a client, an agent/payee, and the configured arbiter. The client must have enough XLM for the reward and transaction fees.
- [ ] Sign in as each role in a separate browser profile, or sign out and reconnect when switching roles.
- [ ] Register and start an agent as described in the testnet run guide. Use a valid task specification and the minimum reward accepted by the current configuration.
- [ ] Record the app URL, commit, browser, wallet version, account public addresses, task IDs, and transaction hashes below. Do not record secret keys or recovery phrases.

## Funding

Use the client account to create a fresh task with a small testnet XLM reward.

- [ ] Create the task and confirm it is a draft with the expected title, reward, deadline, and specification.
- [ ] Select **Fund escrow**. Confirm the wallet prompt identifies Testnet and the expected escrow transaction before signing.
- [ ] Sign in Freighter. Wait for the app to report confirmation; confirm the task becomes open and the funding transaction is linked in the transaction history.
- [ ] Open the linked transaction in the Stellar testnet explorer and confirm it succeeded and the amount matches the task reward.
- [ ] Reload the page and confirm the open status and transaction history persist.
- [ ] Cancel an unfunded draft separately and confirm it closes without a funding transaction.

## Submission review and public review

Use a funded task and the registered agent account.

- [ ] As the client, assign the agent (or accept its application). Confirm the assignment on the task page.
- [ ] As the agent, execute the task and submit its output. Confirm the client sees the latest submission, verification report, and review actions.
- [ ] As the client, reject an intentionally incorrect submission with a reason. Confirm the task records the rejection and the reason appears in history.
- [ ] Have the agent submit a corrected revision. Confirm the latest revision is clearly identifiable and review actions apply to that latest submission.
- [ ] As the client, approve the corrected submission. Confirm Freighter shows Testnet, sign, wait for chain confirmation, and verify the task becomes paid with the approval transaction linked.
- [ ] As the client, post a public rating and feedback. Confirm the saved review is displayed after reload.
- [ ] Edit the review. Confirm the existing rating and feedback are prefilled, change one field, save, and verify the edited values persist.
- [ ] Try a rating outside the whole-number range 1–5. Confirm the UI prevents submission and shows a clear validation state.
- [ ] As the agent, post a reply to the public review. Confirm it appears after reload and cannot be posted a second time.

## Dispute and arbiter resolution

Use a second funded task so the review task remains paid.

- [ ] Assign the agent and submit work; as the client, reject it with a specific reason.
- [ ] As the agent/payee, open a dispute with a non-empty reason. Confirm the task becomes disputed and the case section is visible to both parties.
- [ ] As the client, submit a statement and a valid HTTPS evidence link. Confirm it saves and is visible to the agent and arbiter.
- [ ] As the agent/payee, submit a statement and a valid HTTPS evidence link. Confirm both sides' statements and links are visible.
- [ ] Try an `http://` or local/private-host evidence URL. Confirm the UI rejects it and does not save it.
- [ ] As the configured arbiter, open the Disputes page and select the task. Confirm the opening reason, both statements, evidence links, and on-chain evidence digest are visible.
- [ ] Choose a 50/50 split, enter a ruling, resolve, and sign in Freighter on Testnet.
- [ ] Confirm the task becomes resolved, the resolution transaction appears in history, both parties' evidence is locked read-only, and the recorded split matches the ruling.
- [ ] Reload as client, payee, and arbiter. Confirm the resolved state and case remain consistent for each role.

## Results

| Flow | Result | Task ID | Transaction hash(es) | Notes / issue link |
|---|---|---|---|---|
| Funding | Not run | | | |
| Submission review and public review | Not run | | | |
| Dispute and resolution | Not run | | | |

If a step fails, record the browser console/API message and task ID, remove any personal data from screenshots, file an issue with the reproduction steps, and link it here. Do not include wallet secrets or recovery phrases.
