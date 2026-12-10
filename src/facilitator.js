// The facilitator: payment verification as a service on Stellar.
//
// The meter verifies its own payments. A merchant that does not want to run
// Horizon logic — a static site, a small API, another agent — can point at this
// and ask two questions:
//
//   POST /facilitator/verify   "is this payment good?"      (does not spend it)
//   POST /facilitator/settle   "take it, and never again"   (spends it once)
//
// That split is the point. Verify is safe to repeat: a buyer whose response was
// lost can ask again, and a merchant can check before it does any work. Settle is
// the one that consumes: the transaction hash is written into the shared
// spent-book, so the same payment cannot buy two calls, at this merchant or at
// any other merchant using the same facilitator.
//
// Two modes, both on the same endpoints:
//
//   * quote-bound — the memo is one this facilitator issued. The amount is then
//     taken from that quote's menu, not from the caller, so a caller cannot
//     under-price its own invoice.
//   * stateless   — a merchant that runs its own quoting passes its own terms
//     (payTo, asset, amount, resource, memo). The chain is still the judge; the
//     facilitator only reads it and keeps the replay book.
//
// Nothing here custodies funds: on Stellar the payer broadcasts the payment, so
// "settle" means "verify, then mark this payment spent".
import { toStroops, fromStroops, NETWORK_PASSPHRASE } from './stellar-pay.js';
import { assetKey, assetLabel } from './assets.js';
import { EVENT_SETTLED, isDeliverableWebhook } from './webhook.js';

export const FACILITATOR_VERSION = 2;

// "native" or "CODE:ISSUER" (what a 402 puts in `accepts[].asset`).
export function parseRequirementAsset(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (raw === 'native' || raw.toUpperCase() === 'XLM') return { type: 'native', symbol: 'XLM' };
  const [code, issuer] = raw.split(':');
  if (!code || !issuer || !/^[A-Z0-9]{1,12}$/.test(code) || !/^G[A-Z2-7]{55}$/.test(issuer)) return null;
  return {
    type: code.length <= 4 ? 'credit_alphanum4' : 'credit_alphanum12',
    code,
    issuer,
    symbol: code,
  };
}

// Which entry of a quote's menu did the caller name? Naming none is fine: the
// chain says which asset the payment used, and the verifier checks the menu.
function matchOption(options, named) {
  if (!named) return { ok: true, option: options.length === 1 ? options[0] : null };
  const wanted = String(named);
  const found = options.find((o) => assetLabel(o.asset) === wanted || assetKey(o.asset) === wanted);
  return found ? { ok: true, option: found } : { ok: false, reason: `asset_not_quoted:${wanted}` };
}

const isPublicKey = (v) => /^G[A-Z2-7]{55}$/.test(String(v ?? ''));
const isTxHash = (v) => /^[0-9a-f]{64}$/i.test(String(v ?? ''));

function receiptView({ receipt, resource, network, memo }) {
  return {
    scheme: 'stellar',
    network,
    transaction: receipt.txHash,
    resource,
    memo,
    amount: fromStroops(receipt.amountStroops),
    asset: assetLabel(receipt.asset),
    ledger: receipt.ledger,
    confirmations: receipt.confirmations,
    payer: receipt.from,
  };
}

/**
 * createFacilitator({ verifier, receipts, quotes?, payee?, network? })
 *
 * `receipts` is the shared spent-book (createReceiptStore). `quotes` is optional:
 * with it, quotes this meter issued are resolved to their menu; without it the
 * facilitator only serves stateless callers. `payee` pins quote-bound
 * settlements to this merchant's address.
 */
export function createFacilitator({
  verifier,
  receipts,
  quotes = null,
  payee = null,
  priceFor = null,
  network = NETWORK_PASSPHRASE,
  // A sender from src/webhook.js. When present, a settle that names a
  // `webhookUrl` posts the receipt to it; a failed delivery never fails the
  // settlement, because the money has already moved.
  webhooks = null,
  // Tests want the delivery result in the response; a real merchant does not want
  // its settle call held hostage by a slow receiver, so the default is fire-and-forget.
  awaitWebhooks = false,
  log = () => {},
} = {}) {
  if (!verifier) throw new Error('verifier is required');
  if (!receipts) throw new Error('receipts is required');

  function supported() {
    return {
      x402Version: FACILITATOR_VERSION,
      kinds: [
        {
          x402Version: FACILITATOR_VERSION,
          scheme: 'stellar',
          network,
          extra: {
            memoBinding: 'text-memo (28 bytes)',
            finalityLedgers: 2,
            settlement: 'payer-broadcast; the facilitator verifies and marks spent',
            endpoints: { verify: '/facilitator/verify', settle: '/facilitator/settle' },
          },
        },
      ],
    };
  }

  // Read one call into the terms the verifier needs. Everything a caller can
  // get wrong is answered here, before Horizon is asked anything.
  function readTerms(body) {
    if (!body || typeof body !== 'object') return { ok: false, reason: 'missing_body' };
    const req = body.paymentRequirements;
    const envelope = body.paymentPayload;
    const payload = envelope?.payload ?? envelope;
    if (!req || typeof req !== 'object') return { ok: false, reason: 'missing_payment_requirements' };
    if (!payload || typeof payload !== 'object') return { ok: false, reason: 'missing_payment_payload' };

    const scheme = req.scheme ?? envelope?.scheme ?? 'stellar';
    if (scheme !== 'stellar') return { ok: false, reason: `unsupported_scheme:${scheme}` };
    const net = req.network ?? envelope?.network;
    if (net !== network) return { ok: false, reason: `unsupported_network:${net ?? 'none'}` };

    const resource = typeof req.resource === 'string' ? req.resource : null;
    if (!resource || resource.length > 256) return { ok: false, reason: 'missing_resource' };
    const payTo = req.payTo;
    if (!isPublicKey(payTo)) return { ok: false, reason: 'invalid_pay_to' };

    const txHash = payload.txHash ?? payload.transaction;
    if (!isTxHash(txHash)) return { ok: false, reason: 'bad_tx_hash' };
    const memo = payload.memo ?? req.extra?.memo;
    if (!memo || String(memo).length > 28) return { ok: false, reason: 'missing_memo' };

    // A memo this facilitator issued wins over the caller's numbers: the price
    // comes from the quote, so a caller cannot under-price its own invoice.
    const binding = quotes ? quotes.peek(String(memo)) : { ok: false, reason: 'unknown_quote' };
    if (binding.ok) {
      if (binding.quote.resource !== resource) return { ok: false, reason: 'memo_bound_to_other_resource' };
      // A quote issued for another merchant's address belongs to that merchant.
      const boundPayee = binding.quote.payTo || payee;
      if (boundPayee && payTo !== boundPayee) return { ok: false, reason: 'pay_to_not_this_merchant' };
      const picked = matchOption(binding.quote.options, payload.asset ?? req.asset);
      if (!picked.ok) return { ok: false, reason: picked.reason };
      const verifyArgs = picked.option
        ? {
            txHash,
            payee: payTo,
            asset: picked.option.asset,
            priceStroops: picked.option.priceStroops,
            memo: String(memo),
          }
        : {
            txHash,
            payee: payTo,
            assets: binding.quote.options.map((o) => o.asset),
            priceStroopsByKey: Object.fromEntries(
              binding.quote.options.map((o) => [assetKey(o.asset), o.priceStroops.toString()]),
            ),
            memo: String(memo),
          };
      return { ok: true, resource, txHash, payTo, memo: String(memo), verifyArgs, quoteBound: true };
    }

    const asset = parseRequirementAsset(req.asset);
    if (!asset) return { ok: false, reason: `unsupported_asset:${req.asset ?? 'none'}` };
    const priceStroops = toStroops(req.maxAmountRequired);
    if (priceStroops === null) return { ok: false, reason: `invalid_amount:${req.maxAmountRequired}` };
    return {
      ok: true,
      resource,
      txHash,
      payTo,
      memo: String(memo),
      verifyArgs: { txHash, payee: payTo, asset, priceStroops, memo: String(memo) },
      quoteBound: false,
    };
  }

  async function verify(body) {
    const terms = readTerms(body);
    if (!terms.ok) return { isValid: false, invalidReason: terms.reason };
    const seen = receipts.wasSpent(terms.txHash, terms.resource);
    if (seen) return { isValid: false, invalidReason: seen };
    const verdict = await verifier.verify(terms.verifyArgs);
    if (!verdict.ok) {
      log(`[facilitator] verify reject: ${verdict.reason}`);
      return { isValid: false, invalidReason: verdict.reason };
    }
    return {
      isValid: true,
      payer: verdict.receipt.from,
      receipt: receiptView({ receipt: verdict.receipt, resource: terms.resource, network, memo: terms.memo }),
    };
  }

  async function settle(body) {
    const terms = readTerms(body);
    if (!terms.ok) return { success: false, errorReason: terms.reason };
    // Reserve first: two settle calls racing on one hash must not both pass.
    const reserved = receipts.reserve(terms.txHash, terms.resource);
    if (!reserved.ok) return { success: false, errorReason: reserved.reason };
    const verdict = await verifier.verify(terms.verifyArgs);
    if (!verdict.ok) {
      receipts.release(terms.txHash); // a payment that is not final yet may be retried
      log(`[facilitator] settle reject: ${verdict.reason}`);
      return { success: false, errorReason: verdict.reason };
    }
    receipts.commit(terms.txHash);
    if (terms.quoteBound && quotes) quotes.consume(terms.memo);
    const receipt = receiptView({ receipt: verdict.receipt, resource: terms.resource, network, memo: terms.memo });
    log(`[facilitator] settled ${terms.txHash.slice(0, 12)}… ${receipt.amount} ${receipt.asset} -> ${terms.payTo.slice(0, 8)}…`);

    // Hand the receipt to the merchant's own software, if it asked for that.
    let webhook = null;
    const url = body && body.webhookUrl;
    if (webhooks && isDeliverableWebhook(url)) {
      const event = {
        event: EVENT_SETTLED,
        transaction: terms.txHash,
        network,
        resource: terms.resource,
        settledAt: new Date().toISOString(),
        receipt,
      };
      // A queue (src/webhook-queue.js) writes the delivery down before trying, so
      // a restart cannot lose a receipt; a plain sender just tries. Both answer
      // with {ok, attempts, status}.
      const delivery =
        typeof webhooks.deliver === 'function' ? webhooks.deliver(url, event) : webhooks.send(url, event);
      if (awaitWebhooks) {
        const result = await delivery;
        webhook = {
          delivered: result.ok,
          attempts: result.attempts,
          status: result.status ?? null,
          reason: result.reason ?? null,
        };
        if (!result.ok) log(`[facilitator] webhook ${url} failed after ${result.attempts} attempts: ${result.reason}`);
      } else {
        delivery
          .then((result) => {
            if (!result.ok) log(`[facilitator] webhook ${url} failed after ${result.attempts} attempts: ${result.reason}`);
          })
          .catch(() => {});
        webhook = { delivered: null, pending: true };
      }
    }

    return {
      success: true,
      transaction: terms.txHash,
      network,
      payer: receipt.payer,
      receipt,
      ...(webhook ? { webhook } : {}),
    };
  }

  // A merchant that does not even want to price its own item: it sends a USD
  // price and its payee, and gets back the 402 body it should hand out. The
  // memo is ours, so the price behind it cannot be argued with later.
  function quote(body) {
    if (!quotes || !priceFor) return { ok: false, reason: 'quoting_not_configured' };
    const { resource, usd, payTo, description, ttlSeconds } = body || {};
    if (typeof resource !== 'string' || !resource || resource.length > 256) return { ok: false, reason: 'missing_resource' };
    if (!isPublicKey(payTo)) return { ok: false, reason: 'invalid_pay_to' };
    const amount = Number(usd);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1000) return { ok: false, reason: 'invalid_usd' };
    if (description != null && String(description).length > 200) return { ok: false, reason: 'description_too_long' };

    let options;
    try {
      options = priceFor(amount);
    } catch (err) {
      return { ok: false, reason: `cannot_price:${err.message}` };
    }
    if (!options || !options.length) return { ok: false, reason: 'no_asset_has_a_rate' };

    const memo = quotes.issue({ resource, options, payTo });
    const issued = quotes.peek(memo);
    const expiresAt = new Date(issued.ok ? issued.quote.expiresAt : Date.now()).toISOString();
    return {
      ok: true,
      x402Version: FACILITATOR_VERSION,
      quoteId: memo,
      expiresAt,
      accepts: options.map(({ asset, amount: priceInAsset, usd: value }) => ({
        scheme: 'stellar',
        network,
        maxAmountRequired: priceInAsset,
        resource,
        description: description || 'Paid resource',
        mimeType: 'application/json',
        payTo,
        maxTimeoutSeconds: ttlSeconds ? Number(ttlSeconds) : 300,
        asset: asset.type === 'native' ? 'native' : `${asset.code}:${asset.issuer}`,
        extra: { memo, memoType: 'text', usd: value ?? amount },
      })),
    };
  }

  return { supported, verify, settle, quote, readTerms };
}
