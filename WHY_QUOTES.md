# Why the price is on chain — a one-page comparison

*For a judge in a hurry: what a quote registry adds over the plain x402 flow, in one table.*

The x402 flow is: an unpaid request gets HTTP 402 with terms; the client pays; the server verifies
the payment against the chain and serves. That is a real improvement over API keys and invoices —
but it still leaves the **price** inside the seller's own system, and a payment says nothing about
what was quoted.

Orbit Meter's contract v3 moves that one fact — the price — onto the ledger before the buyer is
asked for money.

| Question a buyer should be able to ask | Plain x402 flow | Orbit Meter v3 |
| --- | --- | --- |
| Is the price I was quoted the price the server will honour? | The terms were sent by the server; nothing outside its own logs records them, so a different price can be served later and the payment still looks fine. | The price is a ledger entry (`open_quote`) written **before** the 402 goes out; `settle_quote` refuses a payment that differs by one stroop (contract error 7). |
| Can one payment buy two calls? | Depends on the server remembering spent hashes, and on it being the only server. | The quote is burned when it settles; a second settle is contract error 8. The spent ledger key is the payment's ledger, so a repeat is error 1. |
| Can a cheap call be re-presented as an expensive one? | Only the server's own memo→resource binding protects this. | The quote names the resource, the asset and the amount; a mismatch on any of the three is refused (error 7), before any receipt is booked. |
| What happens if the server restarts between the quote and the payment? | The quote is gone: the buyer either cannot use the price it was given, or pays into a quote nobody remembers. | The quote is a ledger entry. A restart does not lose it; and if the price could not be anchored, the meter books the receipt the old way and still serves (`chainQuote: null`), rather than taking money and refusing. |
| Can merchant A honour a quote that merchant B opened? | Not applicable — there is nothing to honour. | No. Book B answers `quote_state` `unknown` and refuses the settle (error 4). Verified with `npm run books:cross`. |
| Can I check any of this without asking the seller? | You can check the payment, not the price. | `npm run quotes -- --memo <nonce>` prints payment, committed price, quote state and settle transaction side by side, and exits non-zero if they disagree. |

## What it costs

Measured from our own testnet transactions (fees Horizon charged):

| What | Fee | In USD at XLM $0.119 |
| --- | --- | --- |
| The buyer's payment | 100 stroops (0.0000100 XLM) | $0.0000012 |
| Settling a call into the book | ≈43,000–44,000 stroops (≈0.0044 XLM) | ≈ $0.00052 |
| The first settle into a fresh book | 224,736 stroops (0.0225 XLM, storage footprint) | ≈ $0.0027 |

A $0.10 call therefore costs about **half a thousandth of a dollar** to bill and prove, and the
commitment itself is free: the nonce rides in the memo the payment already carries.

## What it does not do

- It does not take custody of money, and it does not forward funds. The payer broadcasts the
  payment; the meter verifies it.
- It does not verify the payment itself — the meter does that against Horizon. The contract
  records what the meter tells it, and `npm run audit` re-checks every recorded receipt.
- It does not stop a merchant from refusing service. It stops a merchant from **taking a different
  price than the one it committed**, and from booking one payment twice.

## The shortest path to see it

```bash
npm test                  # 141 tests, offline
npm run audit             # 27-of-27 receipts re-read from Horizon (the log ships with the repo)
npm run quote:anchor      # a price, a one-stroop-short refusal, the exact settle, a refused replay
npm run quotes -- --all   # every quote-linked call, checked against the chain
```

Live evidence: contract `CBTI2CBP2O4RJMXMOXNI63SQF2SBZUMGYB65QUMCQNZR7U7WS5MOQWB5` · open
`bf4a5589…` · refused underpay (error 7) · settled `1829dd62…` (calls 1) · refused replay (error 8).
