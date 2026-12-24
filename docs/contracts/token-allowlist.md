# Token allowlist

The escrow only accepts tokens on its allowlist. The list is set at deployment and can be changed by
the admin with `set_token_allowed`. Removing a token does not affect tasks already funded with it.

## Testnet USDC

Circle's testnet USDC is issued by `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`.
Its asset contract ID is:

```bash
stellar contract id asset \
  --asset USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5 --network testnet
```

### New deployment

```bash
WITH_USDC=1 bash scripts/deploy-testnet.sh
```

The script allows XLM and USDC and writes both to `deployments/testnet.json` and the printed `ASSETS`.

### Existing contract

Sign as the admin, then add the entry to the API's `ASSETS` setting:

```bash
stellar contract invoke --id "$ESCROW_CONTRACT_ID" --source agentflow-deployer --network testnet \
  -- set_token_allowed --token "$USDC_SAC" --allowed true
```

```text
ASSETS=[{"code":"XLM","contractId":"<XLM_SAC>","decimals":7},{"code":"USDC","contractId":"<USDC_SAC>","decimals":7}]
```

## Trustlines

Every account that receives USDC needs a trustline to the issuer above before a payout or refund
can succeed. Without one the token transfer fails.
