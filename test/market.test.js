// The paid resource's data must be real, and must say where it came from.
// These tests inject the feed, so nothing here touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMarketFeed } from '../src/market.js';
import { createServer, createQuoteStore, createReceiptStore } from '../src/meter.js';
import { NETWORK_PASSPHRASE } from '../src/stellar-pay.js';

const PAYEE = 'GAON7J6VGGYDZAT2LRGY6JNZSPH5CY2KTRAMTQN4HGQL4KPWLD7ZSM2I';
const PAYER = 'GBF5FZIIBWMSOWBGOQ5XURZEO6Z2K53QTG3NRACIAJOHRB6H3VOB2V5K';
const TX = 'fba6bbd2701ebd9484efd9a7d15d622e43dbea11f207e1726e8a9191ac8e7ebf';
const STATS = { open: '64000', high: '65000', low: '63000', last: '64742.1', volume: '18442.5' };

test('a live answer maps the feed, and says it is live', async () => {
  const calls = [];
  const feed = createMarketFeed({
    fetchJson: async (url) => { calls.push(url); return STATS; },
    now: () => 1_000,
  });
  const out = await feed.get('btc');
  assert.equal(calls[0], 'https://api.exchange.coinbase.com/products/BTC-USD/stats');
  assert.equal(out.symbol, 'BTC');
  assert.equal(out.last, 64742.1);
  assert.equal(out.high24h, 65000);
  assert.equal(out.volume24hBase, 18442.5);
  assert.equal(out.change24hPct, Number((((64742.1 - 64000) / 64000) * 100).toFixed(3)));
  assert.equal(out.source, 'coinbase-spot');
  assert.equal(out.cached, false);
  assert.equal(out.stale, false);
});

test('a second call inside the TTL is served from cache, without a second request', async () => {
  let clock = 1_000;
  const calls = [];
  const feed = createMarketFeed({
    fetchJson: async (url) => { calls.push(url); return STATS; },
    cacheMs: 60_000,
    now: () => clock,
  });
  await feed.get('BTC');
  clock = 30_000;
  const second = await feed.get('BTC');
  assert.equal(calls.length, 1, 'one request for two calls inside the TTL');
  assert.equal(second.cached, true);
  assert.equal(second.stale, false);
  assert.equal(second.last, 64742.1);
  clock = 120_000;
  await feed.get('BTC');
  assert.equal(calls.length, 2, 'past the TTL the feed is asked again');
});

test('if the feed fails with no earlier observation, it says unavailable and invents nothing', async () => {
  const feed = createMarketFeed({ fetchJson: async () => { throw new Error('feed_http_503'); } });
  const out = await feed.get('ETH');
  assert.equal(out.source, 'unavailable');
  assert.equal('last' in out, false, 'no price is fabricated');
  assert.match(out.error, /feed_http_503/);
  assert.match(out.note, /no earlier observation/);
});

test('if the feed fails after a good answer, the old observation is served but marked stale', async () => {
  let clock = 1_000;
  let fail = false;
  const feed = createMarketFeed({
    fetchJson: async () => { if (fail) throw new Error('feed_http_500'); return STATS; },
    cacheMs: 1_000,
    now: () => clock,
  });
  await feed.get('BTC');
  fail = true;
  clock = 10_000;
  const out = await feed.get('BTC');
  assert.equal(out.stale, true);
  assert.equal(out.cached, true);
  assert.equal(out.last, 64742.1, 'the last real observation, still labelled');
  assert.match(out.error, /feed_http_500/);
  assert.equal(out.asOf, new Date(1_000).toISOString(), 'the age is the real one');
});

test('a symbol that is not a market symbol is refused before any request', async () => {
  let calls = 0;
  const feed = createMarketFeed({ fetchJson: async () => { calls += 1; return STATS; } });
  const out = await feed.get('../etc/passwd');
  assert.equal(out.source, 'unsupported_symbol');
  assert.equal(calls, 0);
});

test('describe() shows the operator which feed is answering', () => {
  const feed = createMarketFeed({ cacheMs: 30_000, symbols: ['BTC'] });
  const d = feed.describe();
  assert.equal(d.source, 'coinbase-spot');
  assert.equal(d.cacheSeconds, 30);
  assert.deepEqual(d.symbols, ['BTC']);
});

// ---- the meter serves whatever the feed says, receipt and all ----------------
function fakeVerifier() {
  return {
    verify: async (args) => ({
      ok: true,
      receipt: { txHash: args.txHash, memo: args.memo, amountStroops: '14285720', ledger: 6180200, confirmations: 2, from: PAYER, asset: args.asset || { type: 'native', symbol: 'XLM' } },
    }),
  };
}

async function withMeter(market, fn) {
  const server = createServer({
    verifier: fakeVerifier(),
    quotes: createQuoteStore(),
    receipts: createReceiptStore(),
    payee: PAYEE,
    offers: [{ asset: { type: 'native', symbol: 'XLM' }, rate: 0.35 }],
    usdPrice: 0.05,
    market,
    log: () => {},
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const pay = async (base) => {
  const unpaid = await fetch(`${base}/v1/market/BTC`);
  const terms = await unpaid.json();
  const option = terms.accepts[0];
  const res = await fetch(`${base}/v1/market/BTC`, {
    headers: { 'x-payment': Buffer.from(JSON.stringify({ txHash: TX, memo: option.extra.memo })).toString('base64') },
  });
  return { status: res.status, body: await res.json() };
};

test('a paid call returns the feed data, with the receipt beside it', async () => {
  const feed = createMarketFeed({ fetchJson: async () => STATS });
  await withMeter(feed, async (base) => {
    const { status, body } = await pay(base);
    assert.equal(status, 200);
    assert.equal(body.source, 'coinbase-spot');
    assert.equal(body.last, 64742.1);
    assert.equal(body.paid.txHash, TX);
    assert.equal(body.paid.scheme, 'stellar');
    assert.equal(body.paid.asset, 'XLM');
  });
});

test('a paid call with a dead feed says unavailable, and still hands over the receipt', async () => {
  const feed = createMarketFeed({ fetchJson: async () => { throw new Error('feed_timeout'); } });
  await withMeter(feed, async (base) => {
    const { status, body } = await pay(base);
    assert.equal(status, 200, 'the buyer paid; the honest answer is that the feed is down');
    assert.equal(body.source, 'unavailable');
    assert.equal('last' in body, false);
    assert.equal(body.paid.txHash, TX);
  });
});

test('/health says which feed is wired in', async () => {
  const feed = createMarketFeed({ fetchJson: async () => STATS });
  await withMeter(feed, async (base) => {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.market.source, 'coinbase-spot');
    assert.equal(health.network, NETWORK_PASSPHRASE);
  });
});

test('without a feed the meter labels its body illustrative, so it cannot pass as market data', async () => {
  await withMeter(null, async (base) => {
    const { body } = await pay(base);
    assert.equal(body.source, 'illustrative');
    assert.match(body.note, /no market feed is configured/);
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.market.source, 'illustrative');
  });
});
