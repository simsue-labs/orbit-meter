# Orbit Meter — pay-per-call data for agents, settled on Stellar

A market-data API that costs one small payment **per call**. The buyer asks; the meter answers
HTTP **402** with a price and a **memo nonce**; the buyer pays on Stellar carrying that memo;
the meter reads the chain and only then serves the data. Every call leaves a receipt that
anyone can re-check against Horizon — the dashboard below is built from nothing but those
receipts.

Built for **Stellar Hacks: Full Orbit** (2026). The Stellar rail of [MeterGate](https://github.com/simsue-labs/metergate).

**Live dashboard snapshot** (a real testnet run, published by GitHub Pages):
<https://simsue-labs.github.io/orbit-meter/>

## Who it is for

- **An API seller** (market data, model inference, an indexer, an RPC proxy) that wants to bill
  agents per call without building accounts, invoices or a billing pipeline. The meter is the
  whole billing system: 402, a quote, a verified receipt, a dashboard.
- **An agent operator** who needs to let an agent buy small things safely: `src/agent.js` is a
  budgeted client — per-call ceiling, budget, only assets it holds, cheapest acceptable price.
- **A buyer or auditor** who does not want to trust the seller's numbers: the receipts are
  payments, `npm run audit` re-reads them from Horizon, and the tally is also on chain in the
  receipt book.

## Why

An agent that calls an API a thousand times does not want a subscription, an invoice, or a
human. x402 (HTTP 402) is becoming the handshake for that, but on Stellar the payment itself
can carry the quote: the memo field is on-chain, 28 bytes, and free.

Three things follow, and they are the point of this repo:

1. **The receipt is the payment.** A payment for `/v1/market/BTC` carries that quote's nonce,
   so it cannot be presented for `/v1/deep/BTC`, cannot be paid twice, and is not a reusable
   hash. No receipt database is trusted — the chain is asked.
2. **One price, any dollar.** The quote is a *menu*: the same USD list price in XLM, USDC,
   EURC, or a test token. The buyer pays in the asset it holds, and the verifier pins code
   **and** issuer, so a token that merely calls itself USDC is refused. XLM's dollar price is
   read from **Reflector's on-chain SEP-40 oracle** (a read-only Soroban simulation, no key, no
   fee) with Coinbase spot as the second source and a static rate as the floor. `/health` says
   which source a quote came from (`oracle` / `feed` / `fallback`) and how old it is, so nobody
   has to guess whether a price was live.
3. **An agent can do the buying.** `src/agent.js` is a client with a budget: it reads the 402,
   drops any asset it does not hold or any price above its per-call ceiling, picks the cheapest
   of the rest by USD, pays, retries until the ledger closes, and reads the data. `npm run agent`
   runs it against the meter end to end.
4. **The tally lives on chain too.** `contracts/orbit-receipt` is a Soroban contract
   (`CDNT3F7X2U3RPPQC2VFTW3CBEJ7YVW7X6ILHZRY626D3T6ZZ7E6CUFEU` on testnet) where the merchant
   records each paid call: `record(payer, resource, amount, ledger)` behind `require_auth` of
   the merchant, keyed by ledger so the same payment cannot be counted twice. `total()`,
   `calls()` and `payers()` are readable by anyone — a contract, a dashboard, a buyer.
5. **The numbers are auditable.** Every served call is appended to `receipts.jsonl`; `/stats`
   and the dashboard are computed from it, and `npm run audit` re-reads every line from
   Horizon. A merchant can show a buyer (or a judge) the same numbers the page shows.

## How it works

```
buyer                                      meter (this repo)                 Stellar
  |  GET /v1/market/BTC ------------------------> |                             |
  |  <-- 402 { accepts: [0.2857143 XLM,           |                             |
  |             0.1000000 USDC:G…], memo: n }     |                             |
  |                                               |                             |
  |  payment 0.2857143 XLM (or 0.1 USDC), memo n -----------------------------> |
  |  <--------------------------------------------- tx hash, ledger L           |
  |                                               |                             |
  |  GET /v1/market/BTC  X-PAYMENT: {tx, memo, asset?} -> |  GET /transactions/{tx}
  |                                               |  GET /transactions/{tx}/operations
  |                                               |  GET /ledgers?order=desc    |
  |  <-- 200 {data, paid: {tx, ledger, asset}}    |                             |
  |                                               |  append receipt -> receipts.jsonl
```

The verifier (`src/stellar-pay.js`) accepts a payment only when **all** of these hold:

| check | why |
| --- | --- |
| transaction succeeded | a failed transaction moved nothing |
| memo equals the quote nonce | the payment must carry the quote it is paying |
| a `payment` operation to the payee | payee swap is refused |
| asset is an asset the quote offered, by code **and** issuer | a different token, however large, is not payment |
| amount ≥ the quoted amount for that asset, in stroops (7 dp, BigInt) | no float arithmetic, no rounding tricks |
| ≥ 2 ledgers deep | ~10 s of finality before the data is released |
| (the same terms also ride in a `PAYMENT-REQUIRED` header, and the settlement in `PAYMENT-RESPONSE`) | a client that speaks the x402 header style needs no body parsing |
| close time within 15 minutes and not in the future | a public old transaction is not a fresh receipt |
| hash not spent before (one hash = one call = one resource) | replay and cross-resource reuse are refused |

A payment that has not reached finality does **not** burn the quote, so a buyer can retry the
same payment instead of paying twice (`peek`/`consume` in `src/meter.js`).

A buyer may name the asset it paid in (`{"txHash","memo","asset":"TUSDC"}`). If it names
none, the whole menu is checked against the transaction's operations — the chain says which
asset was used, not the client.

## How to run

Requires Node 20 or newer. No keys, no funds: everything runs on Stellar **testnet**, where
XLM comes from Friendbot for free and the demo token is issued by the demo itself.

```bash
npm install
npm test              # 52 tests, no network
npm run accounts      # optional: keep payer/merchant keys in .keys/ (0600, git-ignored)
npm run assets        # optional: create the TUSDC issuer and fund the payer with 1,000 TUSDC
npm run demo          # end to end on testnet: two assets, real payments, real receipts
npm run serve         # keep the meter up on :8791 and browse the dashboard
npm run agent         # an agent with a $0.15/call budget buys one call, then refuses a dearer one
npm run dashboard     # write docs/index.html (a static snapshot: cards, per-asset split, hourly sparkline)
ONCHAIN_RECEIPTS=1 npm run demo   # also write each call into the Soroban receipt book
npm run audit         # re-read every receipt in receipts.jsonl from Horizon
```

`npm run demo` starts the meter on `127.0.0.1:8791` and prints:

1. a 402 offering the same USD price in **XLM and TUSDC**, both against one memo;
2. a real XLM payment for the XLM option → **200** with the data and the receipt;
3. replay of the same hash → **402 `receipt_already_spent`**;
4. a real TUSDC payment for a second quote → **200** in the second asset;
5. a payment carrying the wrong memo → **402 `memo_mismatch`**;
6. a payment one stroop short → **402 `underpaid`**;
7. `/stats`: paid calls, USD total, unique payers, and the split by asset.

While it runs, open <http://127.0.0.1:8791/> for the HTML dashboard and
<http://127.0.0.1:8791/stats> for the JSON.

`npm run agent` (its own meter on :8792) prints what a buyer does with a budget:

```
agent    GDDQ5H6W…  budget $0.15/call  holding XLM, TUSDC
BUY      /v1/market/BTC -> 200, paid 0.1 TUSDC
REFUSE   /v1/deep/BTC  -> no_acceptable_asset (price above the per-call ceiling)
QUOTE    /v1/market/ETH -> would pay 0.1 TUSDC (~$0.1000)
```

Environment: `HORIZON_URL` (default `https://horizon-testnet.stellar.org`), `PORT`,
`USD_PRICE`, `USD_PREMIUM`, `XLM_USD` (USD per XLM used for the quote), `DEMO_ISSUER`,
`RECEIPT_LOG`, `QUOTE_TTL_MS`, `RECEIPT_TTL_MS`, `USDC_ISSUER`, `EURC_ISSUER`.

## Evidence from a real run (testnet, 2026-12-11 00:36 KST)

```
rate     XLM $0.117902 (feed)
402      2 option(s): 0.8482268 XLM | 0.1000000 TUSDC  memo "…"
PAY      sent 0.8482268 XLM with memo -> a2eeeb99a0d47e3304aa9219984df66f4a34718cfec8b29db5e0f78f7bf554a3
DATA     http 200 | BTC spot 1.3549 XLM | paid 0.8482268 XLM @ ledger 6178658 (2 conf)
REPLAY   same hash again -> http 402 "receipt_already_spent"
PAY-2    sent 0.2500000 TUSDC with the same quote's memo -> 9ad81edc8800bb48c243239797d6363fbec644e78e2b08cbcefe81cbb397007e
DATA-2   http 200 | paid 0.2500000 TUSDC @ ledger 6178660
MEMO     payment memo "not-the-nonce" vs quote -> http 402 "memo_mismatch:not-the-nonce"
UNDERPAY asked 0.8482268 XLM, sent 0.8482267 -> http 402 "underpaid:0.8482267"

STATS    2 paid calls, $0.3500, 1 payer(s)
         XLM    1 call(s)  0.8482268  $0.1000
         TUSDC  1 call(s)  0.2500000  $0.2500
```

A spent hash is remembered across a restart (`spent.jsonl`), so the same payment cannot buy a
second call after a crash:

```
REPLAY-AFTER-RESTART /v1/market/BTC a81f6571077a… 402 receipt_already_spent
```

`npm run audit` on the receipt log those calls wrote:

```
OK       a2eeeb99a0d4… 0.8482268 XLM /v1/market/BTC
OK       9ad81edc8800… 0.2500000 TUSDC /v1/deep/BTC

2/2 receipts confirmed on https://horizon-testnet.stellar.org/
```

An earlier run at a static 0.35 USD/XLM (`1dd9785d…` ledger 6178598, `23452e4b…` ledger
6178600) is in the same log history.

On-chain references:

- XLM receipt: <https://stellar.expert/explorer/testnet/tx/a2eeeb99a0d47e3304aa9219984df66f4a34718cfec8b29db5e0f78f7bf554a3>
- TUSDC receipt: <https://stellar.expert/explorer/testnet/tx/9ad81edc8800bb48c243239797d6363fbec644e78e2b08cbcefe81cbb397007e>
- TUSDC issuance: <https://stellar.expert/explorer/testnet/tx/2ca623cc8901f487c381b00da69d8a48221187ee3300ffab4c24575418a3c777>
- merchant (payee): `GAJD5UCZ6ECZHOHIDRLU47OMROKV6BHLZK7VNNIQRYLW764D6AGLLO5P`
- payer: `GDDQ5H6WCAQ2OGP44R3KFM7RZVYH2Z3XO36I4HDR6M33RRWGQYB2DCET`
- TUSDC issuer: `GCKOMCBS7K6XXUWJVQSBL57D3X3755KSIYQN4XEW6UYAVODCOUQJEI6H`

## The on-chain receipt book

`contracts/orbit-receipt` is Rust/Soroban. It holds one number per resource and one marker per
(payer, resource) pair, so a merchant can answer "how much did this endpoint sell, to how many
paying addresses" without trusting its own database.

```bash
# build (needs Rust; the SDK insists on the stellar-cli build path)
rustup target add wasm32v1-none
cd contracts/orbit-receipt
STELLAR_CLI_VERSION=30.0.0 cargo build --release --target wasm32v1-none

# deploy + write one receipt + read it back (testnet, uses .keys/merchant.secret)
cd ../..
node scripts/deploy-receipt-contract.js <path to orbit_receipt.wasm>
```

Deployed on testnet:

- contract `CDNT3F7X2U3RPPQC2VFTW3CBEJ7YVW7X6ILHZRY626D3T6ZZ7E6CUFEU`
- create: <https://stellar.expert/explorer/testnet/tx/f9c102887c3e3e33d8dad5d93d4bf898197eb73524ce2876908f76af07fb98ba>
- `init`: <https://stellar.expert/explorer/testnet/tx/cce5160ff8de88c3452de469820601058e3b45c552bef39addcb4be0c689f097>
- first `record`: <https://stellar.expert/explorer/testnet/tx/dbc1948d886a0ca1d701d37f43d5b1bbfad634ad348c94d2883fa77534963acf>
- a later `record` written by the meter itself during `ONCHAIN_RECEIPTS=1 npm run demo`:
  <https://stellar.expert/explorer/testnet/tx/c0ded29d42fdf960bc24c598a531d4ae718adb97be39a58409e1d393f527fd31>
  (read back: `total("market_BTC") = 8469387` stroops, which is the payment that call was served for)

The rules are checked against the live contract, not a mock (`node scripts/verify-contract.js`):

```
contract CDNT3F7X2U3RPPQC2VFTW3CBEJ7YVW7X6ILHZRY626D3T6ZZ7E6CUFEU
PASS     record is accepted and moves the total by exactly the amount — 200 -> 300 (tx 1e6124d86377…)
PASS     the same ledger cannot be counted twice — HostError: Error(Contract, #1)
PASS     a zero amount is refused — HostError: Error(Contract, #2)
PASS     another account cannot record on this book — tx 650c138d8d7f… FAILED
4 passed, 0 failed
```

Two things that script taught us, and that a mock would have hidden: Soroban simulation runs in
*recording* mode, where a missing signature is recorded rather than rejected, so the auth rule
only fails on submission; and a contract-level error surfaces in simulation as
`Error(Contract, #n)`, which is why the error codes are part of the contract's API.

What the contract does **not** do: it does not verify the payment. The meter verifies against
Horizon first and then records; `require_auth` keeps the book writable only by the merchant, and
`npm run audit` re-checks every recorded transaction against the chain.

## Tests

`npm test` runs 52 cases with `node --test` and **no network**; the Horizon client and the
price feed are injected. Every way a caller can lie about a payment has its own case — failed transaction,
memo mismatch, payee swap, wrong asset (now reported as `asset_not_quoted`), underpayment by
one stroop, one ledger of depth, stale transaction, transaction timestamped in the future,
unreadable timestamp, unknown transaction vs Horizon outage, malformed hash, quote reuse,
quote bound to another resource, header without a memo — plus the menu: a quote offering two
assets, an asset named that the quote does not offer, a buyer that names none, USD→asset
rounding (never undercharges), the receipt log surviving a reload, HTML escaping in the
dashboard, and the rate desk (live rate wins, a failed feed keeps the labelled fallback, the
cache only refreshes when stale), and an adversarial block: an over-long memo, a garbage
payment header, a query string that tries to move the price, a resource that is not ours, and an
amount beyond 2^53 (compared as an integer, never a float).

- **One-page pitch** (who pays, unit economics, what is unproven): [PITCH.md](PITCH.md)

## How this maps to the judging

| Criterion | Where to look |
| --- | --- |
| Working product (30) | a published snapshot of the dashboard is in `docs/index.html` · `npm test` 35/35 · `npm run demo` prints real testnet payments in two assets · `npm run audit` confirms 2/2 from Horizon |
| Innovation (25) | the memo nonce binding a payment to its quote; a multi-asset quote menu with issuer pinning; a receipt log that is re-derived from the chain. The standard x402 `exact` scheme on Stellar covers Soroban SEP-41 tokens only — this covers classic assets |
| Market fit (25) | an API seller bills agents per call without a subscription, and can prove its own revenue to a buyer or an auditor |
| Code quality (20) | one dependency, injected boundaries (Horizon, price feed), one test per refusal reason, `AGENTS.md` for the next developer |

Honest note on timing: the x402 meter and its verifier were built before the submission
window opened. What was added to the repo during the hackathon is listed in the commit
history with dates; nothing here is backdated.

## Layout

```
src/stellar-pay.js     amounts, asset matching, the Horizon verifier
src/assets.js          issuer-pinned asset registry, USD desk, stroop arithmetic
src/rates.js           USD rates: on-chain oracle, then public feed, then a labelled fallback
src/reflector.js       reads XLM/USD from Reflector's SEP-40 contract by simulation
src/receipt-book.js    writes each served call into the on-chain receipt book
contracts/orbit-receipt/  Rust/Soroban receipt book (the public tally)
src/meter.js           HTTP 402 server, quote menu, receipt store, /stats, dashboard
src/receipts.js        append-only JSONL receipt log + aggregates
src/dashboard.js       the HTML page (no framework, no build step)
src/agent.js           the buyer: budget, asset choice, pay, retry
src/agent-demo.js      an agent buying from the meter on testnet
src/demo.js            end-to-end testnet demo
AGENTS.md              how to run it and where the seams are (for the next developer)
scripts/make-accounts.js     create/persist the demo's testnet accounts
scripts/setup-demo-assets.js create the TUSDC issuer, trustlines, and float
scripts/serve.js       run the meter as a merchant would (dashboard + /stats + /v1)
scripts/audit.js       re-read every receipt from Horizon
scripts/verify-contract.js  check the receipt book's rules against the live contract
test/                  52 offline tests
```

## What was built during the submission window

Full Orbit scores only work done between 2026-12-14 16:00 UTC and 2026-12-29 20:00 UTC, so this
section is filled in as commits land in that window; the commit dates are the record. Everything
before it (the 402 meter, the verifier, the multi-asset menu, the dashboard and audit, the
Reflector price, the receipt book, the buyer agent) was built ahead of the window and is labelled
as such rather than backdated.

| Date (UTC) | Commit | What it added |
| --- | --- | --- |
| _(window opens)_ | — | — |

## Status — what is and is not finished

Finished and exercised on testnet: the 402 handshake, the quote menu in two assets, quote
nonces, the on-chain verifier with issuer pinning, one-payment-one-call receipts, the
retry-until-final behaviour, the receipt log, `/stats`, the HTML dashboard, `npm run audit`,
and the negative cases above.

Not finished, and not claimed:

- the **quote** store is in-process memory: quotes are short-lived (5 minutes) and losing them
  costs a buyer one extra request, not money. The **spent-hash** store can persist to a file
  (`SPENT_LOG=spent.jsonl`, the default in `serve`/`demo`), so a restart cannot let the same
  payment buy a second call; multi-instance still needs a shared store (Redis/Postgres).
- the served market data is **illustrative** (deterministic per symbol), not a real feed.
- the second asset is a **test token the demo issues itself** (TUSDC). Circle's USDC/EURC are
  in the registry and settle through the same code path when `USDC_ISSUER`/`EURC_ISSUER` are
  set, but the demo does not hold real testnet USDC (there is no faucet for it).
- only classic `payment` operations are verified; Soroban token transfers and contract calls
  are not.
- there is no facilitator endpoint yet: the buyer talks to the meter directly.
- the on-chain book records what the meter tells it; it is not a light client of the payments.
- the oracle read is a single contract call on the testnet feed; there is no caching of the
  oracle value beyond the 60 s desk cache and no check against a second oracle.
- prices other than XLM (USDC, EURC, TUSDC) are treated as dollars at par, which is right for
  a stablecoin to within the peg and wrong for EURC on a big move.

## Roadmap

1. `POST /facilitator/verify` and `/settle`, so any x402 client library can use this server
   without knowing Stellar.
2. Cross-check the Reflector quote against a second oracle (RedStone/Pyth) and refuse to quote
   when they disagree by more than a threshold.
3. A Soroban contract that meters calls and splits revenue, so usage accounting is on-chain.
4. Swap the in-memory stores for Redis with the same interface.
5. A real data feed behind the meter.

MIT licensed.
