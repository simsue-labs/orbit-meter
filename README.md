# Orbit Meter — pay-per-call data for agents, settled on Stellar

A market-data API that costs one small payment **per call**. The buyer asks; the meter answers
HTTP **402** with a price and a **memo nonce**; the buyer pays on Stellar carrying that memo;
the meter reads the chain and only then serves the data. Every call leaves a receipt that
anyone can re-check against Horizon — the dashboard below is built from nothing but those
receipts.

Built for **Stellar Hacks: Full Orbit** (2026). The Stellar rail of [MeterGate](https://github.com/simsue-labs/metergate).

**Live dashboard snapshot** (a real testnet run, published by GitHub Pages):
<https://simsue-labs.github.io/orbit-meter/>

**Live network tracker** — every merchant's receipts, indexed from chain events only:
<https://simsue-labs.github.io/orbit-meter/network.html>

**Demo (2:28, captioned, English voiceover)** — who pays, the paid call, the three refusals,
finality, the dashboard, the tracker, one payment on StellarExpert, the one-file shop and the
three commands that reproduce it: [`demo/orbit-meter-demo-w4.mp4`](demo/orbit-meter-demo-w4.mp4)
(also at <https://github.com/simsue-labs/orbit-meter/releases/download/demo-w4/orbit-meter-demo-w4.mp4>).
Every screenshot in it is the public page; every number is from the testnet run below. The
video is rebuilt from stills and a script by `demo/build_video.py` (no screen recording), so
it can be regenerated after any change.

**In a hurry?** [`JUDGES.md`](JUDGES.md) maps each of the four judging questions to the file,
command or transaction hash that answers it. [`WHY_QUOTES.md`](WHY_QUOTES.md) is the one-page
comparison: what the plain x402 flow leaves to the seller, and what a committed price fixes.

### Verify it in about 60 seconds, from a clean clone

```bash
git clone https://github.com/simsue-labs/orbit-meter && cd orbit-meter && npm ci
npm test                 # 141 tests, no network, no keys
npm run audit            # 27/27 receipts re-read from Horizon (the log ships with the repo)
npm run quote:anchor     # commits a price, refuses a one-stroop-short payment, books the exact one
```

The first two need nothing but Node. The third writes to Stellar, so it needs a funded merchant
key: `npm run accounts` creates `.keys/merchant.secret` from the faucet first, then
`npm run quote:anchor` deploys a v3 book and runs the five outcomes (about a minute on testnet).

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
   fee) and **cross-checked against Coinbase spot** on every refresh: if the two disagree by
   more than 10%, the quote uses the lower of them (more of the asset is charged, never less),
   and `/health` reports both numbers with `disputed: true`. A static rate is the floor.
   Live reading (2026-12-11): oracle `0.119340`, spot `0.119219`, spread `0.102%` → agreeing.
   `/health` says
   which source a quote came from (`oracle` / `feed` / `fallback`) and how old it is, so nobody
   has to guess whether a price was live.
3. **An agent can do the buying.** `src/agent.js` is a client with a budget: it reads the 402,
   drops any asset it does not hold or any price above its per-call ceiling, picks the cheapest
   of the rest by USD, pays, retries until the ledger closes, and reads the data. `npm run agent`
   runs it against the meter end to end.
4. **The tally lives on chain too (and now the prices).** `contracts/orbit-receipt` is a Soroban contract
   (`CDBYJXSY6YEJLCIOW7Z43EHGPZL6TEU2NIBQ3A254UNMV33PELDPO4DG` on testnet) where the merchant
   records each paid call: `record(payer, resource, asset, amount, ledger)` behind
   `require_auth` of the merchant, keyed by ledger so the same payment cannot be counted twice,
   and with totals kept per `(resource, asset)`. Each record also emits an `orbit`/`receipt`
   event, which is what the public network tracker reads. `total(resource, asset)`, `calls()`,
   `payers()` and `resources()` are readable by anyone — a contract, a dashboard, a buyer.
   **Version 3 puts the price on chain before the money moves**
   (`CBTI2CBP2O4RJMXMOXNI63SQF2SBZUMGYB65QUMCQNZR7U7WS5MOQWB5`): `open_quote(nonce, resource,
   asset, amount, expires_at)` is written before the 402 goes out, `quote(nonce)` and
   `quote_state(nonce)` read it back, and `settle_quote(...)` books the call **only if the
   payment matches the open quote exactly**, then burns it. Live run (2026-12-11, testnet):
   open `bf4a5589d6e3a27a996286106f4d7d47c87be855c76756eafd4d11edc1582e84` → `quote_state`
   `open`, amount `10000000` → a settle one stroop short is **refused** (contract error 7,
   `QuoteMismatch`) → the exact settle
   `1829dd627f6c6335bdadd59bbb11e266d08b1d9faaed2dbdb511f4e2b6d0c606` books `calls 1, total
   10000000` → settling the same quote again is refused (error 8, `QuoteAlreadyPaid`). A
   merchant therefore cannot take a cheaper payment and book it as the quoted price, and a
   buyer does not have to trust the server to remember what it quoted.
   A 47-second addendum to the walkthrough covers just this part, built from the real output:
   `demo/orbit-meter-v3-addendum.mp4` (`python3 demo/build_addendum.py` rebuilds it).
   `npm run demo:v3` (i.e. `ONCHAIN_QUOTES=1 npm run demo`) runs the whole walkthrough this way: every 402's price is
   committed before it is sent, and both paid calls are booked by `settle_quote` — XLM settle
   `73766fe1d3bd2f4ced845ccf368fe3e71b04387882f70b7434daba2df50be2f3` (ledger 6180980),
   TUSDC settle `54b217c9156864575c77bf5c13e166250547e865ec7464062f9794e9a4a87a99`
   (ledger 6180989), with the replay, memo-mismatch and underpay refusals after them.
   Every 402 commits a price, including the ones a buyer declines — that is why the public
   tracker shows far more committed prices than settled ones (98 vs 9 at 2026-12-11 04:45 KST; the page is live and moves with each run). The gap is
   the honest shape of a pay-per-call funnel, not a bug: an offer that was never paid is still an
   offer, and it expires on its own.
5. **The numbers are auditable.** Every served call is appended to `receipts.jsonl`; `/stats`
   and the dashboard are computed from it, and `npm run audit` re-reads every line from
   Horizon. A merchant can show a buyer (or a judge) the same numbers the page shows.
   A price is a fact about the book that opened it: `npm run books:cross` deploys a second v3
   book with a different merchant key, opens a quote in the first, and shows the second answering
   `unknown` and refusing to settle it (contract error 4, `QuoteUnknown`; book B's totals stay 0).
   To check one call end to end — payment, committed price, quote state, settle transaction —
   `npm run quotes -- --memo <nonce>` (or `-- --all` for every receipt that has one) prints all four and exits non-zero if they disagree.
6. **The shop needs no Stellar code.** A settle can name a `webhookUrl`; the facilitator posts
   `call.settled` to it signed with HMAC-SHA256 over `t=<unix>.<body>` and retried with
   exponential backoff, and the response says how many attempts it took
   (`src/webhook.js`, `test/webhook.test.js`). `examples/webhook-shop/` is the other half — a
   process with no SDK and no key that checks the signature, refuses a tampered body, and
   grants each transaction exactly once. Run it: `node examples/webhook-shop/run.js`.
   A delivery can be made durable: `src/webhook-queue.js` writes the receipt to
   `webhooks/queue.jsonl` before trying, and `npm run webhooks:flush` re-delivers whatever a shop
   has not confirmed (an interrupted flush is safe — unfinished lines stay pending).

### Unit economics, measured from our own transactions

Not estimates — the fees Horizon charged for the calls in `receipts.jsonl`:

| What | Fee charged | In USD at XLM $0.119 |
| --- | --- | --- |
| The buyer's payment (`031463fb…`, `5526f40c…`) | **100 stroops** (0.0000100 XLM) | $0.0000012 |
| Settling a call into the book (`73766fe1…`, `54b217c9…`) | 44,118 / 43,094 stroops (≈0.0044 XLM) | ≈ $0.00052 |
| The first settle into a fresh book (`1829dd62…`) | 224,736 stroops (0.0225 XLM) | ≈ $0.0027 |

So a $0.10 call costs about **half a thousandth of a dollar** to bill and prove, and the quote
itself costs nothing extra: the nonce rides in the memo the payment already has. A thousand calls
is roughly 4.4 XLM (≈ $0.52) of settlement fees. The first write into a contract pays for its
storage footprint, which is why a merchant should keep one book rather than one per item.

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
npm test              # 87 tests, no network
npm run accounts      # optional: keep payer/merchant keys in .keys/ (0600, git-ignored)
npm run assets        # optional: create the TUSDC issuer and fund the payer with 1,000 TUSDC
npm run demo          # end to end on testnet: two assets, real payments, real receipts
npm run serve         # keep the meter up on :8791 and browse the dashboard
npm run agent         # an agent with a $0.15/call budget buys one call, then refuses a dearer one
npm run facilitator   # live testnet proof of verify + settle for two different merchants
npm run example:merchant  # a shop with no Stellar code sells one call through the facilitator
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

## Evidence from the newest run (testnet, 2026-12-11 04:37 KST, `npm run demo:v3`)

This is the committed-price path: each 402 writes its price to Stellar first, and the paid
call is booked by `settle_quote` (the payments and settles are two `stellar.expert` links away).

```
402      2 option(s): 0.8395286 XLM | 0.1000000 TUSDC  memo "6f449c08a95cee6f"
PAY      sent 0.8395286 XLM with memo "6f449c08a95cee6f" -> 396dbd19b29a77fc…
[quote-book] settle 6f449c08a95cee6f_native tx d431a33f6c83beaa…
DATA     http 200 | BTC $47371.13 USD (coinbase-spot) | paid 0.8395286 XLM @ ledger 6181544 (3 conf)
REPLAY   same hash again -> http 402 "receipt_already_spent"
PAY-2    sent 0.2500000 TUSDC with the same quote's memo -> 6a3b3f428ba9356a…
[quote-book] settle 6e9965be3a38194b_tusdc tx b03fc634cea4c5c7…
DATA-2   http 200 | paid 0.2500000 TUSDC @ ledger 6181553
MEMO     payment memo "not-the-nonce" vs quote -> http 402 "memo_mismatch:not-the-nonce"
UNDERPAY asked 0.8395286 XLM, sent 0.8395285 -> http 402 "underpaid:0.8395285"
STATS    25 paid calls, $4.1500, 1 payer(s)
```

`npm run quotes -- --all` then re-reads every quote-linked call: **8/8 OK**. `npm run audit`
re-reads every receipt: **27/27 confirmed**. The transcript below is the same walkthrough from
before v3, kept because it is what the 2:28 video shows.

## Evidence from the earlier run (testnet, 2026-12-11 00:36 KST)

> The `DATA` line below is from the run before the market feed was wired in (it says
> `spot … XLM`); the same command now prints the live quote instead — see
> "The numbers we sell are real" at the end of this file.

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

The same command on 2026-12-11 02:53 KST, with the live feed wired in (this is the run the demo
video shows):

```
402      2 option(s): 0.8401153 XLM | 0.1000000 TUSDC  memo "72c7604228f528b0"
PAY      sent 0.8401153 XLM with memo "72c7604228f528b0" -> ffe99c3689c7b26c…
WAIT     one ledger to close (finality)…
DATA     http 200 | BTC $47550.56 USD (coinbase-spot) | paid 0.8401153 XLM @ ledger 6180316 (2 conf)
REPLAY   same hash again -> http 402 "receipt_already_spent"
DATA-2   http 200 | paid 0.2500000 TUSDC @ ledger 6180318
MEMO     payment memo "not-the-nonce" vs quote -> http 402 "memo_mismatch:not-the-nonce"
UNDERPAY asked 0.8401153 XLM, sent 0.8401152 -> http 402 "underpaid:0.8401152"

STATS    15 paid calls, $2.5500, 1 payer(s)
```

Every receipt in this run was re-read from Horizon (2026-12-11 03:10 KST), so the table on the
dashboard is not taken on trust. `receipts.jsonl` ships with the repo (27 public testnet
transactions), so a fresh clone can run `npm run audit` and get **27/27 confirmed** before running
anything else — no key, no demo, no account.

XLM payment: <https://stellar.expert/explorer/testnet/tx/ffe99c3689c7b26cd415c95dc0e200fa062b1af725cf739dfbc479cd38496b60>
(ledger 6180316) · TUSDC payment: <https://stellar.expert/explorer/testnet/tx/9da4fd5cb3d5eac6123713f97ad37d24e5211c837446b083fc2e80c48a51f016>
(ledger 6180318).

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

Re-verified against the deployed contract on 2026-12-11 03:14 KST — `npm run verify:contract`,
**4/4**: a record moves the total by exactly its amount (`c15a7680…`), the same ledger cannot be
counted twice (`Error(Contract, #1)`), a zero amount is refused (#2), and another account's
record attempt fails on `require_auth` (`dea3eebb…`, FAILED).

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

Deployed on testnet (version 2, the one the tracker and the meter use):

- contract `CDBYJXSY6YEJLCIOW7Z43EHGPZL6TEU2NIBQ3A254UNMV33PELDPO4DG`
- upload: <https://stellar.expert/explorer/testnet/tx/657b33c65a2a98c1e68637237cbdf23d82127c20a2c2aac40b03157af8e0996f>
- create: <https://stellar.expert/explorer/testnet/tx/bd2ac9b7a688cfad7c1a26b50eaa37b408ad11b10e362b7615bede02669ddb26>
- `init`: <https://stellar.expert/explorer/testnet/tx/169f50627ddc702710a8489f9dfd74d79ab5ef8ce5618c0d9695dfb4da99442a>
- first `record`: <https://stellar.expert/explorer/testnet/tx/9a752ffb7adeabf67733c55054668ceb1962490d752da2aa5e65166346fcd6b2>
- a `record` written by the meter itself during `ONCHAIN_RECEIPTS=1 npm run demo`
  (XLM, resource `/v1/market/BTC`): <https://stellar.expert/explorer/testnet/tx/90addb40e57aaba4815194e7c08c31de02a5dc15e190a08a4281b169064ba015>
- a `record` for a TUSDC call: <https://stellar.expert/explorer/testnet/tx/0c83f24e9745ca79b24f772407cf67748e24894eb318387637686c4a77a286ad>
- a second, independent merchant's book: `CASGGFKEN56Q2IV2QRDKDI4IUVLLDDQZJEOSMVIQWOM4IU6FSI57ECP3`
  (create `616bb781d11610adc40f5ff10fa3096dcfb51a8a5ff7d9831df4462d740af3e2`,
  init `eed9bc11082cd074683edc2645186562e76d9c4ca3557b548636d5ee5bb51c49`)

Version 1 (`CDNT3F7X2U3RPPQC2VFTW3CBEJ7YVW7X6ILHZRY626D3T6ZZ7E6CUFEU`) is still on chain and
still holds its receipts; version 2 is the one that emits events and keeps totals per asset,
so it is what the tracker and the meter write to. Version 1's transactions stay on chain and
are still readable; nothing was moved or deleted.

The rules are checked against the live contract, not a mock (`node scripts/verify-contract.js`):

```
contract CDBYJXSY6YEJLCIOW7Z43EHGPZL6TEU2NIBQ3A254UNMV33PELDPO4DG
PASS     record is accepted and moves the total by exactly the amount — 0 -> 100 (tx 2ed485b391ba…)
PASS     the same ledger cannot be counted twice — HostError: Error(Contract, #1)
PASS     a zero amount is refused — HostError: Error(Contract, #2)
PASS     another account cannot record on this book — tx c833f2018d7e… FAILED
4 passed, 0 failed
```

Two things that script taught us, and that a mock would have hidden: Soroban simulation runs in
*recording* mode, where a missing signature is recorded rather than rejected, so the auth rule
only fails on submission; and a contract-level error surfaces in simulation as
`Error(Contract, #n)`, which is why the error codes are part of the contract's API.

What the contract does **not** do: it does not verify the payment. The meter verifies against
Horizon first and then records; `require_auth` keeps the book writable only by the merchant, and
`npm run audit` re-checks every recorded transaction against the chain.

## The network tracker — the part no single merchant can build

The Full Orbit ideas page lists the gap directly: *"agent payments dashboard — there is no public
tracker that indexes Stellar's x402 / MPP payments yet."* A tracker that reads one merchant's own
log is not that; it trusts the merchant. This one reads **events from the chain**:

- every `record` on a receipt book publishes an `orbit` / `receipt` event carrying
  `(resource, asset, payer, amount, ledger)` (`contracts/orbit-receipt`, `#[contractevent]`);
- `npm run network` scans those events for the merchants listed in `merchants.json` (or
  `NETWORK_CONTRACTS`) and writes `data/network.json` plus `docs/network.html`;
- nothing needs a key, a fee or an account to read, and a merchant joins by being listed — it
  does not have to run any code from this repo.

```bash
npm run network           # scan the event log, write data/network.json + docs/network.html
npm run merchant:b        # deploy a second, independent receipt book and book sales in it
```

What it shows after a real run (2026-12-11, testnet, 12 paid calls, **two merchants that share
nothing but the contract**):

```
2 merchant(s) · 12 paid call(s) · 2 distinct payer(s)
  volume native: 29453885 base units      (2.9453885 XLM)
  volume usdc:   1050000 base units       (0.105 USDC)
  volume TUSDC:  2500000 base units       (0.25 TUSDC)
  Orbit Meter (testnet) — 9 calls, 2 payers, 5 resources
  Chart Shop (testnet) — 3 calls, 1 payer, 2 resources
```

Volume is reported **per asset** (the contract keeps totals per `(resource, asset)`) because
adding XLM to USDC would be a lie. Duplicate events — the same page scanned twice, or two
overlapping windows — cannot double-count: a paid call is keyed by `(contract, resource, ledger)`,
the same rule the contract itself enforces with `AlreadyRecorded`.

The page is served by the meter too (`GET /network` returns the snapshot JSON) so a merchant can
host its own merchant dashboard and the network view from one process; `docs/network.html` is the
published snapshot.

## The facilitator — verification as a service

A merchant that wants to sell per call should not have to re-implement Stellar verification. This
server exposes it as two endpoints, the same shape an x402 client already knows:

```
GET  /facilitator/supported   -> the schemes and network this facilitator speaks
POST /facilitator/quote       -> { accepts, quoteId, expiresAt }      (a 402 body to hand out)
POST /facilitator/verify      -> { isValid, payer, receipt }        (does not spend the payment)
POST /facilitator/settle      -> { success, transaction, receipt }  (spends it, exactly once)
```

**Verify and settle are deliberately different.** Verify is repeatable: a buyer whose response was
lost can ask again, and a merchant can check a payment before doing any work. Settle is the one
that consumes — the hash goes into the shared spent-book, so the same payment cannot buy two calls,
at this merchant or at any other merchant using the same facilitator.

Two modes, same endpoints:
- **quote-bound** — the memo is one this meter issued, so the amount comes from *our* quote, not
  from the caller. A caller cannot under-price its own invoice (a request that tried
  `maxAmountRequired: 0.0000001` against a `0.2857143 XLM` quote settled against the quote's price).
- **stateless** — a merchant that runs its own quoting passes its own `payTo`, asset, amount,
  resource and memo. The chain is still the judge; the facilitator only reads it and keeps the
  replay book. This is what makes it useful to someone else's shop.

Live proof, one run on testnet (`npm run facilitator`, 2026-12-11 02:37 KST):

```
SUPPORTED stellar on Test SDF Network ; September 2015
402      0.2857143 native -> GAJD5UCZ…  memo af6d8a2ae87bc614
VERIFY   isValid=true payer GDDQ5H6W…
SETTLE   success=true 2a177057af157a34… ledger 6179932
REPLAY   success=false (receipt_already_spent)
EXTERNAL isValid=true success=true 0f6194f3600f8eab…
         resource https://chart-shop.example/chart/ETH amount 0.5000000 XLM
QUOTE    0.1428572 native for $0.05  memo e4e0719478b17d82  expires 2026-12-10T17:37:33.514Z
QUOTED   success=true 62bf6fb41285b099… amount 0.1428572 XLM
```

`POST /facilitator/quote` is the third way in: a merchant that does not want to price its own
item sends `{ resource, usd, payTo }` and gets back the exact 402 body to hand out — the menu is
priced from the same live rate desk, and the memo behind it is one this facilitator issued, so
the price cannot be argued with later.

- quote-bound settlement: <https://stellar.expert/explorer/testnet/tx/2a177057af157a344eecda825f4d24c799ec3e136fc8f2a49cfff4a43f3ecb23>
- stateless settlement for another merchant's resource: <https://stellar.expert/explorer/testnet/tx/0f6194f3600f8eab7d0bbad0206a996b0a033c369cfc7d9888de3d83baea520e>
  (an earlier run: <https://stellar.expert/explorer/testnet/tx/28de55fa07ac6fec209b86fb4cb7badf2381cb1af8c1f41b79debf5a62854914>)
- settlement of a quote the facilitator priced ($0.05 → 0.1428572 XLM): <https://stellar.expert/explorer/testnet/tx/62bf6fb41285b099dd69f527a17ad0ab34e82b1ac8a143c2df61599c352f13a3>
Nothing here custodies funds: on Stellar the payer broadcasts the payment, so "settle" means
"verify the chain, then mark this payment spent". The facilitator never holds a key.

### What a facilitator is actually for: a shop with no Stellar code

`examples/merchant-without-horizon/` is a merchant that holds no key, no Horizon client and no
stellar-sdk. It issues its own memo, quotes its own price, and asks the facilitator to settle;
only then does it serve. Everything about the chain is the facilitator's answer.

```
402      0.1000000 native -> GAJD5UCZ…  memo c9af5343800863fb
PAY      e24153fb1290a2a6…
[shop] settle refused: not_enough_confirmations:1/2 (retryable)
[shop] settled e24153fb1290… -> serving /chart/BTC
SERVE    http 200 BTC 64250.5 paid 0.1000000 XLM
REPLAY   http 402 receipt_already_spent
```

- settlement: <https://stellar.expert/explorer/testnet/tx/e24153fb1290a2a60c4b90c2c00af6113c48d99357bcb2b60be1df6cacde6280>

The first attempt shows the finality rule doing its job: one ledger deep is refused as retryable,
the buyer waits, and the same payment then settles — never served early, never burned.

### A shop that is one HTML file: the facilitator over CORS

`examples/static-shop/` is the extreme version of the same idea. The shop is a single HTML file on
static hosting — no backend, no build, no secret it could keep. Because the page and the facilitator
are different origins, every call it makes is cross-origin, so the facilitator answers the browser's
preflight and returns `access-control-allow-origin` (a merchant can narrow it to its own origin, or
turn it off). The page buys an item like this: ask for a quote, pay the memo with any wallet, press
verify as often as it likes, settle once.

Real run, `npm run example:static-shop` (testnet, 2026-12-11 02:50 KST) — the headless twin of the page,
including the preflight it must survive:

```
facilitator  http://127.0.0.1:8797
page         http://127.0.0.1:8798   (static hosting; no shop server)
PREFLIGHT  http 204  allow-origin *
QUOTE      0.1428572 native  memo 1579b94dac8aca6d  (cors *)
PAY        b194440229a16ac1…
VERIFY 1   valid=true  payer GDDQ5H6W… ledger 6180169
VERIFY 2   valid=true  (checking did not spend it)
SETTLE     success=true  0.1428572 XLM ledger 6180169
SETTLE ×2  success=false  receipt_already_spent
```

- settlement of an item bought by a page with no server: <https://stellar.expert/explorer/testnet/tx/b194440229a16ac1a68f6575a5b5b1e567ddab977806d80af3a6b11535f5e547>

What is honest about this one: the paid body is embedded in the HTML, so the page demonstrates a
*checkout* without a server, not confidentiality — a file that ships its content cannot hide it. The
money path is real (quote, memo binding, chain check, one settlement), and a shop that must keep its
goods secret serves them from something that can check the receipt, which is what
`examples/merchant-without-horizon/` is.

## Tests

`npm test` runs 141 cases with `node --test` and **no network**; the Horizon client and the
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
| Working product (30) | a published snapshot of the dashboard is in `docs/index.html` and of the network tracker in `docs/network.html` · `npm test` 141/141 · `npm run demo` prints real testnet payments in two assets · `npm run facilitator` settles two live payments through `POST /facilitator/settle` and is refused on replay · `npm run example:static-shop` buys an item from a serverless page over CORS and is refused the second settlement · `npm run serve` answers a paid call with live Coinbase spot data labelled with its source and age · `npm run audit` confirms 27/27 from Horizon · `npm run verify:contract` 4/4 against the live **v3** contract (`e81e2d84…`, duplicate/zero/foreign-writer all refused) · `npm run network` indexes 6 paid calls across two independent merchants plus 98 committed prices (9 settled) |
| Innovation (25) | the memo nonce binding a payment to its quote; **a price committed on chain before the 402 goes out** (`open_quote`), settled only on an exact match and burned afterwards (`settle_quote`), with a quote being a fact about one book (contract error 4 across books); a multi-asset quote menu with issuer pinning; a receipt log that is re-derived from the chain; a **facilitator** that splits repeatable `verify` from once-only `settle` over a shared spent-book; **a signed webhook with a durable queue** so a shop with no Stellar code can receive a settlement it will not lose; and a **network tracker built from contract events**, now counting committed prices and the conversion between them, so the volumes of unrelated merchants can be read without trusting any of them. The standard x402 `exact` scheme on Stellar covers Soroban SEP-41 tokens only — this covers classic assets |
| Market fit (25) | an API seller bills agents per call without a subscription, and can prove its own revenue to a buyer or an auditor; a merchant that does not want to run Horizon logic can verify and settle through this facilitator; a market observer (or a judge of this hackathon) gets the whole ecosystem's x402 volume from one page |
| Code quality (20) | one dependency, injected boundaries (Horizon, price feed), one test per refusal reason, `AGENTS.md` for the next developer |

Honest note on timing: the x402 meter and its verifier were built before the submission
window opened. What was added to the repo during the hackathon is listed in the commit
history with dates; nothing here is backdated.

## Layout

```
src/stellar-pay.js     amounts, asset matching, the Horizon verifier
src/assets.js          issuer-pinned asset registry, USD desk, stroop arithmetic
src/rates.js           USD rates: on-chain oracle, then public feed, then a labelled fallback
src/market.js          the paid resource's data: public spot stats, cached, labelled, never invented
src/reflector.js       reads XLM/USD from Reflector's SEP-40 contract by simulation
src/receipt-book.js    writes each served call into the on-chain receipt book (per asset)
src/quote-registry.js  where a price lives until it is paid: a local book, and the Soroban book
src/webhook.js         signs and retries the "call settled" POST a shop needs
src/webhook-queue.js   keeps an undelivered receipt in a file across a restart
src/network-index.js   decodes orbit/receipt and orbit/quote_* events and aggregates the network
src/network-page.js    the network tracker page (built from the index, no framework)
contracts/orbit-receipt/  Rust/Soroban receipt book (the public tally)
src/meter.js           HTTP 402 server, quote menu, receipt store, /stats, dashboard
src/facilitator.js     verify (repeatable) and settle (once) as a service, quote-bound or stateless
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
scripts/anchor-quote.js     deploy a v3 book and print the five quote outcomes
scripts/verify-quote.js     re-check one call (or --all) against the committed price
scripts/cross-book.js       show a quote from one book is unknown in another
scripts/webhooks-flush.js   re-deliver settlement receipts a shop has not confirmed
scripts/index-network.js    build the public network tracker from chain events
scripts/seed-second-merchant.js  deploy a second merchant's book (proves cross-merchant index)
scripts/facilitator-demo.js  live testnet proof of verify + settle (quote-bound and stateless)
examples/merchant-without-horizon/  a shop with no Stellar code, settling through the facilitator
examples/static-shop/  a shop that is one HTML file, buying over CORS (and its headless twin)
examples/webhook-shop/ a shop with no Stellar code that receives a signed settlement
ARCHITECTURE.md        trust boundaries and the failure mode table
JUDGES.md              the four judging questions, mapped to files, commands and tx hashes
test/                  104 offline tests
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

- by default the **quote** store is in-process memory: quotes are short-lived (5 minutes) and
  losing one costs a buyer an extra request, not money. With a v3 book
  (`ONCHAIN_QUOTES=1`) the price is a ledger entry instead, and a restart cannot lose it — but
  the in-process store is still what answers the first retry, so the two are not identical.
  The **spent-hash** store can persist to a file
  (`SPENT_LOG=spent.jsonl`, the default in `serve`/`demo`), so a restart cannot let the same
  payment buy a second call; multi-instance still needs a shared store (Redis/Postgres).
- `npm run serve` takes the same switch (`ONCHAIN_QUOTES=1 npm run serve`) and `/health` then
  reports `quoteBook: {mode: "stellar:<contract id>"}` instead of `process`.
- the served market data is a **real public spot feed** in `serve`/`demo` (Coinbase stats,
  labelled with `source`, `asOf`, `cached`, `stale`, and `unavailable` when the feed is down);
  only when a meter is built with no `market` — the offline tests — is the body the
  deterministic illustrative snapshot, and it says so.
- the second asset is a **test token the demo issues itself** (TUSDC). Circle's USDC/EURC are
  in the registry and settle through the same code path when `USDC_ISSUER`/`EURC_ISSUER` are
  set, but the demo does not hold real testnet USDC (there is no faucet for it).
- only classic `payment` operations are verified; Soroban token transfers and contract calls
  are not.
- there is a facilitator (`/facilitator/verify`, `/facilitator/settle`) that any merchant can point
  at, but its spent-book is the same single-instance store as the meter's: two facilitator
  instances do not share a replay book yet, so run one or put the store in Redis.
- the facilitator proves the payment; it does not custody or forward funds, and it does not quote
  for merchants in stateless mode (it checks the terms that merchant chose).
- the on-chain book records what the meter tells it; it is not a light client of the payments.
- quote entries are TTL-extended (~7 days) but the book's totals, call counts and seen-ledger keys
  are not: a book that goes quiet for long enough has those entries archived (restorable, not
  lost, but not readable until restored). A production merchant would extend them on every
  `record`; the deployed testnet book does not, and the contract source in this repo matches the
  deployed one on purpose — we did not want the repo and the chain to disagree.
- the oracle read is a single contract call on the testnet feed; there is no caching of the
  oracle value beyond the 60 s desk cache and no check against a second oracle.
- prices other than XLM (USDC, EURC, TUSDC) are treated as dollars at par, which is right for
  a stablecoin to within the peg and wrong for EURC on a big move. A second test token (TEURC)
  is issued on testnet and held by the demo payer, but the demo's menu still shows two legs on
  purpose: pricing a euro at par would be a mispriced euro. The menu itself is tested with three
  legs, and adding the fourth is a one-line change once a euro rate has a source.

## Roadmap

1. Cross-check the Reflector quote against a second oracle (RedStone/Pyth) and refuse to quote
   when they disagree by more than a threshold.
2. A Soroban contract that meters calls and splits revenue, so usage accounting is on-chain.
3. Swap the in-memory stores (quotes and the facilitator's spent-book) for Redis with the same
   interface, so several facilitator instances share one replay book.
4. A real data feed behind the meter.
5. A static HTML shop that calls the facilitator straight from the browser (needs a CORS policy
   and a wallet in the page), so a shop with no server at all can sell per call.

MIT licensed.

## The numbers we sell are real, and say where they came from

A pay-per-call market meter that serves a hash-derived price is a demo of the
plumbing and a lie about the data. `src/market.js` reads Coinbase's public spot
stats (`/products/{SYM}-USD/stats`, no key, one GET) and the paid response says
exactly what it is:

```json
{ "symbol": "BTC", "last": 47616.37, "open24h": 50800, "high24h": 51081.43,
  "low24h": 47133.03, "change24hPct": -6.267, "source": "coinbase-spot",
  "asOf": "2026-12-10T17:45:05.062Z", "cached": false, "stale": false }
```

Three rules the module keeps, each with a test:

- **Never invent a number.** If the feed fails and there is no earlier
  observation, the paid body carries `source: "unavailable"` and the error —
  the buyer still gets their receipt, and gets no fake price.
- **Never pass old data off as fresh.** Inside the TTL the answer is `cached`;
  after a failure the last real observation is served with `stale: true` and its
  real `asOf`.
- **Say which feed answers.** `GET /health` shows `source`, endpoint, cache
  window, last error and last success, so an operator (or a judge) can see that
  live data is live.

Without a feed the server falls back to the illustrative snapshot, now labelled
`source: "illustrative"` and stating that no market feed is configured, so it
cannot be mistaken for market data.
