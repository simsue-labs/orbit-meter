// A merchant that knows nothing about Stellar.
//
// It has no Horizon client, no verifier, no stellar-sdk — it issues a memo, quotes
// a price, and asks Orbit Meter's facilitator whether the payment is good. That is
// the whole point of a facilitator: a shop with a static catalogue can sell one
// call at a time without running chain logic of its own.
//
// The terms it hands out (payTo, price, asset) are its own; the facilitator only
// reads the chain and keeps the replay book.
import http from 'node:http';
import crypto from 'node:crypto';

const NETWORK = 'Test SDF Network ; September 2015';

export function createShop({
  facilitatorUrl,
  payTo,
  price = '0.1000000',
  asset = 'native',
  resource = '/chart/BTC',
  network = NETWORK,
  log = (line) => console.log(line),
} = {}) {
  if (!facilitatorUrl) throw new Error('facilitatorUrl is required');
  if (!payTo) throw new Error('payTo is required');
  const memos = new Set(); // terms we issued, so a stranger's memo is not served

  const terms = () => {
    const memo = crypto.randomBytes(8).toString('hex');
    memos.add(memo);
    return {
      x402Version: 2,
      accepts: [
        {
          scheme: 'stellar',
          network,
          maxAmountRequired: price,
          resource,
          description: 'A chart, one call',
          mimeType: 'application/json',
          payTo,
          asset,
          extra: { memo, memoType: 'text' },
        },
      ],
    };
  };

  const ask = async (path, body) => {
    const res = await fetch(`${facilitatorUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      const body = JSON.stringify(obj, null, 2);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };

    if (req.url !== resource) return send(404, { error: 'not_found' });

    const header = req.headers['x-payment'];
    if (!header) return send(402, terms());

    let proof;
    try {
      proof = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8'));
    } catch {
      return send(402, { error: 'malformed_payment' });
    }
    if (!memos.has(String(proof.memo))) return send(402, { error: 'unknown_memo' });

    // Settle BEFORE serving: the shop only hands over data for a payment the
    // facilitator has just marked spent. One call, one payment, by construction.
    const settled = await ask('/facilitator/settle', {
      x402Version: 2,
      paymentPayload: { scheme: 'stellar', network, payload: { txHash: proof.txHash, memo: proof.memo } },
      paymentRequirements: {
        scheme: 'stellar',
        network,
        resource,
        payTo,
        maxAmountRequired: price,
        asset,
        extra: { memo: proof.memo },
      },
    });
    if (!settled.body.success) {
      const retryable = /^not_enough_confirmations/.test(settled.body.errorReason || '');
      log(`[shop] settle refused: ${settled.body.errorReason}${retryable ? ' (retryable)' : ''}`);
      return send(402, { error: settled.body.errorReason, retryable });
    }

    log(`[shop] settled ${settled.body.transaction.slice(0, 12)}… -> serving ${resource}`);
    return send(200, {
      resource,
      symbol: 'BTC',
      price: 64250.5,
      note: 'served after the facilitator settled the payment',
      paid: { transaction: settled.body.transaction, payer: settled.body.payer, amount: settled.body.receipt?.amount },
    });
  });

  return { server, terms, memos };
}

export const NETWORK_PASSPHRASE = NETWORK;
