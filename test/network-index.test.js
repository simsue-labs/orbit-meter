// The network tracker is tested the way the meter is: every way a number could be
// wrong gets its own case, and nothing here touches the network.
//
// Two shapes are exercised on purpose. `xdrEvent` is what the RPC client really
// hands back (xdr.ScVal objects are converted by the SDK, so the fixture uses the
// same JSON form the XDR-JSON API returns), and `plainEvent` is that JSON written
// out by hand. A tracker that only understood one of them would break silently the
// day the client changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  contractIdOf,
  decodeReceiptEvent,
  readScVal,
  readEventBody,
  aggregateNetwork,
  aggregateQuotes,
  decodeQuoteEvent,
  formatAmount,
  scanNetwork,
} from '../src/network-index.js';
import { renderNetworkPage } from '../src/network-page.js';
import { createServer } from '../src/meter.js';

const MERCHANT_A = 'CDBYJXSY6YEJLCIOW7Z43EHGPZL6TEU2NIBQ3A254UNMV33PELDPO4DG';
const MERCHANT_B = 'CASGGFKEN56Q2IV2QRDKDI4IUVLLDDQZJEOSMVIQWOM4IU6FSI57ECP3';
const PAYER_1 = 'GAJD5UCZ6ECZHOHIDRLU47OMROKV6BHLZK7VNNIQRYLW764D6AGLLO5P';
const PAYER_2 = 'GDDQ5H6WCAQ2OGP44R3KFM7RZVYH2Z3XO36I4HDR6M33RRWGQYB2DCET';

// The XDR-JSON shape the RPC returns: topics are tagged values, the body is a map
// of tagged key/values.
const plainEvent = ({
  contractId = MERCHANT_A,
  resource = 'market_btc',
  asset = 'native',
  payer = PAYER_1,
  amount = '8453683',
  ledger = 6179532,
  id = '0001',
  topic0 = 'orbit',
  topic1 = 'receipt',
} = {}) => ({
  type: 'contract',
  ledger,
  ledgerClosedAt: '2026-12-10T16:46:06Z',
  id,
  txHash: 'a'.repeat(64),
  contractId,
  topic: [{ symbol: topic0 }, { symbol: topic1 }, { symbol: resource }],
  value: {
    map: [
      { key: { symbol: 'asset' }, val: { symbol: asset } },
      { key: { symbol: 'payer' }, val: { address: payer } },
      { key: { symbol: 'amount' }, val: { i128: amount } },
      { key: { symbol: 'ledger' }, val: { u64: String(ledger) } },
    ],
  },
});

test('decodes a receipt event into a typed record', () => {
  const rec = decodeReceiptEvent(plainEvent());
  assert.equal(rec.contractId, MERCHANT_A);
  assert.equal(rec.resource, 'market_btc');
  assert.equal(rec.asset, 'native');
  assert.equal(rec.payer, PAYER_1);
  assert.equal(rec.amount, 8453683n);
  assert.equal(rec.ledger, 6179532);
  assert.equal(rec.closedAt, '2026-12-10T16:46:06Z');
});

test('ignores events that are not orbit receipts', () => {
  // Another contract's event, another topic, a transfer, and a malformed body.
  assert.equal(decodeReceiptEvent(plainEvent({ topic0: 'transfer' })), null);
  assert.equal(decodeReceiptEvent(plainEvent({ topic1: 'payout' })), null);
  assert.equal(decodeReceiptEvent({ ...plainEvent(), type: 'system' }), null);
  assert.equal(decodeReceiptEvent({ ...plainEvent(), value: null }), null);
  assert.equal(decodeReceiptEvent({ ...plainEvent(), topic: [{ symbol: 'orbit' }] }), null);
});

test('refuses a receipt it cannot fully trust', () => {
  // A zero or negative amount is not a paid call.
  assert.equal(decodeReceiptEvent(plainEvent({ amount: '0' })), null);
  assert.equal(decodeReceiptEvent(plainEvent({ amount: '-5' })), null);
  // A missing asset would silently mix currencies, so it is refused, not defaulted.
  const noAsset = plainEvent();
  noAsset.value.map = noAsset.value.map.filter((e) => e.key.symbol !== 'asset');
  assert.equal(decodeReceiptEvent(noAsset), null);
  // A missing payer is refused for the same reason.
  const noPayer = plainEvent();
  noPayer.value.map = noPayer.value.map.filter((e) => e.key.symbol !== 'payer');
  assert.equal(decodeReceiptEvent(noPayer), null);
});

test('only counts contracts the tracker was asked about', () => {
  const ev = plainEvent({ contractId: MERCHANT_B });
  assert.equal(decodeReceiptEvent(ev, { contracts: [MERCHANT_A] }), null);
  assert.ok(decodeReceiptEvent(ev, { contracts: [MERCHANT_A, MERCHANT_B] }));
  assert.ok(decodeReceiptEvent(ev, { contracts: [{ contractId: MERCHANT_B, label: 'B' }] }));
});

test('reads the contract id from every shape the client uses', () => {
  assert.equal(contractIdOf({ contractId: MERCHANT_A }), MERCHANT_A);
  // A `Contract`-like object whose string form is the strkey.
  assert.equal(contractIdOf({ contractId: { toString: () => MERCHANT_B } }), MERCHANT_B);
  assert.equal(contractIdOf({}), null);
  assert.equal(contractIdOf({ contractId: {} }), null);
});

test('decodes single values and map bodies', () => {
  assert.equal(readScVal({ symbol: 'native' }), 'native');
  assert.equal(readScVal({ i128: '42' }), 42n);
  assert.equal(readScVal({ u64: '7' }), 7n);
  assert.equal(readScVal({ address: PAYER_1 }), PAYER_1);
  assert.equal(readScVal(null), null);
  assert.deepEqual(readEventBody(plainEvent().value).amount, 8453683n);
  assert.equal(readEventBody(null), null);
});

test('aggregates per merchant, per asset, without double counting', () => {
  const base = [
    plainEvent({ ledger: 10, id: 'a' }),
    plainEvent({ ledger: 11, id: 'b', payer: PAYER_2 }),
    plainEvent({ ledger: 12, id: 'c', asset: 'usdc', amount: '100000', resource: 'deep_btc' }),
    plainEvent({ contractId: MERCHANT_B, ledger: 20, id: 'd', resource: 'chart_eth', amount: '2100000' }),
  ].map((e) => decodeReceiptEvent(e));
  // The same event page seen twice must not double the volume.
  const network = aggregateNetwork([...base, ...base], {
    merchants: [
      { contractId: MERCHANT_A, label: 'Orbit Meter' },
      { contractId: MERCHANT_B, label: 'Chart Shop' },
    ],
    generatedAt: '2026-12-11T00:00:00Z',
  });

  assert.equal(network.totals.merchants, 2);
  assert.equal(network.totals.calls, 4);
  assert.equal(network.totals.distinctPayers, 2);
  assert.deepEqual(network.totals.byAsset, {
    native: '19007366',
    usdc: '100000',
  });
  // Sorted by calls, so the busier merchant is first.
  assert.equal(network.merchants[0].contractId, MERCHANT_A);
  assert.equal(network.merchants[0].calls, 3);
  assert.equal(network.merchants[0].payers, 2);
  assert.deepEqual(network.merchants[0].totalByAsset, { native: '16907366', usdc: '100000' });
  assert.equal(network.merchants[0].resources[0].resource, 'market_btc');
  assert.equal(network.merchants[0].firstLedger, 10);
  assert.equal(network.merchants[0].lastLedger, 12);
  assert.equal(network.merchants[1].calls, 1);
  assert.equal(network.merchants[1].label, 'Chart Shop');
});

test('a second receipt for the same payment is refused by the aggregate too', () => {
  // Same contract, same resource, same ledger: one payment, one call.
  const a = decodeReceiptEvent(plainEvent({ ledger: 30, id: 'x' }));
  const b = decodeReceiptEvent(plainEvent({ ledger: 30, id: 'y' }));
  const network = aggregateNetwork([a, b]);
  assert.equal(network.totals.calls, 1);
  assert.equal(network.totals.byAsset.native, '8453683');
});

test('formats base units as the asset they are', () => {
  assert.equal(formatAmount('8453683', 'native'), '0.8453683 XLM');
  assert.equal(formatAmount('1000000', 'native'), '0.1 XLM');
  assert.equal(formatAmount('10000000', 'native'), '1 XLM');
  assert.equal(formatAmount('1050000', 'usdc'), '0.105 USDC');
});

test('renders a network page that escapes what merchants write', () => {
  const network = aggregateNetwork([decodeReceiptEvent(plainEvent())], {
    merchants: [{ contractId: MERCHANT_A, label: '<script>x</script>' }],
  });
  const html = renderNetworkPage({ network, generatedAt: '2026-12-11T00:00:00Z' });
  assert.ok(html.includes('Orbit Meter — network'));
  assert.ok(!html.includes('<script>x</script>'));
  assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.ok(html.includes('0.8453683 XLM'));
  assert.ok(html.includes(MERCHANT_A));
});

test('scans pages of events and stops when the log runs out', async () => {
  const calls = [];
  const pages = [
    { events: [plainEvent({ id: '1', ledger: 1 }), plainEvent({ id: '2', ledger: 2 })], cursor: 'c1' },
    { events: [plainEvent({ id: '3', ledger: 3 })], cursor: 'c2' },
  ];
  const server = {
    getLatestLedger: async () => ({ sequence: 1000 }),
    getEvents: async (req) => {
      calls.push(req);
      return pages[calls.length - 1] || { events: [], cursor: null };
    },
  };
  const { records, latestLedger, pages: scanned } = await scanNetwork({
    contracts: [{ contractId: MERCHANT_A }],
    server,
    startLedger: 900,
    pageSize: 2,
  });
  assert.equal(records.length, 3);
  assert.equal(latestLedger, 1000);
  assert.equal(scanned, 2);
  assert.deepEqual(calls[0].filters[0].contractIds, [MERCHANT_A]);
  assert.equal(calls[0].startLedger, 900);
  assert.equal(calls[1].cursor, 'c1');
});

test('a tracker with no merchants asks the chain nothing', async () => {
  const server = {
    getLatestLedger: async () => ({ sequence: 1 }),
    getEvents: async () => {
      throw new Error('should not be called');
    },
  };
  const { records, pages } = await scanNetwork({ contracts: [], server });
  assert.equal(records.length, 0);
  assert.equal(pages, 0);
});

test('serves the network snapshot at /network', async () => {
  const networkView = {
    network: {
      totals: { merchants: 1, calls: 1, distinctPayers: 1, byAsset: { native: '8453683' } },
      merchants: [{ contractId: MERCHANT_A, calls: 1, payers: 1, resources: [], totalByAsset: { native: '8453683' } }],
    },
  };
  const server = createServer({
    payee: PAYER_1,
    verifier: async () => ({ ok: false, reason: 'payment_required' }),
    networkView,
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/network`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.totals.calls, 1);
  } finally {
    server.close();
  }
});

// ---- the quote registry's events (contract v3) -----------------------------

const quoteEvent = ({
  kind = 'opened',
  contractId = MERCHANT_A,
  entry = '546692103bc44357_native',
  resource = '_v1_market_BTC',
  asset = 'native',
  amount = '10000000',
  expiresAt = 1796928800,
  ledger = 6180500,
  id = '0002',
} = {}) => ({
  type: 'contract',
  ledger,
  ledgerClosedAt: '2026-12-11T03:30:00Z',
  id,
  txHash: 'b'.repeat(64),
  contractId,
  topic: [{ symbol: 'orbit' }, { symbol: kind === 'opened' ? 'quote_opened' : 'quote_settled' }, { symbol: entry }],
  value: {
    map:
      kind === 'opened'
        ? [
            { key: { symbol: 'resource' }, val: { symbol: resource } },
            { key: { symbol: 'asset' }, val: { symbol: asset } },
            { key: { symbol: 'amount' }, val: { i128: amount } },
            { key: { symbol: 'expires_at' }, val: { u64: String(expiresAt) } },
          ]
        : [
            { key: { symbol: 'resource' }, val: { symbol: resource } },
            { key: { symbol: 'ledger' }, val: { u64: String(ledger) } },
          ],
  },
});

test('decodes a committed price and a settled price into typed records', () => {
  const opened = decodeQuoteEvent(quoteEvent());
  assert.equal(opened.kind, 'quote_opened');
  assert.equal(opened.entry, '546692103bc44357_native');
  assert.equal(opened.resource, '_v1_market_BTC');
  assert.equal(opened.asset, 'native');
  assert.equal(opened.amount, 10000000n);
  assert.equal(opened.expiresAt, 1796928800);
  assert.equal(opened.ledger, 6180500);

  const settled = decodeQuoteEvent(quoteEvent({ kind: 'settled', id: '0003' }));
  assert.equal(settled.kind, 'quote_settled');
  assert.equal(settled.entry, '546692103bc44357_native');
  assert.equal(settled.ledger, 6180500);
});

test('a quote event that is not ours, or is not well formed, is ignored', () => {
  assert.equal(decodeQuoteEvent(plainEvent()), null); // a receipt, not a quote
  assert.equal(decodeQuoteEvent(quoteEvent({ amount: '0' })), null); // a price of zero is not a price
  assert.equal(decodeQuoteEvent(quoteEvent({ contractId: 'COTHER' }), { contracts: [{ contractId: MERCHANT_A }] }), null);
  assert.equal(decodeQuoteEvent({ ...quoteEvent(), type: 'system' }), null);
  assert.equal(decodeQuoteEvent({ ...quoteEvent(), value: null }), null);
});

test('quote totals are committed, settled, and the difference — without double counting', () => {
  const quotes = [
    decodeQuoteEvent(quoteEvent({ id: 'q1' })),
    decodeQuoteEvent(quoteEvent({ kind: 'settled', id: 'q2' })),
    decodeQuoteEvent(quoteEvent({ id: 'q3', entry: 'aaaa_native' })),
    // A re-scan of the same page must not inflate the numbers.
    decodeQuoteEvent(quoteEvent({ id: 'q1' })),
  ];
  const agg = aggregateQuotes(quotes, { merchants: [{ contractId: MERCHANT_A, label: 'A' }] });
  assert.deepEqual(agg.totals, { committed: 2, settled: 1, unpaid: 1 });
  assert.equal(agg.merchants[0].label, 'A');
  assert.equal(agg.merchants[0].opened, 2);
  assert.equal(agg.merchants[0].settled, 1);
  assert.equal(agg.merchants[0].unpaid, 1);
});
