# A shop with no server: static HTML + the facilitator

`index.html` is one file. Host it anywhere that serves bytes — GitHub Pages, S3,
a laptop running `python3 -m http.server`. It has no backend, no build step, no
dependencies, and no secret it could keep.

Everything a shop normally needs a server for is borrowed from the facilitator:

| A shop normally… | Here |
| --- | --- |
| prices an item | `POST /facilitator/quote` — the facilitator's rate desk returns the menu (asset, amount, memo, expiry) for a USD price |
| verifies a payment | `POST /facilitator/verify` — repeatable; checking never spends |
| accepts a payment once | `POST /facilitator/settle` — the hash goes into a shared spent-book |
| keeps a receipt | the receipt is the chain transaction plus the facilitator's verdict |

Because the page and the facilitator are on **different origins**, every one of
those calls is a cross-origin request. The facilitator answers the browser's
preflight (`OPTIONS`) and returns `access-control-allow-origin`, which is what
makes a serverless shop possible at all. That header is the only new thing here;
nothing is authenticated and no funds are custodied.

## Run it

```bash
# terminal 1 — the facilitator (needs .keys/payer.secret and .keys/merchant.secret)
npm run facilitator

# terminal 2 — the shop, as static hosting only
python3 -m http.server 8080 --directory examples/static-shop

# open http://127.0.0.1:8080  (add ?facilitator=http://127.0.0.1:8792&payTo=G… to change the merchant)
```

Then press **Buy**. The page asks for a quote and prints exactly what came back.
Pay that amount to that address with that memo from any Stellar wallet, paste the
transaction hash, press **Verify** (as often as you like) and then **Settle once**.

Or run the whole thing headless — the same six steps the page performs, including
the preflight, with a real testnet payment:

```bash
npm run example:static-shop
```

## What is real, and what is not

Real: the quote and its memo binding, the on-chain check (payee, asset, amount,
memo, finality), the single-settlement rule across every merchant using the same
facilitator, and the CORS path a browser needs.

Not a security boundary: the paid body is embedded in the HTML, so a file that
ships its content cannot hide the content. This page demonstrates the *checkout*
a static site can run without a server. A shop that must keep its goods secret
serves them from somewhere that can check the receipt — `examples/merchant-without-horizon/`
is that shape, and it is fifty lines of server code, none of them Stellar code.

## A next step worth taking

The payer step is manual (paste a hash) so the demo needs no wallet extension. A
page can instead ask a browser wallet (Freighter, Albedo, xBull) to sign the
payment with the memo already attached, submit it, and settle — the facilitator
does not change at all. That is a UI addition, not a protocol one.
