// Tests for the multi-asset menu, the receipt log and the dashboard.
// Still no network: the verifier is a function, the assets are fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { amountForUsd, resolveAsset, quoteOptions, assetLabel, toStroops, fromStroops } from '../src/assets.js';
import { createReceiptLog, summarize } from '../src/receipts.js';
import { renderDashboard, escapeHtml } from '../src/dashboard.js';
import { createServer, createQuoteStore, createReceiptStore, pickOption } from '../src/meter.js';

const PAYEE = 'GAON7J6VGGYDZAT2LRGY6JNZSPH5CY2KTRAMTQN4HGQL4KPWLD7ZSM2I';
const PAYER = 'GBF5FZIIBWMSOWBGOQ5XURZEO6Z2K53QTG3NRACIAJOHRB6H3VOB2V5K';
const TX = 'fba6bbd2701ebd9484efd9a7d15d622e43dbea11f207e1726e8a9191ac8e7ebf';

const XLM = { type: 'native', symbol: 'XLM' };
const TUSDC = { type: 'credit_alphanum4', code: 'TUSDC', issuer: 'GISSUER_T', symbol: 'TUSDC' };

test('a USD price converts to an asset amount, rounded up to the stroop', () => {
  assert.equal(amountForUsd(0.1, 1), '0.1000000');
  assert.equal(amountForUsd(0.1, 0.35), '0.2857143'); // 0.28571428… -> up
  assert.equal(amountForUsd(1, 0.35), '2.8571429');
  assert.equal(toStroops(amountForUsd(0.1, 0.35)), 2_857_143n);
  assert.throws(() => amountForUsd(0, 1), /bad usd price/);
  assert.throws(() => amountForUsd(1, 0), /bad rate/);
});

test('an asset is resolved by symbol and pinned to an issuer', () => {
  const a = resolveAsset('USDC', { env: { USDC_ISSUER: 'GISSUER' } });
  assert.equal(a.code, 'USDC');
  assert.equal(a.issuer, 'GISSUER');
  assert.throws(() => resolveAsset('NOPE', { env: {} }), /unknown asset/);
  const t = resolveAsset('TUSDC', { env: { DEMO_ISSUER: 'GDEMO' } });
  assert.equal(t.issuer, 'GDEMO');
  assert.throws(() => resolveAsset('TUSDC', { env: {} }), /DEMO_ISSUER/);
});

test('the menu skips an asset with no rate instead of quoting a zero price', () => {
  const options = quoteOptions({ usd: 0.1, assets: [XLM, TUSDC], rates: { XLM: 0.35 } });
  assert.equal(options.length, 1);
  assert.equal(assetLabel(options[0].asset), 'XLM');
  assert.throws(() => quoteOptions({ usd: 0.1, assets: [XLM], rates: {} }), /no asset has a rate/);
});

test('naming an asset the quote does not offer is refused before any chain call', () => {
  const options = [
    { asset: XLM, amount: '0.2857143', priceStroops: 2_857_143n },
    { asset: TUSDC, amount: '0.1000000', priceStroops: 1_000_000n },
  ];
  assert.equal(pickOption(options, 'TUSDC').option.asset.code, 'TUSDC');
  assert.equal(pickOption(options, 'TUSDC:GISSUER_T').option.asset.code, 'TUSDC');
  assert.equal(pickOption(options, 'EURC').reason, 'asset_not_quoted:EURC');
  const single = [options[0]];
  assert.equal(pickOption(single, undefined).option.asset.code, undefined); // old client, one option
  assert.equal(pickOption(options, undefined).ok, true); // several: let the chain decide
  assert.equal(pickOption(options, undefined).option, null);
});

test('the receipt log is append-only JSONL and survives a reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-'));
  const file = path.join(dir, 'receipts.jsonl');
  const log = createReceiptLog({ file, now: () => Date.parse('2026-12-11T00:00:00Z') });
  log.append({ resource: '/v1/market/BTC', txHash: TX, amount: '0.1', assetLabel: 'XLM', usd: 0.1, payer: PAYER });
  const again = createReceiptLog({ file });
  assert.equal(again.entries.length, 1);
  assert.equal(again.entries[0].resource, '/v1/market/BTC');
  const stats = summarize(again.entries);
  assert.equal(stats.calls, 1);
  assert.equal(stats.uniquePayers, 1);
  assert.equal(stats.byAsset.XLM.calls, 1);
  assert.ok(Math.abs(stats.usdTotal - 0.1) < 1e-9);
});

test('the dashboard escapes what came from outside and shows the numbers', () => {
  assert.equal(escapeHtml('<script>'), '&lt;script&gt;');
  const html = renderDashboard({
    stats: summarize([
      { resource: '/v1/market/<b>', at: '2026-12-11T00:00:00Z', amount: '0.1', assetLabel: 'XLM', usd: 0.1, payer: PAYER, txHash: TX },
    ]),
    entries: [{ resource: '/v1/market/<b>', at: '2026-12-11T00:00:00Z', amount: '0.1', assetLabel: 'XLM', usd: 0.1, payer: PAYER, txHash: TX }],
    merchant: PAYEE,
    network: 'Stellar testnet',
    explorerBase: 'https://stellar.expert/explorer/testnet/tx',
    generatedAt: '2026-12-11T00:00:00Z',
  });
  assert.ok(html.includes('&lt;b&gt;'));
  assert.ok(!html.includes('/v1/market/<b>'));
  assert.ok(html.includes('$0.10'));
  assert.ok(html.includes(TX));
});

async function withServer(opts, fn) {
  const server = createServer({ payee: PAYEE, log: () => {}, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const paidHeader = (txHash, memo, asset) =>
  Buffer.from(JSON.stringify(asset ? { txHash, memo, asset } : { txHash, memo })).toString('base64');

function fakeVerifier() {
  const calls = [];
  return {
    calls,
    verify: async (args) => {
      calls.push(args);
      return {
        ok: true,
        receipt: { txHash: args.txHash, memo: args.memo, amountStroops: '15000000', ledger: 123, confirmations: 3, from: PAYER },
      };
    },
  };
}

test('a 402 offers every accepted asset, all against one memo', async () => {
  const verifier = fakeVerifier();
  await withServer(
    {
      verifier,
      offers: [
        { asset: XLM, rate: 0.35 },
        { asset: TUSDC, rate: 1 },
      ],
      usdPrice: 0.1,
      usdPremiumPrice: 0.25,
    },
    async (base) => {
      const body = await (await fetch(`${base}/v1/market/BTC`)).json();
      assert.equal(body.accepts.length, 2);
      assert.deepEqual(body.accepts.map((a) => a.maxAmountRequired), ['0.2857143', '0.1000000']);
      assert.equal(new Set(body.accepts.map((a) => a.extra.memo)).size, 1);
      assert.equal(body.accepts[0].asset, 'native');
      assert.equal(body.accepts[1].asset, `TUSDC:${TUSDC.issuer}`);
    },
  );
});

test('paying in the second asset settles, and the verifier is asked for that asset', async () => {
  const verifier = fakeVerifier();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-'));
  const receiptLog = createReceiptLog({ file: path.join(dir, 'r.jsonl') });
  await withServer(
    {
      verifier,
      receiptLog,
      offers: [
        { asset: XLM, rate: 0.35 },
        { asset: TUSDC, rate: 1 },
      ],
      usdPrice: 0.1,
    },
    async (base) => {
      const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
      const memo = challenge.accepts[0].extra.memo;
      const res = await fetch(`${base}/v1/market/BTC`, {
        headers: { 'x-payment': paidHeader(TX, memo, 'TUSDC') },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.paid.asset, 'TUSDC');
      assert.equal(verifier.calls[0].asset.code, 'TUSDC');
      assert.equal(receiptLog.entries.length, 1);
      assert.equal(receiptLog.entries[0].assetLabel, 'TUSDC');
      assert.ok(Math.abs(receiptLog.entries[0].usd - 0.1) < 1e-9);
    },
  );
});

test('a buyer that names no asset still settles in the asset the chain shows', async () => {
  const verifier = fakeVerifier();
  await withServer(
    {
      verifier,
      offers: [
        { asset: XLM, rate: 0.35 },
        { asset: TUSDC, rate: 1 },
      ],
      usdPrice: 0.1,
    },
    async (base) => {
      const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
      const memo = challenge.accepts[0].extra.memo;
      const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(TX, memo) } });
      assert.equal(res.status, 200);
      // no asset named -> the verifier gets the whole menu, not one guess
      assert.equal(verifier.calls[0].assets.length, 2);
      assert.equal(verifier.calls[0].asset, undefined);
    },
  );
});

test('an asset the quote does not offer is refused without a chain call', async () => {
  const verifier = fakeVerifier();
  await withServer(
    {
      verifier,
      offers: [
        { asset: XLM, rate: 0.35 },
        { asset: TUSDC, rate: 1 },
      ],
    },
    async (base) => {
      const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
      const memo = challenge.accepts[0].extra.memo;
      const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(TX, memo, 'EURC') } });
      assert.equal(res.status, 402);
      assert.equal((await res.json()).error, 'asset_not_quoted:EURC');
      assert.equal(verifier.calls.length, 0);
    },
  );
});

test('/stats and / never fail on a fresh meter', async () => {
  const verifier = fakeVerifier();
  await withServer({ verifier, offers: [{ asset: XLM, rate: 0.35 }], receiptLog: createReceiptLog({}) }, async (base) => {
    const stats = await (await fetch(`${base}/stats`)).json();
    assert.equal(stats.calls, 0);
    assert.equal(stats.payee, PAYEE);
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Orbit Meter/);
  });
});

test('amounts never lose a stroop on the round trip', () => {
  for (const usd of [0.01, 0.1, 0.25, 1, 3.33]) {
    for (const rate of [0.35, 1, 1.08, 4200]) {
      const amount = amountForUsd(usd, rate);
      assert.equal(fromStroops(toStroops(amount)), amount);
      assert.ok(Number(amount) * rate >= usd - 1e-12); // never undercharges
    }
  }
});

// ---- live rates -------------------------------------------------------------

import { createRateDesk } from '../src/rates.js';

const feedOk = (amount) => async () => ({ ok: true, json: async () => ({ data: { amount } }) });

test('a live rate replaces the static one and reports its source and age', async () => {
  let t = 1_000_000;
  const desk = createRateDesk({ fallback: { XLM: 0.35 }, fetchImpl: feedOk('0.42'), now: () => t });
  await desk.refresh();
  const r = desk.rateFor('XLM');
  assert.equal(r.rate, 0.42);
  assert.equal(r.source, 'feed');
  assert.equal(r.ageSeconds, 0);
  t += 30_000;
  assert.equal(desk.rateFor('XLM').ageSeconds, 30);
});

test('a failed feed keeps the last good rate, labelled, and never crashes the quote', async () => {
  let t = 1_000_000;
  const desk = createRateDesk({
    fallback: { XLM: 0.35 },
    fetchImpl: async () => {
      throw new Error('down');
    },
    now: () => t,
  });
  await desk.refresh();
  const r = desk.rateFor('XLM');
  assert.equal(r.rate, 0.35);
  assert.equal(r.source, 'fallback');
});

test('the desk refreshes only when the cache is stale', async () => {
  let calls = 0;
  let t = 1_000_000;
  const desk = createRateDesk({
    fallback: { XLM: 0.35 },
    ttlMs: 60_000,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, json: async () => ({ data: { amount: '0.4' } }) };
    },
    now: () => t,
  });
  await desk.refresh();
  await desk.refresh();
  assert.equal(calls, 1);
  t += 61_000;
  await desk.refresh();
  assert.equal(calls, 2);
});

test('a quote uses the live rate when the desk has one', async () => {
  const desk = createRateDesk({ fallback: { XLM: 0.35 }, fetchImpl: feedOk('0.5'), now: () => 1 });
  await desk.refresh();
  const verifier = fakeVerifier();
  await withServer(
    { verifier, offers: [{ asset: XLM, rate: 0.35 }], rateDesk: desk, usdPrice: 0.1 },
    async (base) => {
      const body = await (await fetch(`${base}/v1/market/BTC`)).json();
      assert.equal(body.accepts[0].maxAmountRequired, '0.2000000'); // 0.10 / 0.50
      const health = await (await fetch(`${base}/health`)).json();
      assert.equal(health.rates.XLM.source, 'feed');
    },
  );
});

test('the 402 terms ride in a PAYMENT-REQUIRED header as well as the body', async () => {
  const verifier = fakeVerifier();
  await withServer({ verifier, offers: [{ asset: XLM, rate: 0.35 }] }, async (base) => {
    const res = await fetch(`${base}/v1/market/BTC`);
    assert.equal(res.status, 402);
    const body = await res.json();
    const header = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString('utf8'));
    assert.deepEqual(header.accepts[0].extra.memo, body.accepts[0].extra.memo);
    assert.equal(header.accepts[0].maxAmountRequired, body.accepts[0].maxAmountRequired);
  });
});

test('a paid call returns a PAYMENT-RESPONSE header with the settlement', async () => {
  const verifier = fakeVerifier();
  await withServer({ verifier, offers: [{ asset: XLM, rate: 0.35 }] }, async (base) => {
    const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
    const memo = challenge.accepts[0].extra.memo;
    const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(TX, memo) } });
    assert.equal(res.status, 200);
    const receipt = JSON.parse(Buffer.from(res.headers.get('payment-response'), 'base64').toString('utf8'));
    assert.equal(receipt.success, true);
    assert.equal(receipt.txHash, TX);
  });
});

test('an on-chain oracle outranks the web feed, and a dead oracle falls back to it', async () => {
  let t = 1_000_000;
  const desk = createRateDesk({
    fallback: { XLM: 0.35 },
    oracle: async () => ({ rate: 0.2, timestamp: 999_000 }),
    fetchImpl: feedOk('0.5'),
    now: () => t,
  });
  await desk.refresh();
  assert.equal(desk.rateFor('XLM').source, 'oracle');
  assert.equal(desk.rateFor('XLM').rate, 0.2);

  const broken = createRateDesk({
    fallback: { XLM: 0.35 },
    oracle: async () => {
      throw new Error('rpc down');
    },
    fetchImpl: feedOk('0.5'),
    now: () => t,
  });
  await broken.refresh();
  assert.equal(broken.rateFor('XLM').source, 'feed');
  assert.equal(broken.rateFor('XLM').rate, 0.5);
});

test('a bad oracle answer is not believed', async () => {
  let t = 1_000_000;
  const desk = createRateDesk({
    fallback: { XLM: 0.35 },
    oracle: async () => ({ rate: 0 }),
    fetchImpl: async () => {
      throw new Error('no web either');
    },
    now: () => t,
  });
  await desk.refresh();
  assert.equal(desk.rateFor('XLM').source, 'fallback');
  assert.equal(desk.rateFor('XLM').rate, 0.35);
});

// ---- Reflector argument encoding (offline; the read itself is exercised live) --
import { assetArg, REFLECTOR } from '../src/reflector.js';

test('the Reflector asset argument is the contract-type enum Stellar expects', () => {
  // The SDK wraps each ScVal: `.value` is the vector (an array), and each element's
  // `.value` is the raw xdr value that answers sym().
  const v = assetArg('XLM').value; // the vector, as an array of ScVal wrappers
  assert.equal(v.length, 2);
  assert.equal(v[0].value, 'Other'); // a symbol ScVal unwraps to its string
  assert.equal(v[1].value, 'XLM');
  // The feed IDs are pinned in the source; a typo here would silently quote nothing.
  assert.match(REFLECTOR.testnet.cex, /^C[A-Z2-7]{55}$/);
  assert.equal(REFLECTOR.mainnet.cex, 'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN');
});

// ---- the buyer agent -------------------------------------------------------
import { chooseAccept, buy } from '../src/agent.js';

const acceptsFixture = [
  { scheme: 'stellar', asset: 'native', maxAmountRequired: '0.8453683', payTo: PAYEE, extra: { memo: 'aaaaaaaaaaaaaaaa' } },
  { scheme: 'stellar', asset: `TUSDC:GISSUER_T`, maxAmountRequired: '0.1000000', payTo: PAYEE, extra: { memo: 'aaaaaaaaaaaaaaaa' } },
];

test('the agent picks the cheapest asset by USD, not by unit count', () => {
  // 0.8453683 XLM at $0.118 = $0.09975, a hair under 0.10 TUSDC.
  const cheapXlm = chooseAccept(acceptsFixture, { rates: { XLM: 0.118, TUSDC: 1 }, maxUsd: 1 });
  assert.equal(cheapXlm.asset.type, 'native');
  assert.ok(Math.abs(cheapXlm.usd - 0.0998) < 0.001);
  // When XLM is worth more, the same quote flips to the token.
  const cheapToken = chooseAccept(acceptsFixture, { rates: { XLM: 0.2, TUSDC: 1 }, maxUsd: 1 });
  assert.equal(cheapToken.asset.code, 'TUSDC');
});

test('the agent refuses when the only assets are above its ceiling or not held', () => {
  const rates = { XLM: 0.118, TUSDC: 1 };
  assert.equal(chooseAccept(acceptsFixture, { rates, maxUsd: 0.05 }), null);
  assert.equal(chooseAccept(acceptsFixture, { rates, maxUsd: 1, held: new Set(['native']) }).asset.type, 'native');
  assert.equal(chooseAccept([], { rates }), null);
});

test('buy reads the challenge, pays once and reads the data; a rejection surfaces as a reason', async () => {
  const calls = [];
  let state = 'challenge';
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (!opts.headers) {
      return { status: 402, json: async () => ({ accepts: acceptsFixture }) };
    }
    state = 'open';
    return { status: 200, json: async () => ({ symbol: 'BTC', paid: { txHash: 'abc' } }) };
  };
  let paid = 0;
  const pay = async () => {
    paid += 1;
    return TX;
  };
  const res = await buy('http://x/v1/market/BTC', {
    keypair: { publicKey: () => PAYER },
    rates: { XLM: 0.118, TUSDC: 1 },
    maxUsd: 1,
    fetchImpl,
    pay,
  });
  assert.equal(res.ok, true);
  assert.equal(paid, 1);
  assert.equal(state, 'open');
  assert.equal(res.receipt.asset, 'XLM'); // cheapest of the two
  assert.equal(calls.length, 2);

  const refused = await buy('http://x/v1/market/BTC', {
    keypair: { publicKey: () => PAYER },
    rates: { XLM: 0.118, TUSDC: 1 },
    maxUsd: 0.01,
    fetchImpl,
    pay,
  });
  assert.equal(refused.reason, 'no_acceptable_asset');
  assert.equal(paid, 1); // nothing was sent for a price it refused
});

test('a dry run quotes without paying', async () => {
  const fetchImpl = async () => ({ status: 402, json: async () => ({ accepts: acceptsFixture }) });
  const res = await buy('http://x/v1/market/BTC', {
    rates: { XLM: 0.118, TUSDC: 1 },
    maxUsd: 1,
    fetchImpl,
    pay: async () => assert.fail('must not pay in a dry run'),
  });
  assert.equal(res.dryRun, true);
  assert.equal(res.wouldPay.asset, 'XLM');
});

// ---- receipts that survive a restart ---------------------------------------
test('a spent hash is still spent after the process restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-spent-'));
  const file = path.join(dir, 'spent.jsonl');
  const before = createReceiptStore({ file, now: () => 1_000 });
  assert.equal(before.reserve(TX, '/v1/market/BTC').ok, true);
  before.commit(TX);
  // A new process reads the same file.
  const after = createReceiptStore({ file, now: () => 2_000 });
  assert.equal(after.wasSpent(TX, '/v1/market/BTC'), 'receipt_already_spent');
  assert.equal(after.wasSpent(TX, '/v1/deep/BTC'), 'receipt_bound_to_other_resource');
});

test('an in-flight hash is not persisted, so a crashed attempt can be retried', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-inflight-'));
  const file = path.join(dir, 'spent.jsonl');
  const store = createReceiptStore({ file, now: () => 1_000 });
  store.reserve(TX, '/v1/market/BTC');
  store.release(TX); // the payment never reached finality
  const after = createReceiptStore({ file, now: () => 2_000 });
  assert.equal(after.wasSpent(TX, '/v1/market/BTC'), null);
});

// ---- the sparkline ----------------------------------------------------------
import { hourlySeries, sparkline } from '../src/receipts.js';

test('the hourly series buckets by hour and fills the gaps with zeroes', () => {
  const now = Date.parse('2026-12-11T01:30:00Z');
  const entries = [
    { at: '2026-12-11T01:05:00Z' },
    { at: '2026-12-11T01:25:00Z' },
    { at: '2026-12-10T23:10:00Z' },
    { at: '2026-01-01T00:00:00Z' }, // outside the window
  ];
  const series = hourlySeries(entries, { hours: 3, now: () => now });
  // Window is 23:00, 00:00, 01:00; now is 01:30 so the last bucket is 01:00.
  assert.deepEqual(series, [1, 0, 2]);
});

// ---- adversarial input ------------------------------------------------------
test('a memo longer than a Stellar text memo cannot be used', async () => {
  const verifier = fakeVerifier();
  await withServer({ verifier, offers: [{ asset: XLM, rate: 0.35 }] }, async (base) => {
    const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
    const long = 'x'.repeat(29); // 28 bytes is the Stellar limit for a text memo
    const header = Buffer.from(JSON.stringify({ txHash: TX, memo: long })).toString('base64');
    const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': header } });
    assert.equal(res.status, 402);
    assert.equal((await res.json()).error, 'missing_memo');
    assert.equal(verifier.calls.length, 0);
  });
});

test('a garbage payment header is refused without reaching the chain', async () => {
  const verifier = fakeVerifier();
  await withServer({ verifier, offers: [{ asset: XLM, rate: 0.35 }] }, async (base) => {
    const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': 'not-base64-json' } });
    assert.equal(res.status, 402);
    assert.equal((await res.json()).error, 'malformed_payment');
    assert.equal(verifier.calls.length, 0);
  });
});

test('an absurd price cannot be quoted: only configured list prices are used', async () => {
  const verifier = fakeVerifier();
  await withServer({ verifier, offers: [{ asset: XLM, rate: 0.35 }], usdPrice: 0.1 }, async (base) => {
    // The resource name is data, never a price: /v1/market/BTC?price=0 must not change it.
    const body = await (await fetch(`${base}/v1/market/BTC?price=0&usd=0`)).json();
    assert.equal(body.accepts[0].maxAmountRequired, '0.2857143');
  });
});

test('a resource that is not one of ours is a 404, not a quote', async () => {
  const verifier = fakeVerifier();
  await withServer({ verifier, offers: [{ asset: XLM, rate: 0.35 }] }, async (base) => {
    assert.equal((await fetch(`${base}/v1/free/BTC`)).status, 404);
    assert.equal((await fetch(`${base}/v1/market/${'A'.repeat(40)}`)).status, 404);
    assert.equal(verifier.calls.length, 0);
  });
});

test('a huge amount is compared as an integer, not a float', () => {
  // 2^53 + 1 stroops would round if anyone used Number arithmetic.
  assert.equal(toStroops('9007199254740993.0000000'), 90071992547409930000000n);
  assert.ok(toStroops('9007199254740993.0000000') > toStroops('9007199254740992.0000000'));
});

// ---- the agent's reasons, not just its choice ------------------------------

import { explainChoice } from '../src/agent.js';

test('every price the agent refuses gets a named reason', () => {
  const accepts = [
    { asset: 'native', maxAmountRequired: '0.5', extra: {} },
    { asset: 'TUSDC:GISSUER', maxAmountRequired: '1', extra: {} },
    { asset: 'WEIRD', maxAmountRequired: '1', extra: {} },
  ];
  const rates = { XLM: 0.1, TUSDC: 1 };
  const { chosen, refusals } = explainChoice(accepts, { budgetUsd: 0.08, rates, maxUsd: 1 });
  // 0.5 XLM at $0.10 is $0.05, which fits $0.08 — so the XLM leg is bought…
  assert.equal(chosen.asset.type, 'native');
  // …while the $1 TUSDC leg is over the remaining budget and WEIRD cannot be parsed.
  assert.deepEqual(refusals.map((r) => r.reason).sort(), ['bad_asset', 'over_budget']);
});

test('a per-call ceiling and a remaining budget are different refusals', () => {
  const accepts = [{ asset: 'native', maxAmountRequired: '2' }]; // $0.20 at XLM $0.10
  const rates = { XLM: 0.1 };
  const ceiling = explainChoice(accepts, { budgetUsd: 1, rates, maxUsd: 0.15 });
  assert.equal(ceiling.refusals[0].reason, 'too_expensive');
  assert.equal(ceiling.refusals[0].ceilingUsd, 0.15);
  const budget = explainChoice(accepts, { budgetUsd: 0.15, rates, maxUsd: 1 });
  assert.equal(budget.refusals[0].reason, 'over_budget');
  assert.equal(budget.refusals[0].budgetUsd, 0.15);
});

test('an asset the agent does not hold, or cannot price, is refused by name', () => {
  const accepts = [
    { asset: 'native', maxAmountRequired: '0.1' },
    { asset: 'TUSDC:GISSUER', maxAmountRequired: '0.1' },
    { asset: 'EURC:GISSUER2', maxAmountRequired: '0.1' },
  ];
  const { chosen, refusals } = explainChoice(accepts, {
    budgetUsd: 1,
    rates: { XLM: 0.1, TUSDC: 1 },
    held: new Set(['native']),
    maxUsd: 1,
  });
  assert.equal(chosen.asset.type, 'native');
  assert.deepEqual(refusals.map((r) => r.reason).sort(), ['asset_not_held', 'asset_not_held']);
});

test('the cheapest affordable price wins, and the rest are kept as candidates', () => {
  const accepts = [
    { asset: 'native', maxAmountRequired: '1' },
    { asset: 'TUSDC:GISSUER', maxAmountRequired: '0.05' },
  ];
  const { chosen, candidates } = explainChoice(accepts, { budgetUsd: 1, rates: { XLM: 0.1, TUSDC: 1 }, maxUsd: 1 });
  assert.equal(chosen.asset.symbol, 'TUSDC');
  assert.equal(candidates.length, 2);
});

test('a three-asset menu prices every leg and names each one the same way back', () => {
  const TEURC = { type: 'credit_alphanum4', code: 'TEURC', issuer: 'GISSUER_T', symbol: 'TEURC' };
  const options = quoteOptions({ usd: 0.25, assets: [XLM, TUSDC, TEURC], rates: { XLM: 0.5, TUSDC: 1, TEURC: 1 } });
  assert.deepEqual(options.map((o) => assetLabel(o.asset)), ['XLM', 'TUSDC', 'TEURC']);
  // 0.25 USD buys 0.5 XLM at $0.50, and 0.25 of a dollar-par token.
  assert.equal(options[0].amount, '0.5000000');
  assert.equal(options[1].amount, '0.2500000');
  assert.equal(options[2].amount, '0.2500000');
  // A buyer names the leg it paid; a menu of three still resolves by label.
  for (const label of ['XLM', 'TUSDC', 'TEURC']) assert.equal(pickOption(options, label).ok, true);
  assert.equal(pickOption(options, 'EURC').reason, 'asset_not_quoted:EURC');
});
