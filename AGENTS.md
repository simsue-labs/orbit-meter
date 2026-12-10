# AGENTS.md — running and extending Orbit Meter

This file is for a coding agent (or a judge in a hurry) that has to get the project
running and understand where the seams are.

## Run it

```bash
npm ci            # one dependency: @stellar/stellar-sdk
npm test          # 35 offline tests, no network, ~7s
npm run demo      # end-to-end on Stellar testnet, prints real tx hashes
npm run audit     # re-reads every receipt in receipts.jsonl from Horizon
npm run serve     # keeps the meter up on :8791 (dashboard at /)
```

Nothing needs an account, a key, or funds: the demo creates its own testnet accounts
through Friendbot. `npm run assets` additionally issues a TUSDC test token so the
multi-asset path can be exercised; without it the demo runs XLM only.

## Where the seams are

| Question | File |
| --- | --- |
| How is a request priced and quoted? | `src/meter.js` — `createServer`, `optionsFor` |
| How is a USD price turned into an asset amount? | `src/assets.js` — `amountForUsd`, `quoteOptions` |
| Where does the USD rate come from? | `src/rates.js` — `createRateDesk` |
| How is a payment believed? | `src/stellar-pay.js` — `findPayment`, `createStellarVerifier` |
| What is written down per call? | `src/receipts.js` — `createReceiptLog` |
| How is it shown / checked? | `src/dashboard.js`, `scripts/audit.js` |

## Conventions worth keeping

- **No float arithmetic on money.** Amounts are stroops (`BigInt`) and every conversion
  rounds **up**, so a buyer is never charged a fraction less than the price.
- **The chain decides, not the client.** If a client names an asset, it must be one the
  quote offered; if it names none, the transaction's operations decide.
- **Every refusal has its own reason string** (`memo_mismatch:*`, `underpaid:*`,
  `asset_not_quoted`, `receipt_already_spent`, …). A test asserts each one; keep it that
  way when adding a check.
- **Tests never touch the network.** Horizon and the price feed are injected. A test that
  needs the internet is a test that will fail in someone else's CI.

## Adding a settlement asset

1. Add its issuer to `KNOWN_ISSUERS` or set `<CODE>_ISSUER` in the environment.
2. Add `{ asset, rate }` to `offers` in `src/demo.js` / `scripts/serve.js`.
3. The challenge gains an `accepts` entry; the verifier starts accepting that asset with no
   other change. Add a test in `test/orbit.test.js` that pays in it.

## What is deliberately not here

In-process quote and receipt stores (correct for one instance), illustrative market data, no
Soroban contract, no facilitator endpoint, no orchestrator. The README lists these honestly
under "Status".
