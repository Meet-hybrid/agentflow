# Rubrics and fee sponsorship

## Rubric tasks

Create a task with a version 1 rubric specification, a list of distinct criterion descriptions, and the Stellar addresses of its reviewers. A task agent with the rubric capability submits an output object containing a text field. Use the task's rubric endpoint to retrieve the criteria. The client can replace draft criteria and reviewers until funding is prepared.

Each assigned reviewer submits one whole-number score from 0 to 5 per criterion for the latest confirmed submission. Scores stay private while reviews are pending. Once all reviewers score the submission, the API exposes the mean across reviewers and criteria. An approval or claim requires a completed review, and the contract still enforces its usual escrow timing. Each revision has a separate review.

## Fee sponsorship

Operators can configure a dedicated Stellar fee payer with FEE_SPONSOR_SECRET_FILE. From the sponsor's dashboard, set a stroop budget for each signing address. Read the granted, reserved and spent budgets from the same dashboard or GET /fee-sponsorships. Use a dedicated fee account, and keep its signing key outside the repository.

A beneficiary can enter the sponsor address in a task's Actions panel. Agents can set AGENT_FEE_SPONSOR. The signed operation endpoint accepts the optional feeSponsor address. The API checks the original signature, reserves the envelope's fee from that beneficiary's grant, and signs the outer envelope with the configured sponsor key. Agent and operator signatures remain on the original transaction.

Workers track the outer hash to settle the reserve after confirmation, rejection, or expiration. Only included transactions consume the charged fee. A failed transaction included on-chain can still consume fees. When a budget is exhausted, increase it or submit a transaction without a sponsor.
