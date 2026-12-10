// The meter: HTTP 402, a quote per challenge, and one payment per call.
//
// A quote is addressed by its memo nonce. That is what makes the Stellar path
// stronger than "send me a hash": the payment carries the nonce of the quote it
// pays, so a payment for /v1/market/BTC cannot be presented for /v1/deep/BTC,
// and a quote cannot be paid twice.
import http from 'node:http';
import crypto from 'node:crypto';
import { createStellarVerifier, toStroops, fromStroops, NETWORK_PASSPHRASE } from './stellar-pay.js';

const QUOTE_TTL_MS = Number(process.env.QUOTE_TTL_MS || 5 * 60 * 1000);
const RECEIPT_TTL_MS = Number(process.env.RECEIPT_TTL_MS || 24 * 60 * 60 * 1000);

export function createQuoteStore({ ttlMs = QUOTE_TTL_MS, max = 10000, now = () => Date.now() } = {}) {
  const quotes = new Map(); // memo -> { resource, priceStroops, asset, expiresAt, used }
  const sweep = () => {
    const t = now();
    for (const [k, q] of quotes) if (q.expiresAt < t) quotes.delete(k);
    while (quotes.size > max) quotes.delete(quotes.keys().next().value);
  };
  return {
    quotes,
    issue({ resource, priceStroops, asset }) {
      sweep();
      const memo = crypto.randomBytes(8).toString('hex'); // Stellar text memo limit is 28 bytes
      quotes.set(memo, { resource, priceStroops, asset, expiresAt: now() + ttlMs, used: false });
      return memo;
    },
    // peek() answers "may this memo still pay this quote?" without spending it:
    // a payment that has not reached finality yet must not burn the quote, or the
    // buyer could never retry.
    peek(memo) {
      const q = quotes.get(memo);
      if (!q) return { ok: false, reason: 'unknown_quote' };
      if (q.expiresAt < now()) return { ok: false, reason: 'quote_expired' };
      if (q.used) return { ok: false, reason: 'quote_already_used' };
      return { ok: true, quote: q };
    },
    consume(memo) {
      const q = quotes.get(memo);
      if (q) q.used = true;
    },
  };
}

export function createReceiptStore({ ttlMs = RECEIPT_TTL_MS, max = 10000, now = () => Date.now() } = {}) {
  const records = new Map(); // txHash -> { resource, state, at }
  const sweep = () => {
    const cutoff = now() - ttlMs;
    for (const [k, r] of records) if (r.at < cutoff) records.delete(k);
    while (records.size > max) records.delete(records.keys().next().value);
  };
  return {
    wasSpent(txHash, resource) {
      const r = records.get(txHash);
      if (!r) return null;
      if (r.resource !== resource) return 'receipt_bound_to_other_resource';
      return 'receipt_already_spent';
    },
    reserve(txHash, resource) {
      const seen = this.wasSpent(txHash, resource);
      if (seen) return { ok: false, reason: seen };
      sweep();
      records.set(txHash, { resource, state: 'in_flight', at: now() });
      return { ok: true };
    },
    commit(txHash) {
      const r = records.get(txHash);
      if (r) {
        r.state = 'used';
        r.at = now();
      }
    },
    release(txHash) {
      const r = records.get(txHash);
      if (r && r.state === 'in_flight') records.delete(txHash);
    },
  };
}

function challenge({ resource, price, asset, payTo, memo }) {
  return {
    x402Version: 1,
    accepts: [
      {
        scheme: 'stellar',
        network: NETWORK_PASSPHRASE,
        maxAmountRequired: price,
        resource,
        description: 'MeterGate market snapshot (per call)',
        mimeType: 'application/json',
        payTo,
        maxTimeoutSeconds: Math.floor(QUOTE_TTL_MS / 1000),
        asset: asset.type === 'native' ? 'native' : `${asset.code}:${asset.issuer}`,
        extra: { memo, memoType: 'text', ledgerFinality: '2 ledgers' },
      },
    ],
  };
}

function snapshot(symbol) {
  const seed = crypto.createHash('sha256').update(symbol).digest();
  const base = 0.5 + (seed[0] / 255);
  return {
    symbol,
    generatedAt: new Date().toISOString(),
    spotXlmPerUnit: Number(base.toFixed(4)),
    realizedVol24hPct: Number(((seed[1] / 255) * 4).toFixed(2)),
    riskScore: Math.min(99, Math.round((seed[2] / 255) * 60 + (seed[3] % 20))),
    note: 'Illustrative snapshot served through a paid Stellar meter.',
  };
}

export async function verifyPayment(header, { resource, quotes, receipts, verifier, payee, asset }) {
  if (!header) return { ok: false, reason: 'payment_required' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed_payment' };
  }
  const { txHash, memo } = payload || {};
  if (!txHash || typeof txHash !== 'string' || txHash.length > 128) return { ok: false, reason: 'missing_tx_hash' };
  if (!memo || typeof memo !== 'string' || memo.length > 28) return { ok: false, reason: 'missing_memo' };

  const spent = receipts.wasSpent(txHash, resource);
  if (spent) return { ok: false, reason: spent };

  const claim = quotes.peek(memo);
  if (!claim.ok) return { ok: false, reason: claim.reason };
  const { quote } = claim;
  if (quote.resource !== resource) return { ok: false, reason: 'memo_bound_to_other_resource' };

  const reserved = receipts.reserve(txHash, resource);
  if (!reserved.ok) return { ok: false, reason: reserved.reason };

  const verdict = await verifier.verify({
    txHash,
    payee,
    asset: quote.asset,
    priceStroops: quote.priceStroops,
    memo,
  });
  if (!verdict.ok) {
    receipts.release(txHash);
    return { ok: false, reason: verdict.reason };
  }
  receipts.commit(txHash);
  quotes.consume(memo);
  return {
    ok: true,
    receipt: {
      scheme: 'stellar',
      txHash,
      memo,
      amount: fromStroops(verdict.receipt.amountStroops),
      ledger: verdict.receipt.ledger,
      confirmations: verdict.receipt.confirmations,
      from: verdict.receipt.from,
      resource,
    },
  };
}

export function createServer({
  verifier,
  quotes = createQuoteStore(),
  receipts = createReceiptStore(),
  payee,
  asset = { type: 'native' },
  price = '1.00',
  premiumPrice = '2.00',
  log = (line) => console.log(line),
} = {}) {
  if (!payee) throw new Error('payee is required');
  if (!verifier) throw new Error('verifier is required');
  const priceFor = (tier) => (tier === 'deep' ? premiumPrice : price);

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, obj, extra = {}) => {
      const body = JSON.stringify(obj, null, 2);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...extra });
      res.end(body);
    };

    if (url.pathname === '/health') return send(200, { ok: true, network: NETWORK_PASSPHRASE, payee, price });

    const m = url.pathname.match(/^\/v1\/(market|deep)\/([A-Za-z0-9-]{1,16})$/);
    if (!m) return send(404, { error: 'not_found' });

    const resource = url.pathname;
    const tier = m[1];
    const priceString = priceFor(tier);
    const priceStroops = toStroops(priceString);

    const verdict = await verifyPayment(req.headers['x-payment'], {
      resource, quotes, receipts, verifier, payee, asset,
    });

    if (!verdict.ok) {
      if (verdict.reason !== 'payment_required') log(`[meter] reject: ${verdict.reason}`);
      const memo = quotes.issue({ resource, priceStroops, asset });
      return send(
        402,
        {
          ...challenge({ resource, price: priceString, asset, payTo: payee, memo }),
          error: verdict.reason === 'payment_required' ? undefined : verdict.reason,
        },
        { 'www-authenticate': 'Payment realm="metergate-stellar", scheme="stellar"' },
      );
    }

    return send(200, {
      ...snapshot(m[2].toUpperCase()),
      paid: {
        scheme: verdict.receipt.scheme,
        txHash: verdict.receipt.txHash,
        memo: verdict.receipt.memo,
        amount: verdict.receipt.amount,
        ledger: verdict.receipt.ledger,
        confirmations: verdict.receipt.confirmations,
        from: verdict.receipt.from,
      },
    });
  });
}

export const defaultVerifier = createStellarVerifier;
