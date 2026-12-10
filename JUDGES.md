# For judges — where each claim lives

Four questions, 100 points. Below is the shortest path to check each one, so nothing here has
to be taken on trust. Every link is public and every number is reproducible offline.

## 1. Working product (30) — does it build, run, and do what the README says?

```bash
git clone https://github.com/simsue-labs/orbit-meter && cd orbit-meter
npm ci
npm test        # 104 tests, no network, no keys — ~9 s
npm run demo    # a real payment on Stellar testnet, then the refusals
```

`npm run demo` prints, in order: the 402 with a price and a 28-byte memo → the payment carrying
that memo → `not_enough_confirmations:1/2` (finality) → `DATA http 200 … (coinbase-spot) @
ledger …` → `receipt_already_spent` on replay → `memo_mismatch` → `underpaid`. That is the
product's whole contract, executed.

Other entry points, all real: `npm run facilitator` (quote/verify/settle as a service),
`npm run example:static-shop` (a shop that is one HTML file, buying over CORS),
`npm run example:merchant` (a merchant with no Horizon client), `npm run agent` (a buyer with a
budget), `npm run network` (the tracker, re-indexed from contract events), `npm run audit`
(every receipt re-read from Horizon — last run: 15/15 OK).

**Not finished, said plainly**: the demo runs on testnet, not mainnet; the static shop hides
nothing (its content is in the page — it proves "no server", not "secret content"); there are
no paying customers yet.

## 2. Innovation (25) — new for Stellar, or a real twist?

- **The payment is the receipt.** The quote's 28-byte memo rides in the payment and is checked
  against the chain; a receipt is bound to one resource and one use, so it cannot be replayed
  or moved to a pricier endpoint (`src/stellar-pay.js`).
- **One price, any dollar.** A USD price is quoted as a menu (XLM, USDC, EURC, a test token)
  with code *and* issuer pinned; XLM/USD comes from Reflector's on-chain SEP-40 oracle and is
  cross-checked against Coinbase spot, with the lower rate used when they disagree by >10%
  (`src/rates.js`, `src/reflector.js`).
- **A network tracker no single merchant could build.** The Soroban receipt book emits an
  `orbit`/`receipt` event per sale; the tracker indexes every merchant's events and reads no
  merchant's database (`contracts/orbit-receipt`, `scripts/index-network.js`).
- **Verification as a service.** A facilitator prices items a merchant never priced and settles
  once over a shared spent-book, so a shop can sell without a Horizon client — or without a
  server at all (`examples/static-shop/`).

## 3. Market fit (25) — who is it for, would they use it?

An API seller billing agents per call without accounts, invoices or a billing pipeline; an
agent operator that needs a price it can refuse (the buyer in `src/agent.js` has a per-call
ceiling and a budget); a buyer or auditor who does not want to trust the seller's numbers.
The one-page pitch and unit economics are in `PITCH.md`; the honest gap (no paying customer
yet) is in `README.md §Status`.

## 4. Code quality (20) — would another developer trust it and build on it?

- 104 offline tests (`test/`), CI on Node 20 and 22 plus a Rust/wasm contract job
  (`.github/workflows/`), and a fresh clone passes with two commands.
- The verifier's acceptance table is written out in `README.md §How it works`, one row per
  check and why it exists — the code follows the table, not the other way round.
- Failure paths are specified, not incidental — the verifier returns a named reason instead of
  a bare 402: `not_enough_confirmations`, `receipt_already_spent`, `receipt_bound_to_other_resource`,
  `memo_mismatch`, `memo_bound_to_other_resource`, `underpaid`, `asset_not_quoted`,
  `quote_already_used`, `quote_expired`, `stale_tx`, `tx_failed`, `payment_not_found`
  (`src/stellar-pay.js`, `src/meter.js`), each reachable from a test in `test/`.
- Everything a judge can re-derive: `npm run audit` (chain), `npm run network` (events),
  `npm run dashboard` (this page).

## The two-minute version

Demo video (2:28, captioned): <https://github.com/simsue-labs/orbit-meter/releases/download/demo-w4/orbit-meter-demo-w4.mp4> —
the paid call, the three refusals, finality, the dashboard, the tracker, one payment on
StellarExpert, the one-file shop, the tests, and the three commands.

Live pages: <https://simsue-labs.github.io/orbit-meter/> (dashboard, from receipts.jsonl) ·
<https://simsue-labs.github.io/orbit-meter/network.html> (network, from contract events).
