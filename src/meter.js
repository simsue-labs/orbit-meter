// The meter: HTTP 402, a quote per challenge, and one payment per call.
//
// A quote is addressed by its memo nonce. That is what makes the Stellar path
// stronger than "send me a hash": the payment carries the nonce of the quote it
// pays, so a payment for /v1/market/BTC cannot be presented for /v1/deep/BTC,
// and a quote cannot be paid twice.
//
// A quote is also a *menu*: the same USD list price offered in every asset the
// merchant accepts (XLM, USDC, EURC, a test token). The buyer pays in the one
// it holds and names that asset back; the verifier pins code and issuer, so it
// cannot substitute another token.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createStellarVerifier, toStroops, fromStroops, NETWORK_PASSPHRASE } from './stellar-pay.js';
import { assetKey, assetLabel, quoteOptions } from './assets.js';
import { summarize, hourlySeries } from './receipts.js';
import { renderDashboard } from './dashboard.js';
import { createFacilitator } from './facilitator.js';
import { createSorobanQuoteBook, describeRefusal } from './quote-registry.js';

const QUOTE_TTL_MS = Number(process.env.QUOTE_TTL_MS || 5 * 60 * 1000);
const RECEIPT_TTL_MS = Number(process.env.RECEIPT_TTL_MS || 24 * 60 * 60 * 1000);

export function createQuoteStore({ ttlMs = QUOTE_TTL_MS, max = 10000, now = () => Date.now() } = {}) {
  const quotes = new Map(); // memo -> { resource, options: [{asset, amount, priceStroops, usd}], expiresAt, used }
  const sweep = () => {
    const t = now();
    for (const [k, q] of quotes) if (q.expiresAt < t) quotes.delete(k);
    while (quotes.size > max) quotes.delete(quotes.keys().next().value);
  };
  return {
    quotes,
    // Accepts the menu form ({ options: [{asset, amount, usd}] }) and the older
    // single-asset form ({ asset, priceStroops }) so existing callers keep working.
    issue({ resource, options, asset, priceStroops, usd = null, payTo = null }) {
      sweep();
      const memo = crypto.randomBytes(8).toString('hex'); // Stellar text memo limit is 28 bytes
      const priced = options
        ? options.map((o) => ({ ...o, priceStroops: o.priceStroops ?? toStroops(o.amount) }))
        : [{ asset, priceStroops, amount: fromStroops(priceStroops), usd }];
      // `anchored` starts unknown: whether the price reached the chain is decided
      // after `quoteBook.open`, and a challenge that could not be anchored must not
      // be checked against a chain entry that was never written.
      quotes.set(memo, { resource, options: priced, expiresAt: now() + ttlMs, used: false, payTo, anchored: null });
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
    // true  — the price is on chain, so the payment must match it
    // false — the chain could not be written; the call is settled the old way
    setAnchored(memo, anchored) {
      const q = quotes.get(memo);
      if (q) q.anchored = Boolean(anchored);
    },
  };
}

export function createReceiptStore({ ttlMs = RECEIPT_TTL_MS, max = 10000, now = () => Date.now(), file = null } = {}) {
  const records = new Map(); // txHash -> { resource, state, at }
  // A spent payment hash must survive a restart, or the same payment could buy a
  // second call after a crash. `file` is an append-only JSONL of spent hashes;
  // without it the store is the in-memory one it always was.
  if (file) {
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        const r = JSON.parse(line);
        if (r && r.txHash && now() - r.at < ttlMs) records.set(r.txHash, { resource: r.resource, state: 'used', at: r.at });
      }
    } catch {
      // A missing file is a fresh start, and a torn line is skipped by the JSON catch.
    }
  }
  const persist = (txHash, record) => {
    if (!file) return;
    try {
      fs.appendFileSync(file, `${JSON.stringify({ txHash, resource: record.resource, at: record.at })}\n`, { mode: 0o600 });
    } catch {
      // Never fail a served call because the bookkeeping file is unwritable.
    }
  };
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
        persist(txHash, r);
      }
    },
    release(txHash) {
      const r = records.get(txHash);
      if (r && r.state === 'in_flight') records.delete(txHash);
    },
  };
}

function challenge({ resource, options, payTo, memo, description = 'Orbit Meter market snapshot (per call)' }) {
  return {
    x402Version: 1,
    accepts: options.map(({ asset, amount, usd }) => ({
      scheme: 'stellar',
      network: NETWORK_PASSPHRASE,
      maxAmountRequired: amount,
      resource,
      description,
      mimeType: 'application/json',
      payTo,
      maxTimeoutSeconds: Math.floor(QUOTE_TTL_MS / 1000),
      asset: asset.type === 'native' ? 'native' : `${asset.code}:${asset.issuer}`,
      extra: { memo, memoType: 'text', ledgerFinality: '2 ledgers', usd: usd ?? undefined },
    })),
  };
}

function snapshot(symbol) {
  // The fallback body, used only when no market feed was wired in. It is labelled
  // as illustrative on purpose: a paid call must never present an invented price
  // as a market observation. `scripts/serve.js` wires the real feed.
  const seed = crypto.createHash('sha256').update(symbol).digest();
  const base = 0.5 + (seed[0] / 255);
  return {
    symbol,
    generatedAt: new Date().toISOString(),
    spotXlmPerUnit: Number(base.toFixed(4)),
    realizedVol24hPct: Number(((seed[1] / 255) * 4).toFixed(2)),
    riskScore: Math.min(99, Math.round((seed[2] / 255) * 60 + (seed[3] % 20))),
    source: 'illustrative',
    note: 'Illustrative snapshot served through a paid Stellar meter; no market feed is configured.',
  };
}

// Which entry of the menu did the buyer say it paid? A buyer may name the asset
// ("USDC" or "USDC:G…"), and naming one the quote does not offer is refused
// before Horizon is asked anything. Naming none is only allowed when the quote
// has a single option, which is what a first-generation x402 client sends.
export function pickOption(options, named) {
  if (!named) {
    // Name nothing: one option is unambiguous, several are resolved from the
    // chain record (see verifyPayment), which is stronger than trusting the claim.
    return { ok: true, option: options.length === 1 ? options[0] : null };
  }
  const wanted = String(named);
  const found = options.find((o) => assetLabel(o.asset) === wanted || assetKey(o.asset) === wanted);
  if (!found) return { ok: false, reason: `asset_not_quoted:${wanted}` };
  return { ok: true, option: found };
}

export async function verifyPayment(header, { resource, quotes, receipts, verifier, payee, quoteBook = null }) {
  if (!header) return { ok: false, reason: 'payment_required' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed_payment' };
  }
  const { txHash, memo, asset: namedAsset } = payload || {};
  if (!txHash || typeof txHash !== 'string' || txHash.length > 128) return { ok: false, reason: 'missing_tx_hash' };
  if (!memo || typeof memo !== 'string' || memo.length > 28) return { ok: false, reason: 'missing_memo' };

  const spent = receipts.wasSpent(txHash, resource);
  if (spent) return { ok: false, reason: spent };

  const claim = quotes.peek(memo);
  if (!claim.ok) return { ok: false, reason: claim.reason };
  const { quote } = claim;
  if (quote.resource !== resource) return { ok: false, reason: 'memo_bound_to_other_resource' };

  const picked = pickOption(quote.options, namedAsset);
  if (!picked.ok) return { ok: false, reason: picked.reason };

  // The price the buyer holds is checked against the chain before Horizon is asked
  // anything: if it was never committed, or no longer matches, there is no point
  // spending a verification call on it (and no risk of serving a swapped price).
  if (quoteBook && picked.option && quote.anchored) {
    const anchored = await quoteBook.check({
      nonce: memo,
      resource,
      asset: picked.option.asset,
      amountStroops: picked.option.priceStroops,
    });
    if (!anchored.ok) {
      return { ok: false, reason: anchored.reason, detail: describeRefusal(anchored) };
    }
  }

  const reserved = receipts.reserve(txHash, resource);
  if (!reserved.ok) return { ok: false, reason: reserved.reason };

  // A buyer that names its asset is checked against that one entry. A buyer that
  // names none is checked against the whole menu: the payment operation on chain
  // says which asset it actually used, so the answer comes from the chain rather
  // than from the client's claim.
  const verdict = await verifier.verify(
    picked.option
      ? {
          txHash,
          payee,
          asset: picked.option.asset,
          priceStroops: picked.option.priceStroops,
          memo,
        }
      : {
          txHash,
          payee,
          assets: quote.options.map((o) => o.asset),
          priceStroopsByKey: Object.fromEntries(
            quote.options.map((o) => [assetKey(o.asset), o.priceStroops.toString()]),
          ),
          memo,
        },
  );
  if (!verdict.ok) {
    receipts.release(txHash);
    return { ok: false, reason: verdict.reason };
  }
  const option = picked.option || quote.options.find((o) => assetKey(o.asset) === assetKey(verdict.receipt.asset));

  // The money is real (Horizon said so). Book it against the very quote the buyer
  // paid, on chain, and burn the quote so it cannot pay for a second call. A chain
  // outage does not fail a paid call: the receipt is served with `chainQuote: null`
  // and the failure is logged, because the buyer has already parted with money.
  let chain = null;
  if (quoteBook && quote.anchored) {
    chain = await quoteBook.settle({
      nonce: memo,
      resource,
      asset: option.asset,
      amountStroops: verdict.receipt.amountStroops,
      payer: verdict.receipt.from,
      ledger: verdict.receipt.ledger,
    });
    if (!chain.ok && chain.reason !== 'chain_unavailable') {
      receipts.release(txHash);
      return { ok: false, reason: chain.reason, detail: describeRefusal(chain) };
    }
  }

  receipts.commit(txHash);
  quotes.consume(memo);
  return {
    ok: true,
    quote,
    option,
    receipt: {
      scheme: 'stellar',
      txHash,
      memo,
      amount: fromStroops(verdict.receipt.amountStroops),
      ledger: verdict.receipt.ledger,
      confirmations: verdict.receipt.confirmations,
      from: verdict.receipt.from,
      resource,
      assetLabel: assetLabel(option.asset),
      usd: option.usd,
      // The ledger entry that says what this call cost, if the price was
      // committed on chain. A buyer or an auditor can read it without us.
      chainQuote: chain && chain.ok ? { entry: chain.entry, txHash: chain.txHash, mode: chain.mode } : null,
    },
  };
}

/**
 * createServer({
 *   verifier, payee,
 *   offers: [{ asset, rate }],   // multi-asset mode: USD per unit of each asset
 *   usdPrice, usdPremiumPrice,
 *   receiptLog,
 *   // legacy single-asset mode: asset, price, premiumPrice
 * })
 */
export function createServer({
  verifier,
  quotes = createQuoteStore(),
  receipts = createReceiptStore(),
  payee,
  asset = { type: 'native' },
  price = '1.00',
  premiumPrice = '2.00',
  offers = null,
  rateDesk = null,
  receiptBook = null,
  // Where a quoted price lives until it is paid. `null` keeps the quote in this
  // process only (v1 behaviour). Pass a book from src/quote-registry.js to put the
  // price on chain before the 402 goes out — then a restart cannot lose it, another
  // process can honour it, and a buyer can read it without trusting this server.
  quoteBook = null,
  usdPrice = 0.1,
  usdPremiumPrice = 0.25,
  receiptLog = null,
  networkView = null,
  // Where a paid market call gets its numbers. `null` keeps the labelled
  // illustrative snapshot (offline tests, demos); `createMarketFeed()` from
  // src/market.js reads a public spot feed and never invents a price.
  market = null,
  facilitator = null,
  // Delivery of `call.settled` to a merchant's own webhook (src/webhook.js).
  webhooks = null,
  awaitWebhooks = false,
  // Which pages may call the facilitator from a browser. A shop that is a
  // static HTML file has no server to proxy its calls, so the facilitator is
  // the thing its page talks to directly. Nothing here is authenticated and
  // nothing is custodied: a wide origin list does not widen who can be paid,
  // only who can ask. Tighten it with an origin array when a merchant wants to.
  facilitatorCors = ['*'],
  network = NETWORK_PASSPHRASE,
  explorerBase = 'https://stellar.expert/explorer/testnet/tx',
  log = (line) => console.log(line),
  now = () => Date.now(),
} = {}) {
  if (!payee) throw new Error('payee is required');
  if (!verifier) throw new Error('verifier is required');
  const multi = Array.isArray(offers) && offers.length > 0;

  // A price in USD becomes the menu a merchant can hand out. It is shared by the
  // meter's own 402 and by POST /facilitator/quote, so a merchant quoting through
  // the facilitator gets exactly the same rates (and the same dispute rule).
  const optionsForUsd = (usd) => {
    if (!multi) {
      return [{ asset, amount: price, usd }];
    }
    // A rate desk (live feed) wins over the static offer rate when it has one for
    // that asset; the static rate stays as the floor so a feed outage never
    // turns into "no quote".
    const rates = Object.fromEntries(
      offers.map((o) => {
        const label = assetLabel(o.asset);
        const live = rateDesk ? rateDesk.rateFor(label) : null;
        return [label, live && Number.isFinite(live.rate) && live.rate > 0 ? live.rate : o.rate];
      }),
    );
    return quoteOptions({ usd, assets: offers.map((o) => o.asset), rates });
  };

  const optionsFor = (tier) => {
    if (!multi) {
      return [{ asset, amount: tier === 'deep' ? premiumPrice : price, usd: null }];
    }
    return optionsForUsd(tier === 'deep' ? usdPremiumPrice : usdPrice);
  };

  // The same verifier and spent-book that guard this meter also back the
  // facilitator endpoints, so a payment spent at one of them is spent at both.
  const fac = facilitator || createFacilitator({ verifier, receipts, quotes, payee, network, priceFor: optionsForUsd, log, webhooks, awaitWebhooks });

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, obj, extra = {}) => {
      const body = JSON.stringify(obj, null, 2);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...extra });
      res.end(body);
    };
    const sendHtml = (code, html) => {
      res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) });
      res.end(html);
    };
    // CORS for the facilitator surface (and /health). Preflight is answered
    // here, before any route, because the browser sends it without a body.
    const allowedOrigins = Array.isArray(facilitatorCors)
      ? facilitatorCors
      : facilitatorCors
        ? [facilitatorCors]
        : [];
    const corsFor = (request) => {
      const origin = request.headers.origin;
      const allow = allowedOrigins.includes('*')
        ? '*'
        : origin && allowedOrigins.includes(origin)
          ? origin
          : null;
      if (!allow) return {};
      return {
        'access-control-allow-origin': allow,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type, x-payment, payment-required',
        'access-control-expose-headers': 'payment-required, payment-response',
        'access-control-max-age': '600',
        vary: 'Origin',
      };
    };

    if (req.method === 'OPTIONS' && (url.pathname.startsWith('/facilitator/') || url.pathname === '/health')) {
      const cors = corsFor(req);
      const allowed = Boolean(cors['access-control-allow-origin']);
      res.writeHead(allowed ? 204 : 403, cors);
      return res.end();
    }

    const readJson = async (limit = 64 * 1024) => {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw new Error('body_too_large');
        chunks.push(chunk);
      }
      if (!chunks.length) return {};
      try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw new Error('invalid_json');
      }
    };

    if (url.pathname === '/health') {
      return send(200, {
        ok: true,
        network,
        payee,
        accepts: optionsFor('market').map((o) => ({ asset: assetLabel(o.asset), amount: o.amount })),
        rates: rateDesk ? rateDesk.rates() : undefined,
        market: market ? market.describe() : { source: 'illustrative' },
        quoteBook: quoteBook ? { mode: quoteBook.kind, merchant: quoteBook.merchant || null } : { mode: 'process' },
        facilitator: { supported: '/facilitator/supported', quote: '/facilitator/quote', verify: '/facilitator/verify', settle: '/facilitator/settle' },
      }, corsFor(req));
    }

    // The facilitator surface: another merchant can verify and settle Stellar
    // payments here without running Horizon logic of its own.
    if (url.pathname === '/facilitator/supported') {
      return send(200, fac.supported(), corsFor(req));
    }

    if (url.pathname === '/facilitator/verify' || url.pathname === '/facilitator/settle' || url.pathname === '/facilitator/quote') {
      if (req.method !== 'POST') {
        return send(405, { error: 'method_not_allowed', allow: 'POST' }, { allow: 'POST' });
      }
      let body;
      try {
        body = await readJson();
      } catch (err) {
        return send(400, { error: err.message });
      }
      const out = url.pathname.endsWith('/verify')
        ? await fac.verify(body)
        : url.pathname.endsWith('/settle')
          ? await fac.settle(body)
          : fac.quote(body);
      return send(out.ok === false ? 400 : 200, out.ok === false ? { error: out.reason } : out, corsFor(req));
    }

    if (url.pathname === '/stats') {
      const entries = receiptLog ? receiptLog.entries : [];
      return send(200, { payee, network, generatedAt: new Date(now()).toISOString(), ...summarize(entries) });
    }

    // The network view is a snapshot built by `npm run network` from chain events,
    // not from this merchant's log: serving it here keeps one host for both pages.
    if (networkView && (url.pathname === '/network' || url.pathname === '/network.json')) {
      const body = JSON.stringify(networkView.network ?? networkView, null, 2);
      return send(200, JSON.parse(body));
    }

    if (networkView && url.pathname === '/network.html' && networkView.html) {
      return sendHtml(200, networkView.html);
    }

    if (url.pathname === '/' || url.pathname === '/dashboard') {
      const entries = receiptLog ? receiptLog.entries : [];
      return sendHtml(
        200,
        renderDashboard({
          stats: { ...summarize(entries), series: hourlySeries(entries) },
          entries,
          merchant: payee,
          network: network === NETWORK_PASSPHRASE ? 'Stellar testnet' : 'Stellar',
          explorerBase,
          generatedAt: new Date(now()).toISOString(),
        }),
      );
    }

    const m = url.pathname.match(/^\/v1\/(market|deep)\/([A-Za-z0-9-]{1,16})$/);
    if (!m) return send(404, { error: 'not_found' });

    const resource = url.pathname;
    const tier = m[1];
    const options = optionsFor(tier);

    const verdict = await verifyPayment(req.headers['x-payment'], {
      resource,
      quotes,
      receipts,
      verifier,
      payee,
      quoteBook,
    });

    if (!verdict.ok) {
      if (verdict.reason !== 'payment_required') log(`[meter] reject: ${verdict.reason}`);
      const memo = quotes.issue({ resource, options });
      const terms = challenge({ resource, options, payTo: payee, memo });
      // Commit the price before the buyer is told what it is. If the commit fails,
      // the challenge still goes out (the quote lives in this process, as in v1),
      // but the log says so — and a buyer that checks the chain will see nothing.
      if (quoteBook) {
        const issued = quotes.peek(memo);
        // The store prices every menu entry in stroops; that is the number the
        // chain commits, so the quote and its on-chain copy cannot disagree.
        const priced = issued.ok ? issued.quote.options : options;
        const expiresAt = issued.ok ? issued.quote.expiresAt : now() + QUOTE_TTL_MS;
        const opened = await quoteBook.open({ nonce: memo, resource, options: priced, expiresAt });
        quotes.setAnchored(memo, opened.ok);
        if (!opened.ok) log(`[quote-book] challenge ${memo} not on chain: ${opened.reason} — settled the old way`);
      }
      // The body is the primary channel (readable with curl); the same terms ride
      // along in a PAYMENT-REQUIRED header for clients that speak the x402 v2
      // header style. Both describe exactly one quote, so they cannot disagree.
      return send(
        402,
        {
          ...terms,
          error: verdict.reason === 'payment_required' ? undefined : verdict.reason,
          // When the refusal has a sentence explaining itself (a swapped or
          // missing committed price), the buyer gets it instead of a bare code.
          detail: verdict.detail,
        },
        {
          'www-authenticate': 'Payment realm="orbit-meter", scheme="stellar"',
          'payment-required': Buffer.from(JSON.stringify(terms)).toString('base64'),
        },
      );
    }

    const receipt = verdict.receipt;
    if (receiptBook) {
      // The buyer has already paid and is waiting for data: record on-chain without
      // holding the response, and never fail the call because a record failed.
      receiptBook
        .record({
          resource,
          // "native" for XLM keeps the book's per-asset totals readable.
          asset: receipt.assetLabel === 'XLM' ? 'native' : receipt.assetLabel,
          payer: receipt.from,
          amountStroops: toStroops(receipt.amount),
          ledger: receipt.ledger,
        })
        .catch((err) => log(`[receipt-book] record failed: ${err.message}`));
    }
    if (receiptLog) {
      receiptLog.append({
        payee,
        resource,
        txHash: receipt.txHash,
        memo: receipt.memo,
        asset: verdict.option.asset,
        assetLabel: receipt.assetLabel,
        amount: receipt.amount,
        usd: receipt.usd,
        payer: receipt.from,
        ledger: receipt.ledger,
        chainQuote: receipt.chainQuote,
      });
    }

    const paid = {
        scheme: receipt.scheme,
        txHash: receipt.txHash,
        memo: receipt.memo,
        amount: receipt.amount,
        asset: receipt.assetLabel,
        ledger: receipt.ledger,
        confirmations: receipt.confirmations,
        from: receipt.from,
        // Where the price was committed, if it was: the ledger entry a buyer or
        // an auditor can read without asking this server to remember anything.
        chainQuote: receipt.chainQuote,
    };
    // x402 v2 style: the settlement receipt travels in a header as well, so a
    // client can log it without parsing the body.
    const data = market ? await market.get(m[2].toUpperCase()) : snapshot(m[2].toUpperCase());
    return send(
      200,
      { ...data, paid },
      { 'payment-response': Buffer.from(JSON.stringify({ success: true, ...paid })).toString('base64') },
    );
  });
}

export const defaultVerifier = createStellarVerifier;
