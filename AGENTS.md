# AGENTS.md — running and extending Orbit Meter

This file is for a coding agent (or a judge in a hurry) that has to get the project
running and understand where the seams are.

## Run it

```bash
npm ci            # one dependency: @stellar/stellar-sdk
npm test          # 141 offline tests, no network, ~9s
npm run demo      # end-to-end on Stellar testnet, prints real tx hashes
npm run audit     # re-reads every receipt in receipts.jsonl from Horizon
npm run serve     # keeps the meter up on :8791 (dashboard at /)
npm run demo:v3   # the same walkthrough with each price committed on chain (contract v3)
npm run quote:anchor   # deploy a v3 book and print the five quote outcomes
npm run quotes -- --all   # re-check every quote-linked call against the chain
npm run books:cross    # a price opened in one book is unknown in another
npm run webhooks:flush # re-deliver settlement receipts a shop has not confirmed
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
| Where does a quoted price live until it is paid? | `src/quote-registry.js` — a local book and the Soroban book |
| What does the contract guarantee? | `contracts/orbit-receipt/src/lib.rs` — `open_quote`, `quote_state`, `settle_quote` |
| How does a shop hear about a settlement? | `src/webhook.js` (signature, retries), `src/webhook-queue.js` (durable), `examples/webhook-shop/` |
| What may each component be trusted for? | `ARCHITECTURE.md` — one row per component, plus failure modes |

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

## Pushing, and the scheduled tracker commit

`.github/workflows/network.yml` commits `docs/network.html` and `data/network.json` every six
hours when a number changed. So a push can be rejected as non-fast-forward even when nobody else
touched the repo — pull the bot's commit first:

```bash
git fetch origin main && git rebase origin/main
git push origin main
```

## What is deliberately not here

In-process quote and receipt stores (correct for one instance), illustrative market data, no
hosted facilitator endpoint, no orchestrator. The receipt book and the network tracker are real
(`contracts/orbit-receipt`, `scripts/index-network.js`); the README lists what is still missing
under "Status".
