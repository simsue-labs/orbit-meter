# Orbit Meter — a one-page pitch

## The problem

An agent that reads a thousand API responses a day cannot open an account, sign a contract, or
wait for an invoice. It can hold a Stellar account and send a payment in five seconds. What it
needs from the seller is a price, a way to pay it, and proof that it paid.

## The product

Sell one call at a time on Stellar. The server answers an unpaid request with HTTP 402 and a
quote; the buyer pays carrying the quote's memo; the server verifies the payment against Horizon
and serves the data. Every call leaves a receipt that anyone can re-check, and the merchant's
tally is also written to a Soroban contract.

## Who pays

- **API sellers with a long tail of buyers** — market data, model inference, an indexer, a chain
  RPC proxy. They have the data and the cost per call; they do not have a billing system for
  agents that call twenty times and leave.
- **Agent operators** who want a hard budget: `src/agent.js` is the client they drop in — per-call
  ceiling, total budget, only assets it holds, cheapest acceptable price, retry until finality.

## Why Stellar

| Property | Why it matters for per-call billing |
| --- | --- |
| ~5 s finality | the buyer waits for one ledger, not one block confirmation window |
| deterministic, tiny fees | a $0.001 call is still profitable; a payment costs a fraction of a cent |
| a 28-byte memo on every payment | the quote rides on the payment itself — no side channel, no signed authorization to reconstruct |
| classic assets (XLM, USDC, EURC) | the buyer pays in what it holds; the seller does not need a new token |
| Soroban | the tally can live on chain and be read by other contracts |

## What already exists, and what this adds

- The x402 `exact` scheme on Stellar is live and supported by a public facilitator (OpenZeppelin
  relayer, `/verify` `/settle` `/supported`). It covers **Soroban SEP-41 tokens only**.
- Orbit Meter covers the other half: **classic assets**, the ones an agent most likely already
  holds, with a memo-bound receipt, issuer pinning, a receipt log, a dashboard, an audit script
  and an on-chain tally. It is also a reference implementation for sellers who do not want to
  depend on a hosted facilitator — and it now **offers a facilitator of its own** for classic
  assets: `POST /facilitator/verify` (repeatable) and `POST /facilitator/settle` (once, over a
  shared spent-book), for a quote this server issued or for a merchant that brings its own terms
  and its own payee. A static shop can therefore sell per call without running Horizon code.
- **The price itself is committed on chain before the payment** (contract v3). A merchant writes
  the price with `open_quote` before its 402 goes out; the call is booked by `settle_quote` only
  when the payment matches that entry exactly, and the entry is burned afterwards. A buyer no
  longer has to trust the seller's server to remember what it quoted — the quote is a ledger
  entry, and a price opened in one merchant's book is `unknown` in another's.

## The network view (why a merchant alone cannot build it)

The hackathon's ideas page names the gap: *"agent payments dashboard — there is no public
tracker that indexes Stellar's x402 / MPP payments yet."* Orbit Meter's receipt book publishes an
`orbit`/`receipt` event per sale, and `npm run network` reads those events for every listed
merchant:

- **paid calls, 2 independent books, several payers** indexed from chain events alone (27 receipts
  on testnet at the time of writing), refreshed on a schedule by a GitHub Action that commits only
  when a number changes;
- **committed prices and the conversion between them** — the v3 books also emit
  `orbit`/`quote_opened` and `orbit`/`quote_settled`, so the same page shows how many offers were
  made and how many were paid (98 vs 9 at the last scan: a pay-per-call funnel, not a dashboard);
- volume is reported **per asset**, because adding XLM to USDC would be a lie;
- a merchant joins by being listed in `merchants.json` — it does not run this repo's code, which
  is the difference between a tracker and a vendor dashboard.

This is the piece a buyer, a market observer or a grants committee can use without trusting any
single seller.

## Unit economics (testnet numbers, honest)

- Settlement cost: one classic payment ≈ 0.00001 XLM; an on-chain record ≈ 0.001–0.002 XLM
  (Soroban resource fee, optional). At XLM ≈ $0.12 that is well under a cent per call.
- A $0.10 call is therefore ~99% margin before the seller's own cost of serving the data.
- Not proven: demand. There are no paying merchants yet (the second merchant in the tracker is
  our own testnet book). The dashboard currently shows our own
  testnet traffic, which is exactly why it labels itself a testnet run.

## What is deliberately not here yet

No hosted facilitator, no multi-instance store, no per-merchant registry, no dispute process,
no fiat off-ramp. Each is a known next step, listed in the README's Status and Roadmap.
