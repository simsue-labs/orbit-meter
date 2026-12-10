# A merchant without Horizon code

This is the smallest useful thing the facilitator unlocks: a shop that has a
catalogue and a price, and **no Stellar code at all**.

`shop.js` holds no key, no Horizon client, no stellar-sdk. It:

1. quotes its own terms — its `payTo`, a price, an asset, and a memo nonce;
2. hands them out as an HTTP 402;
3. when the buyer presents a transaction hash, asks the facilitator to
   `settle` it, and only then serves the data.

Everything about the chain — was the transaction successful, is it deep enough,
did it pay *this* address in *this* asset with *this* memo, has this hash been
spent before — is the facilitator's answer, not the shop's.

## Run it

```bash
npm run example:merchant
```

Live output (testnet, 2026-12-11 03:12 KST):

```
402      0.1000000 native -> GAJD5UCZ…  memo c9af5343800863fb
PAY      e24153fb1290a2a6…
[shop] settle refused: not_enough_confirmations:1/2 (retryable)
[shop] settled e24153fb1290… -> serving /chart/BTC
SERVE    http 200 BTC 64250.5 paid 0.1000000 XLM
[shop] settle refused: receipt_already_spent
REPLAY   http 402 receipt_already_spent
```

<https://stellar.expert/explorer/testnet/tx/e24153fb1290a2a60c4b90c2c00af6113c48d99357bcb2b60be1df6cacde6280>

Note the first settle attempt: the payment was only one ledger deep, so the
facilitator refused it with `not_enough_confirmations` and marked it retryable.
The shop passed that through as a 402, the buyer waited one ledger, and the same
payment then settled. A payment that is not final is never served and never
burned.

## What the shop trusts

Only the facilitator's answer, which is the same trust a shop puts in a payment
processor. What it does **not** trust is the buyer's claim: the memo has to be
one this shop issued (a stranger's memo never reaches the facilitator), and the
settle call is what spends the hash, so two concurrent buyers presenting the same
payment cannot both be served.

## Configuration

| Environment | Meaning |
| --- | --- |
| `FACILITATOR_PORT` | where the example starts the facilitator (default 8795) |
| `SHOP_PORT` | where the shop listens (default 8796) |
| `PRICE` | the shop's price in XLM (default `0.1000000`) |
| `HORIZON_URL` | only used by the buyer side of the example, not by the shop |
