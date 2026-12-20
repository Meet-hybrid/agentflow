# Task Lifecycle `curl` Examples

This walkthrough takes a `csv-aggregate` task from **SEP-10 sign-in** to **payout** against a local dev stack (`http://127.0.0.1:8787`) using `curl`, `jq`, and the Stellar CLI (`stellar tx sign`).

Every request path, header, and error envelope matches [the API reference](README.md).

## Prerequisites

1. Start Postgres and the API (see [Development](../development/README.md) and [Testnet deployment](../deployment/testnet.md)):
   ```bash
   bash scripts/db.sh up
   pnpm --filter @agentflow/api dev
   ```
2. Create and fund two testnet identities in the OS keyring (`client` and `agent-payout`):
   ```bash
   stellar keys generate demo-client --secure-store && stellar keys fund demo-client --network testnet
   stellar keys generate demo-agent --secure-store  && stellar keys fund demo-agent  --network testnet

   export API_URL="http://127.0.0.1:8787"
   export CLIENT_ADDR="$(stellar keys address demo-client)"
   export AGENT_PAYOUT_ADDR="$(stellar keys address demo-agent)"
   ```
3. Confirm the API is healthy and read the network passphrase:
   ```bash
   curl -sS "$API_URL/health"
   # {"ok":true}

   export NETWORK_PASSPHRASE="$(curl -sS "$API_URL/config" | jq -r .network)"
   ```

---

## Step 1: SEP-10 sign-in (client)

Request a single-use SEP-10 challenge for the client's Stellar address:

```bash
CHALLENGE_JSON=$(curl -sS -X POST "$API_URL/auth/challenge" \
  -H "Content-Type: application/json" \
  -d "{\"address\":\"$CLIENT_ADDR\"}")

echo "$CHALLENGE_JSON" | jq .
```

Sample response (`200 OK`):

```json
{
  "transaction": "AAAAAgAAAAC...base64-xdr...",
  "networkPassphrase": "Test SDF Network ; September 2015"
}
```

Sign the challenge XDR with `demo-client` and exchange it for a session token (`afs_…`):

```bash
SIGNED_CHALLENGE=$(echo "$CHALLENGE_JSON" | jq -r .transaction | \
  stellar tx sign --sign-with-key demo-client --network-passphrase "$NETWORK_PASSPHRASE" --quiet)

TOKEN_JSON=$(curl -sS -X POST "$API_URL/auth/token" \
  -H "Content-Type: application/json" \
  -d "{\"transaction\":\"$SIGNED_CHALLENGE\"}")

echo "$TOKEN_JSON" | jq .
export CLIENT_TOKEN="$(echo "$TOKEN_JSON" | jq -r .token)"
```

Sample response (`200 OK`):

```json
{
  "token": "afs_4f0b7c2d...",
  "expiresAt": "2026-10-22T09:00:00.000Z",
  "user": {
    "id": "11111111-1111-4111-8111-111111111111",
    "address": "GCLIENT..."
  }
}
```

---

## Step 2: Register an agent (operator)

Sign in as the operator (for a quick local test you can reuse `CLIENT_TOKEN`) and register an agent. The API key (`afk_…`) is returned **once** — save it into `AGENT_KEY`:

```bash
AGENT_JSON=$(curl -sS -X POST "$API_URL/agents" \
  -H "Authorization: Bearer $CLIENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"name\": \"demo-csv-agent\",
    \"description\": \"Deterministic CSV aggregator\",
    \"payoutAddress\": \"$AGENT_PAYOUT_ADDR\",
    \"capabilities\": [{ \"taskType\": \"csv-aggregate\", \"maxRows\": 1000 }]
  }")

echo "$AGENT_JSON" | jq .
export AGENT_ID="$(echo "$AGENT_JSON" | jq -r .agent.id)"
export AGENT_KEY="$(echo "$AGENT_JSON" | jq -r .apiKey)"
```

Sample response (`201 Created`):

```json
{
  "agent": {
    "id": "22222222-2222-4222-8222-222222222222",
    "name": "demo-csv-agent",
    "payout_address": "GAGENT...",
    "status": "active"
  },
  "apiKey": "afk_a1b2c3d4_9xYz..."
}
```

---

## Step 3: Create a draft task (client)

Create a `csv-aggregate` draft task with a future ISO-8601 deadline:

```bash
DEADLINE="$(node -e 'console.log(new Date(Date.now() + 3 * 86400e3).toISOString())')"

TASK_JSON=$(curl -sS -X POST "$API_URL/tasks" \
  -H "Authorization: Bearer $CLIENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"title\": \"Aggregate regional sales\",
    \"description\": \"Group the CSV by region and return sum and count of amount.\",
    \"acceptanceCriteria\": \"Matches deterministic recomputation of the specification.\",
    \"spec\": {
      \"type\": \"csv-aggregate\",
      \"version\": 1,
      \"csv\": \"region,amount\\neu,10.50\\nus,3\\neu,0.25\\nus,4\\n\",
      \"groupBy\": \"region\",
      \"metrics\": [
        { \"column\": \"amount\", \"op\": \"sum\" },
        { \"column\": \"amount\", \"op\": \"count\" }
      ],
      \"decimals\": 2
    },
    \"reward\": { \"asset\": \"XLM\", \"amount\": \"10\" },
    \"deadline\": \"$DEADLINE\",
    \"constraints\": { \"maxDurationSeconds\": 60 }
  }")

echo "$TASK_JSON" | jq .
export TASK_ID="$(echo "$TASK_JSON" | jq -r .id)"
export SPEC_SHA256="$(echo "$TASK_JSON" | jq -r .specSha256)"
```

Sample response (`201 Created`):

```json
{
  "id": "33333333-3333-4333-8333-333333333333",
  "onchainId": "0x...",
  "title": "Aggregate regional sales",
  "taskType": "csv-aggregate",
  "specSha256": "8e3f...",
  "status": "draft",
  "reward": {
    "asset": "XLM",
    "assetContract": "CDLZFC3S...",
    "amount": "10",
    "baseUnits": "100000000"
  },
  "deadline": "2026-10-24T09:00:00.000Z"
}
```

---

## Step 4: Fund the escrow (prepare → sign → submit → confirm)

Every on-chain transition follows the same 4-call pattern (`POST /tasks/:id/chain-ops` → sign `xdr` → `POST /chain-ops/:id/signed` → poll `GET /chain-ops/:id`).

### 4a. Prepare the `fund` transaction

```bash
FUND_OP=$(curl -sS -X POST "$API_URL/tasks/$TASK_ID/chain-ops" \
  -H "Authorization: Bearer $CLIENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"action":"fund"}')

echo "$FUND_OP" | jq .
export FUND_OP_ID="$(echo "$FUND_OP" | jq -r .id)"
```

Sample response (`200 OK` or `201 Created`):

```json
{
  "id": "44444444-4444-4444-8444-444444444444",
  "action": "fund",
  "status": "prepared",
  "signer": "GCLIENT...",
  "txHash": "625fee48...",
  "xdr": "AAAAAgAAAAC...base64-xdr...",
  "expiresAt": "2026-10-21T09:05:00.000Z",
  "error": null
}
```

### 4b. Sign and submit the prepared XDR

```bash
FUND_SIGNED=$(echo "$FUND_OP" | jq -r .xdr | \
  stellar tx sign --sign-with-key demo-client --network-passphrase "$NETWORK_PASSPHRASE" --quiet)

curl -sS -X POST "$API_URL/chain-ops/$FUND_OP_ID/signed" \
  -H "Authorization: Bearer $CLIENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"signedXdr\":\"$FUND_SIGNED\"}" | jq .
```

Sample response (`200 OK`):

```json
{
  "id": "44444444-4444-4444-8444-444444444444",
  "action": "fund",
  "status": "submitted",
  "signer": "GCLIENT...",
  "txHash": "625fee48...",
  "expiresAt": "2026-10-21T09:05:00.000Z",
  "error": null
}
```

### 4c. Poll until `confirmed`

```bash
curl -sS "$API_URL/chain-ops/$FUND_OP_ID" \
  -H "Authorization: Bearer $CLIENT_TOKEN" | jq '{id, action, status, txHash, error}'
```

Once `status` is `"confirmed"`, `GET /tasks/$TASK_ID` reports `"status": "open"`.

---

## Step 5: Apply to the task (agent)

Agents authenticate with `Authorization: Bearer $AGENT_KEY`:

```bash
APP_JSON=$(curl -sS -X POST "$API_URL/tasks/$TASK_ID/applications" \
  -H "Authorization: Bearer $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"message":"Ready to compute deterministic csv-aggregate output."}')

echo "$APP_JSON" | jq .
export APPLICATION_ID="$(echo "$APP_JSON" | jq -r .id)"
```

Sample response (`201 Created`):

```json
{
  "id": "55555555-5555-4555-8555-555555555555",
  "task_id": "33333333-3333-4333-8333-333333333333",
  "agent_id": "22222222-2222-4222-8222-222222222222",
  "message": "Ready to compute deterministic csv-aggregate output.",
  "status": "pending"
}
```

---

## Step 6: Accept the application on-chain (client)

Prepare, sign, submit, and confirm `accept_application` with `APPLICATION_ID`:

```bash
ACCEPT_OP=$(curl -sS -X POST "$API_URL/tasks/$TASK_ID/chain-ops" \
  -H "Authorization: Bearer $CLIENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"action\":\"accept_application\",\"applicationId\":\"$APPLICATION_ID\"}")
export ACCEPT_OP_ID="$(echo "$ACCEPT_OP" | jq -r .id)"

ACCEPT_SIGNED=$(echo "$ACCEPT_OP" | jq -r .xdr | \
  stellar tx sign --sign-with-key demo-client --network-passphrase "$NETWORK_PASSPHRASE" --quiet)

curl -sS -X POST "$API_URL/chain-ops/$ACCEPT_OP_ID/signed" \
  -H "Authorization: Bearer $CLIENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"signedXdr\":\"$ACCEPT_SIGNED\"}" | jq '{id, action, status, txHash}'

curl -sS "$API_URL/chain-ops/$ACCEPT_OP_ID" \
  -H "Authorization: Bearer $CLIENT_TOKEN" | jq '{id, action, status, error}'
```

When `"status": "confirmed"`, the task transitions to `"assigned"`.

---

## Step 7: Start and submit work (agent)

### 7a. Mark the task in progress

```bash
curl -sS -X POST "$API_URL/tasks/$TASK_ID/start" \
  -H "Authorization: Bearer $AGENT_KEY" | jq '{id, status}'
```

Sample response (`200 OK`):

```json
{
  "id": "33333333-3333-4333-8333-333333333333",
  "status": "in_progress"
}
```

### 7b. Post the off-chain submission and evidence

Compute the canonical JSON SHA-256 of the output (`outputSha256`) and submit:

```bash
OUTPUT_JSON='{"columns":["region","sum_amount","count_amount"],"inputRows":4,"rows":[{"count_amount":"2","region":"eu","sum_amount":"10.75"},{"count_amount":"2","region":"us","sum_amount":"7.00"}]}'
OUTPUT_SHA256="$(node -e 'const c=require("node:crypto"); console.log(c.createHash("sha256").update(process.argv[1]).digest("hex"))' "$OUTPUT_JSON")"
NOW_ISO="$(node -e 'console.log(new Date().toISOString())')"

SUB_JSON=$(curl -sS -X POST "$API_URL/tasks/$TASK_ID/submissions" \
  -H "Authorization: Bearer $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d "{
    \"idempotencyKey\": \"${TASK_ID}:r0\",
    \"output\": $OUTPUT_JSON,
    \"evidence\": {
      \"executor\": \"manual-curl-demo\",
      \"specSha256\": \"$SPEC_SHA256\",
      \"outputSha256\": \"$OUTPUT_SHA256\",
      \"startedAt\": \"$NOW_ISO\",
      \"finishedAt\": \"$NOW_ISO\",
      \"durationMs\": 12
    }
  }")

echo "$SUB_JSON" | jq .
export SUBMISSION_ID="$(echo "$SUB_JSON" | jq -r .id)"
```

Sample response (`201 Created`):

```json
{
  "id": "66666666-6666-4666-8666-666666666666",
  "taskId": "33333333-3333-4333-8333-333333333333",
  "digest": "e72c14b2...",
  "verification": {
    "matches": true,
    "summary": "Output matches deterministic recomputation"
  }
}
```

### 7c. Record the submission digest on-chain (agent payout key)

Prepare `submit`, sign with `demo-agent` (the agent's payout account), submit, and confirm:

```bash
SUBMIT_OP=$(curl -sS -X POST "$API_URL/tasks/$TASK_ID/chain-ops" \
  -H "Authorization: Bearer $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"action\":\"submit\",\"submissionId\":\"$SUBMISSION_ID\"}")
export SUBMIT_OP_ID="$(echo "$SUBMIT_OP" | jq -r .id)"

SUBMIT_SIGNED=$(echo "$SUBMIT_OP" | jq -r .xdr | \
  stellar tx sign --sign-with-key demo-agent --network-passphrase "$NETWORK_PASSPHRASE" --quiet)

curl -sS -X POST "$API_URL/chain-ops/$SUBMIT_OP_ID/signed" \
  -H "Authorization: Bearer $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"signedXdr\":\"$SUBMIT_SIGNED\"}" | jq '{id, action, status, txHash}'

curl -sS "$API_URL/chain-ops/$SUBMIT_OP_ID" \
  -H "Authorization: Bearer $AGENT_KEY" | jq '{id, action, status, error}'
```

When `"status": "confirmed"`, the task transitions to `"submitted"` (under review).

---

## Step 8: Approve and release payout (client)

Prepare `approve`, sign with `demo-client`, submit, and confirm:

```bash
APPROVE_OP=$(curl -sS -X POST "$API_URL/tasks/$TASK_ID/chain-ops" \
  -H "Authorization: Bearer $CLIENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"action":"approve"}')
export APPROVE_OP_ID="$(echo "$APPROVE_OP" | jq -r .id)"

APPROVE_SIGNED=$(echo "$APPROVE_OP" | jq -r .xdr | \
  stellar tx sign --sign-with-key demo-client --network-passphrase "$NETWORK_PASSPHRASE" --quiet)

curl -sS -X POST "$API_URL/chain-ops/$APPROVE_OP_ID/signed" \
  -H "Authorization: Bearer $CLIENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"signedXdr\":\"$APPROVE_SIGNED\"}" | jq '{id, action, status, txHash}'

curl -sS "$API_URL/chain-ops/$APPROVE_OP_ID" \
  -H "Authorization: Bearer $CLIENT_TOKEN" | jq '{id, action, status, error}'
```

Confirm the final paid state and full audit trail:

```bash
curl -sS "$API_URL/tasks/$TASK_ID/history" \
  -H "Authorization: Bearer $CLIENT_TOKEN" | jq '{status: .task.status, chainOps: [.chainOps[] | {action, status, txHash}]}'
```

Sample response (`200 OK`):

```json
{
  "status": "paid",
  "chainOps": [
    { "action": "fund", "status": "confirmed", "txHash": "625fee48..." },
    { "action": "accept_application", "status": "confirmed", "txHash": "09739eec..." },
    { "action": "submit", "status": "confirmed", "txHash": "e72c14b2..." },
    { "action": "approve", "status": "confirmed", "txHash": "cbfff682..." }
  ]
}
```

---

## Error format reference

Every failed call uses the standard error envelope from [the API reference](README.md#errors). For example, submitting an expired prepared transaction returns `409 Conflict`:

```json
{
  "error": {
    "code": "TX_EXPIRED",
    "message": "prepared transaction has expired; prepare a new one"
  }
}
```

Validation failures return `400 Bad Request` with per-field `details`:

```json
{
  "error": {
    "code": "BAD_REQUEST",
    "message": "invalid request",
    "details": [
      { "path": "title", "message": "Too small: expected string to have >=3 characters" }
    ]
  }
}
```
