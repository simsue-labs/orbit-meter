// The Stellar path is tested the way the EVM path is: every way a caller can
// lie about a payment gets its own case, and no test touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, createQuoteStore, createReceiptStore, verifyPayment } from '../src/meter.js';
import { createStellarVerifier, findPayment, toStroops, fromStroops, sameAsset } from '../src/stellar-pay.js';

const PAYEE = 'GAON7J6VGGYDZAT2LRGY6JNZSPH5CY2KTRAMTQN4HGQL4KPWLD7ZSM2I';
const PAYER = 'GBF5FZIIBWMSOWBGOQ5XURZEO6Z2K53QTG3NRACIAJOHRB6H3VOB2V5K';
const TX = 'fba6bbd2701ebd9484efd9a7d15d622e43dbea11f207e1726e8a9191ac8e7ebf';
const MEMO = '546692103bc44357';

const payment = ({ to = PAYEE, amount = '1.5000000', type = 'payment', assetType = 'native' } = {}) => ({
  type,
  to,
  from: PAYER,
  amount,
  asset_type: assetType,
  asset_code: assetType === 'native' ? undefined : 'USDC',
  asset_issuer: assetType === 'native' ? undefined : 'GISSUER',
  id: '1234',
});

const txRecord = ({ successful = true, memo = MEMO, ledger = 100 } = {}) => ({
  hash: TX,
  successful,
  memo_type: 'text',
  memo,
  ledger_attr: ledger,
  created_at: '2026-12-10T10:50:00Z',
});

// The verifier above is pinned to 1_796_900_000 = 2026-12-10T10:53:20Z, so the
// fixture transaction is three minutes old: fresh by default, stale after an
// hour, and never "in the future".
function fakeHorizon({ tx = txRecord(), ops = [payment()], head = 101, missing = false, boom = false, state = null } = {}) {
  // `state.memo` lets the HTTP tests answer with the memo of the quote the server
  // just issued, without the verifier having to know the test is watching.
  const record = () => (state ? { ...tx, get memo() { return state.memo; } } : tx);
  return {
    transactions: () => ({
      transaction: () => ({
        call: async () => {
          if (missing) {
            const err = new Error('not found');
            err.response = { status: 404 };
            throw err;
          }
          if (boom) {
            const err = new Error('down');
            err.response = { status: 503 };
            throw err;
          }
          return record();
        },
      }),
    }),
    operations: () => ({ forTransaction: () => ({ call: async () => ({ records: ops }) }) }),
    ledgers: () => ({ order: () => ({ limit: () => ({ call: async () => ({ records: [{ sequence: head }] }) }) }) }),
  };
}

const verify = (opts = {}, args = {}) =>
  createStellarVerifier({ server: fakeHorizon(opts), now: () => 1_796_900_000, ...args }).verify({
    txHash: TX,
    payee: PAYEE,
    asset: { type: 'native' },
    priceStroops: 10_000_000n,
    memo: MEMO,
    ...args.args,
  });

test('amounts are exact at 7 decimals, with no float arithmetic', () => {
  assert.equal(toStroops('1.5'), 15_000_000n);
  assert.equal(toStroops('0.0000001'), 1n);
  assert.equal(toStroops('1.0000001'), 10_000_001n);
  assert.equal(toStroops('1.00000001'), null);
  assert.equal(toStroops('abc'), null);
  assert.equal(fromStroops(15_000_000n), '1.5000000');
});

test('an asset is compared by code and issuer, not by code alone', () => {
  assert.equal(sameAsset({ asset_type: 'native' }, { type: 'native' }), true);
  assert.equal(sameAsset({ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: 'A' }, { code: 'USDC', issuer: 'A' }), true);
  assert.equal(sameAsset({ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: 'B' }, { code: 'USDC', issuer: 'A' }), false);
});

test('the successful payment to the payee is found, with the amount from the chain record', () => {
  const found = findPayment({
    transaction: txRecord(),
    operations: [payment({ to: 'GSOMEONEELSE' }), payment({ amount: '1.5000000' })],
    payee: PAYEE,
    asset: { type: 'native' },
    priceStroops: 10_000_000n,
    memo: MEMO,
  });
  assert.equal(found.ok, true);
  assert.equal(found.payment.amountStroops, '15000000');
});

test('a failed transaction is refused even when it contains a payment', async () => {
  assert.equal((await verify({ tx: txRecord({ successful: false }) })).reason, 'tx_failed');
});

test('a payment carrying a different memo is refused (it cannot fund this quote)', async () => {
  assert.equal((await verify({ tx: txRecord({ memo: 'another-memo' }) })).reason, 'memo_mismatch:another-memo');
});

test('a payment to another address is refused (payee swap)', async () => {
  assert.equal((await verify({ ops: [payment({ to: 'GSOMEONEELSE' })] })).reason, 'payment_not_found');
});

// Refused with a sharper reason than "not found": a payment did reach the payee,
// but not in an asset the quote offered.
test('a payment in another asset is refused, however large', async () => {
  const found = findPayment({
    transaction: txRecord(),
    operations: [payment({ assetType: 'credit_alphanum4', amount: '999.0000000' })],
    payee: PAYEE,
    asset: { type: 'native' },
    priceStroops: 10_000_000n,
    memo: MEMO,
  });
  assert.equal(found.reason, 'asset_not_quoted');
});

test('underpayment is measured in stroops', async () => {
  assert.equal((await verify({ ops: [payment({ amount: '0.9999999' })] })).reason, 'underpaid:0.9999999');
});

test('a payment that is not yet buried under two ledgers is refused', async () => {
  assert.equal((await verify({ head: 100 })).reason, 'not_enough_confirmations:1/2');
});

test('an old payment is refused, so a public transaction is not a reusable receipt', async () => {
  const verdict = await createStellarVerifier({
    server: fakeHorizon(),
    now: () => 1_796_900_000 + 3600,
    maxAgeSeconds: 900,
  }).verify({ txHash: TX, payee: PAYEE, asset: { type: 'native' }, priceStroops: 10_000_000n, memo: MEMO });
  assert.match(verdict.reason, /^stale_tx:/);
});

test('a transaction closed in the future is refused, not treated as fresh', async () => {
  const verdict = await createStellarVerifier({
    server: fakeHorizon({ tx: txRecord({ ...{} }) }),
    now: () => Math.floor(new Date('2026-12-10T09:00:00Z').getTime() / 1000),
  }).verify({ txHash: TX, payee: PAYEE, asset: { type: 'native' }, priceStroops: 10_000_000n, memo: MEMO });
  assert.match(verdict.reason, /^tx_timestamp_in_future:/);
});

test('a transaction whose close time cannot be read is refused', async () => {
  const verdict = await createStellarVerifier({
    server: fakeHorizon({ tx: { ...txRecord(), created_at: 'not-a-date' } }),
    now: () => 1_796_900_000,
  }).verify({ txHash: TX, payee: PAYEE, asset: { type: 'native' }, priceStroops: 10_000_000n, memo: MEMO });
  assert.equal(verdict.reason, 'tx_timestamp_unreadable');
});

test('an unknown transaction and an unreachable Horizon are told apart', async () => {
  assert.equal((await verify({ missing: true })).reason, 'tx_not_found');
  assert.match((await verify({ boom: true })).reason, /^horizon_unavailable:503/);
});

test('a malformed hash never reaches Horizon', async () => {
  let called = false;
  const verifier = createStellarVerifier({
    server: { transactions: () => { called = true; } },
  });
  const verdict = await verifier.verify({ txHash: 'nope', payee: PAYEE, priceStroops: 1n, memo: MEMO });
  assert.equal(verdict.reason, 'bad_tx_hash');
  assert.equal(called, false);
});

test('a quote survives a payment that has not reached finality, and is spent once it has', async () => {
  const quotes = createQuoteStore();
  const memo = quotes.issue({ resource: '/v1/market/BTC', priceStroops: 10_000_000n, asset: { type: 'native' } });
  assert.equal(quotes.peek(memo).ok, true);
  assert.equal(quotes.peek(memo).ok, true); // peeking twice does not burn it
  quotes.consume(memo);
  assert.equal(quotes.peek(memo).reason, 'quote_already_used');
});

test('a quote that has outlived its TTL is refused, not silently re-priced', async () => {
  let t = 1_796_900_000_000;
  const quotes = createQuoteStore({ ttlMs: 60_000, now: () => t });
  const memo = quotes.issue({ resource: '/v1/market/BTC', priceStroops: 10_000_000n, asset: { type: 'native' } });
  assert.equal(quotes.peek(memo).ok, true);
  t += 60_001;
  assert.equal(quotes.peek(memo).reason, 'quote_expired');
});

test('a quote is bound to the resource it was issued for', async () => {
  const quotes = createQuoteStore();
  const receipts = createReceiptStore();
  const memo = quotes.issue({ resource: '/v1/market/BTC', priceStroops: 10_000_000n, asset: { type: 'native' } });
  const header = Buffer.from(JSON.stringify({ txHash: TX, memo })).toString('base64');
  const verdict = await verifyPayment(header, {
    resource: '/v1/market/ETH',
    quotes,
    receipts,
    verifier: createStellarVerifier({ server: fakeHorizon(), now: () => 1_796_900_000 }),
    payee: PAYEE,
    asset: { type: 'native' },
  });
  assert.equal(verdict.reason, 'memo_bound_to_other_resource');
});

// ---- the HTTP surface -------------------------------------------------------

const paidHeader = (txHash, memo) => Buffer.from(JSON.stringify({ txHash, memo })).toString('base64');

async function withServer(opts, fn) {
  const state = { memo: MEMO };
  const server = createServer({
    verifier: createStellarVerifier({ server: fakeHorizon({ state }), now: () => 1_796_900_000 }),
    payee: PAYEE,
    log: () => {},
    ...opts,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`, state);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('402 carries the terms and a memo nonce; the memo is what pays it', async () => {
  await withServer({}, async (base) => {
    const body = await (await fetch(`${base}/v1/market/BTC`)).json();
    const term = body.accepts[0];
    assert.equal(term.scheme, 'stellar');
    assert.equal(term.maxAmountRequired, '1.00');
    assert.equal(term.payTo, PAYEE);
    assert.match(term.extra.memo, /^[0-9a-f]{16}$/);
  });
});

test('one transaction pays for one call, and the same hash is refused afterwards', async () => {
  await withServer({}, async (base, state) => {
    const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
    const memo = challenge.accepts[0].extra.memo;
    // The chain record carries whatever memo was actually sent, which is the
    // quote's nonce; the fake Horizon answers with it from here on.
    state.memo = memo;
    const first = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(TX, memo) } });
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(body.paid.txHash, TX);
    assert.equal(body.paid.amount, '1.5000000');

    const replay = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(TX, memo) } });
    assert.equal(replay.status, 402);
    assert.equal((await replay.json()).error, 'receipt_already_spent');
  });
});

test('a header without a memo is refused before Horizon is asked anything', async () => {
  await withServer({ verifier: { verify: async () => assert.fail('must not be called') } }, async (base) => {
    const header = Buffer.from(JSON.stringify({ txHash: TX })).toString('base64');
    const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': header } });
    assert.equal(res.status, 402);
    assert.equal((await res.json()).error, 'missing_memo');
  });
});
