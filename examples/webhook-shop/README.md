# A shop with no Stellar code

The facilitator settles the payment on Stellar. This example is the other half: the
page or service that hands over the goods, with **no SDK, no Horizon client, and no key
that can move money**. It receives one signed POST and checks two things — the HMAC
over the body, and whether it has already granted this transaction.

```bash
node examples/webhook-shop/run.js
```

```
shop     http://127.0.0.1:PORT/webhook
delivery 1  {"ok":true,"attempts":1,"status":200}
delivery 2  {"ok":true,"attempts":1,"status":200} (same transaction: the shop grants once)
tampered    401 {"error":"bad_signature"}
granted: 1 item(s) for 3 delivery(ies)
```

## The wire format

```
POST /webhook
content-type: application/json
x-orbit-signature: t=1765412345,v1=<hmac-sha256 of "t=1765412345.{body}">
x-orbit-timestamp: 1765412345

{
  "event": "call.settled",
  "transaction": "<64 hex>",
  "network": "Test SDF Network ; September 2015",
  "resource": "https://shop.example/chart/BTC",
  "settledAt": "2026-12-11T03:50:00.000Z",
  "receipt": { "amount": "0.8453683", "asset": "XLM", "payer": "G…" }
}
```

The timestamp is **inside** the signed string, so a captured request cannot be
replayed after the tolerance window (300 s by default). The signature is compared with
`crypto.timingSafeEqual`.

## Why a shop wants this instead of polling

- The facilitator's `/stats` is the merchant's own view; the shop is a different
  process, often a different machine.
- A settle that fails to deliver is retried with exponential backoff, and the settle
  response says how many attempts it took (`webhook: {delivered, attempts}`).
- A settlement is never undone by a dead receiver: the money moved, the receipt
  exists, and the shop can reconcile from `transaction` when it comes back.
