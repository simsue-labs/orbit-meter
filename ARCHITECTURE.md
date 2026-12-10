# Architecture — and what each piece is allowed to decide

This is a small system, so the useful architecture document is not a box diagram but an
answer to one question per component: **what must you trust it for, and what can you
check without trusting it?**

```
buyer (agent, page, curl)
  │  1. GET /v1/market/BTC            → 402 + price + 28-byte memo
  │  2. open_quote(nonce, …)          → the price is written to Stellar (v3)
  │  3. payment with memo             → payer broadcasts it; nobody custodies it
  │  4. GET again with x-payment      → 200 + data + receipt
  ▼
meter (src/meter.js)  ── verify ──▶  Horizon (the chain is the judge)
  │                   ── settle_quote ──▶ receipt book (contracts/orbit-receipt)
  │                   ── call.settled ──▶ merchant's webhook (src/webhook.js)
  ▼
receipts.jsonl  →  /stats, /dashboard, npm run audit (re-reads Horizon)
                 →  npm run network (re-reads contract events)
```

## Components

| Component | Decides | Must you trust it? |
| --- | --- | --- |
| **Meter** (`src/meter.js`) | whether a payment is good, and what data to serve | No: it decides from the chain, and every decision is written down (`receipts.jsonl`, refusal reasons) |
| **Verifier** (`src/stellar-pay.js`) | amount, asset, memo, finality | No: it reads the transaction and its operations; `npm run audit` repeats the check later |
| **Quote store** (`src/quote-store` in `meter.js`) | which memos exist, and their price menu | Only for liveness: a restart forgets them, which is why v3 commits prices on chain |
| **Quote book** (`src/quote-registry.js`) | where the price lives until it is paid | No, when it is the Soroban book: the entry is public, and `settle_quote` only honours an exact match |
| **Receipt book** (`contracts/orbit-receipt`) | per-merchant totals, per-asset, and quote state | No: totals and quotes are readable by anyone, from any contract; the merchant's key is the only writer |
| **Facilitator** (`src/facilitator.js`) | verify (repeatable) vs settle (once) | Its spent-book is a service, but the payment itself is on chain — a merchant can always re-verify |
| **Webhook sender** (`src/webhook.js`) | whether a settled receipt reached the shop | The shop verifies an HMAC over the body with a timestamp inside it; a missed delivery is retried and reported |
| **Dashboard / tracker** (`src/dashboard.js`, `src/network-index.js`) | what to display | No: both are recomputed from chain data (`npm run audit`, `npm run network`) |

## Trust boundaries, in one sentence each

- **Money never passes through us.** The payer broadcasts the payment; "settle" means
  "verify it against Horizon, then mark it spent". Nothing here custodies funds.
- **The merchant's key is the only writer of the book.** `record` and `settle_quote`
  require `require_auth` of the merchant; anyone can read.
- **The buyer's claim is never the evidence.** The amount, asset and memo are read from the
  transaction, not from the request; the request only says *which* transaction to look at.
- **A commitment precedes the payment.** With v3, the price exists on chain before the 402 is
  sent, so a server cannot quote one number and later insist on another.

## Why read the chain at all

A merchant's database can say anything. Reading the chain costs a Horizon call per paid
call and buys three things a database cannot:

1. **The buyer can check the receipt** without asking the merchant to keep honest records —
   and so can a judge, months later, from the transaction hash alone.
2. **Two merchants can share a spent-book** (the facilitator) without trusting each other,
   because the payment it names is public.
3. **A restart does not lose a price.** The v3 quote entry is a ledger entry; the meter can
   be killed between the 402 and the payment and the price is still there.

## Failure modes, and what happens

| Failure | What the system does | Why that is the right answer |
| --- | --- | --- |
| Payment not final yet (`not_enough_confirmations`) | 402, same quote still valid | the buyer can retry; the quote is not burned by a peek |
| Same hash presented twice | `receipt_already_spent` | one payment, one call |
| Payment for another resource | `memo_bound_to_other_resource` | a cheap call cannot be attached to an expensive one |
| Payment below the committed price | `quote_amount_mismatch`, refused before Horizon is asked | the price cannot be swapped after the fact |
| Quote expired | `quote_expired` | a stale price is not a price |
| Chain unreachable **after** payment | the call is served; the receipt says `chainQuote: null` | the money already moved; failing the response would take money for nothing |
| Anchor failed **at challenge time** | the challenge goes out anyway, marked not-anchored; the paid call is settled the old way (`record`) and served | refusing a paid call for a chain entry the meter never wrote would take money and give nothing |
| Webhook receiver down | settlement succeeds, delivery retried, `webhook.delivered: false` | the receipt is the source of truth; a shop can reconcile from `transaction` |

## What is deliberately not built

- No mainnet deployment, no fiat ramp, no custody, no accounts, no KYC.
- No database: the log is a file, and the chain is the index.
- The static shop's content is in the page — it proves "no server", not "secret content".

## Where the tests are

| Claim | Test |
| --- | --- |
| verifier accepts exactly the right payment, names every refusal | `test/meter.test.js`, `test/orbit.test.js` |
| quote rules (open/expire/pay-once/amount match) | `test/quote-registry.test.js` (local book) + `contracts/orbit-receipt` unit tests (the contract itself) |
| webhook signature, retries, idempotent shop | `test/webhook.test.js` |
| facilitator verify/settle, one spend across merchants | `test/facilitator.test.js` |
| tracker recomputed from events | `test/network-index.test.js` |
| the one-file shop buys over CORS | `test/static-shop.test.js` |
