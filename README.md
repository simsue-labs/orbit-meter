# MeterGate (Stellar) — pay-per-call data, paid on Stellar

A market-data API that costs one small payment **per call**, priced and settled on Stellar.
The buyer asks for data, gets HTTP **402** with the price and a **memo nonce**, sends the
payment in a Stellar transaction carrying that memo, and presents the transaction hash. The
server reads the chain through Horizon and only then serves the data.

This is the Stellar rail of [MeterGate](https://github.com/simsue-labs/metergate) (the x402
meter for EVM chains). The idea is the same — an autonomous agent should be able to buy one
API call without a subscription, an invoice, or a human — but the receipt is a **Stellar
payment**, and the quote travels in the payment's own memo.

Built for **Stellar Hacks: Full Orbit** (2026), the 2026 year-in-review hackathon.

## Why

Agents that call APIs need to pay in units far smaller than a subscription. x402 (HTTP 402)
is becoming the standard handshake for that on EVM chains. Stellar has the properties that
make it a good settlement layer for machine payments: ~5 second finality, deterministic
fees, and a 28-byte memo field that can carry a quote reference on-chain.

The memo is the interesting part. On EVM x402 flows the buyer signs an authorization and the
server has to reconstruct what was authorized. On Stellar the payment **itself** carries the
nonce of the quote it pays, so:

- a payment for `/v1/market/BTC` cannot be presented for `/v1/deep/BTC`;
- a quote cannot be paid twice, because consuming it consumes the nonce;
- a public transaction hash is not a reusable receipt, because it is tied to one quote and
  one resource and is only valid while it is fresh.

## How it works

```
buyer                                    meter (this repo)                Stellar
  |  GET /v1/market/BTC ----------------------> |                            |
  |  <---- 402 {price 1.00 XLM, payTo, memo: n} |                            |
  |                                             |                            |
  |  payment 1.5 XLM, memo n ----------------------------------------------> |
  |  <-------------------------------------------- tx hash, ledger L         |
  |                                             |                            |
  |  GET /v1/market/BTC  X-PAYMENT: {tx, m: n} -> |  GET /transactions/{tx} -> |
  |                                             |  GET /transactions/{tx}/operations
  |                                             |  GET /ledgers?order=desc  |
  |  <---- 200 {data, paid: {tx, ledger, ...}}   |                            |
```

The verifier (`src/stellar-pay.js`) accepts a payment only when **all** of these hold:

| check | why |
| --- | --- |
| transaction succeeded | a failed transaction moved nothing |
| memo equals the quote nonce | the payment must carry the quote it is paying |
| a `payment` operation to the payee | payee swap is refused |
| asset is the quoted asset (code **and** issuer) | a different token, however large, is not payment |
| amount ≥ price, compared in stroops (7 dp, BigInt) | no float arithmetic, no rounding tricks |
| ≥ 2 ledgers deep | ~10 s of finality before the data is released |
| close time within 15 minutes and not in the future | a public old transaction is not a fresh receipt |
| hash not spent before (one hash = one call = one resource) | replay and cross-resource reuse are refused |

A payment that has not reached finality yet does **not** burn the quote, so a buyer can retry
the same payment instead of paying twice (`peek`/`consume` in `src/meter.js`).

## How to run

Requires Node 20 or newer. No keys, no funds, no accounts: everything below runs on Stellar
**testnet**, where XLM comes from Friendbot for free.

```bash
npm install
npm test          # 19 tests, no network
npm run demo      # end to end on testnet: real accounts, real payment, real verification
```

`npm run demo` does this and prints it:

1. starts the meter on `127.0.0.1:8791` with a random-or-persisted merchant account;
2. requests `/v1/market/BTC` and prints the 402 terms with the quote memo;
3. sends **1.50 testnet XLM** with that memo and submits it to Horizon;
4. retries until the payment is two ledgers deep, then gets **200** with the data and the
   receipt (tx hash, ledger, confirmations, payer);
5. replays the same hash → **402 `receipt_already_spent`**;
6. pays 1.50 XLM against a 2.00 XLM quote → **402 `underpaid`**;
7. pays with the wrong memo → **402 `memo_mismatch`**.

To keep the same accounts across runs (so the README's addresses and hashes stay meaningful):

```bash
npm run accounts          # writes .keys/payer.secret, .keys/merchant.secret (0600, git-ignored)
npm run demo
```

Environment: `HORIZON_URL` (default `https://horizon-testnet.stellar.org`), `PORT`,
`PRICE_XLM`, `PREMIUM_XLM`, `QUOTE_TTL_MS`, `RECEIPT_TTL_MS`.

## Evidence from a real run (testnet)

Run of 2026-12-10 23:2x KST, unedited output of `npm run demo`:

```
402      stellar 1.00 native -> GAJD5UCZ6ECZ…  memo "3af819abb2e05a3a"
PAY      sent 1.50 XLM with memo "3af819abb2e05a3a" -> 42bc2fcce442ed0505ea10c1b477a1044932c758ceb6df9ccc4d182ed3f75c6c
WAIT     one ledger to close (finality)…
DATA     http 200 | BTC spot 1.3549 XLM | paid 1.5000000 XLM @ ledger 6177529 (2 conf)
REPLAY   same hash again -> http 402 "receipt_already_spent"
UNDERPAY 2.00 XLM asked, 1.50 sent -> http 402 "underpaid:1.5000000"
MEMO     payment memo "not-the-nonce" vs quote -> http 402 "memo_mismatch:not-the-nonce"
```

- payment: <https://stellar.expert/explorer/testnet/tx/42bc2fcce442ed0505ea10c1b477a1044932c758ceb6df9ccc4d182ed3f75c6c>
- merchant (payee): `GAJD5UCZ6ECZHOHIDRLU47OMROKV6BHLZK7VNNIQRYLW764D6AGLLO5P`
- payer: `GDDQ5H6WCAQ2OGP44R3KFM7RZVYH2Z3XO36I4HDR6M33RRWGQYB2DCET`

## Tests

`npm test` runs 19 cases with `node --test` and **no network**: the Horizon client is
injected. Every way a caller can lie about a payment has its own case — failed transaction,
memo mismatch, payee swap, wrong asset, underpayment by one stroop, one ledger of depth,
stale transaction, transaction timestamped in the future, unreadable timestamp, unknown
transaction vs Horizon outage (told apart), malformed hash (never reaches Horizon), quote
reuse, quote bound to another resource, header without a memo.

## Status — what is and is not finished

Finished and exercised on testnet: the 402 handshake, quote nonces, the on-chain verifier,
one-payment-one-call receipts, the retry-until-final behaviour, and the negative cases above.

Not finished, and not claimed:

- the quote and receipt stores are **in-process memory**; a restart forgets spent hashes.
  A single instance is correct; multi-instance needs a shared store (Redis/Postgres).
- the served market data is **illustrative** (deterministic per symbol), not a real feed.
- only `payment` operations in XLM (native) or one classic asset are supported; Soroban
  token transfers and contract calls are not verified yet.
- there is no facilitator endpoint yet: the buyer talks to the meter directly.

## Roadmap

1. A Soroban contract that meters calls and splits revenue (usage accounting on-chain, so a
   provider can prove how many calls were served).
2. `POST /facilitator/verify` and `/settle`, so any x402 client library can use this server
   without knowing Stellar.
3. Swap the in-memory stores for Redis with the same interface.
4. Price in USDC via a Reflector (SEP-40) oracle quote instead of XLM only.
5. A real data feed behind the meter.

## Layout

```
src/stellar-pay.js   amount/asset arithmetic and the Horizon verifier
src/meter.js         HTTP 402 server, quote store, receipt store, payment check
src/demo.js          end-to-end testnet demo (the output above)
scripts/make-accounts.js  create/persist the demo's testnet accounts
test/meter.test.js   19 offline tests
```

MIT licensed.
