// The quote book: the price the buyer holds, checked against a place the merchant
// cannot edit after the fact. These tests use the local backend (same rules as the
// contract, no network) and the meter's HTTP surface, so the refusal paths are
// exercised exactly as a buyer would hit them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/meter.js';
import { createStellarVerifier } from '../src/stellar-pay.js';
import {
  assetSymbol,
  resourceSymbol,
  quoteEntry,
  createLocalQuoteBook,
  describeRefusal,
} from '../src/quote-registry.js';

const PAYEE = 'GAON7J6VGGYDZAT2LRGY6JNZSPH5CY2KTRAMTQN4HGQL4KPWLD7ZSM2I';
const PAYER = 'GBF5FZIIBWMSOWBGOQ5XURZEO6Z2K53QTG3NRACIAJOHRB6H3VOB2V5K';
const TX = 'fba6bbd2701ebd9484efd9a7d15d622e43dbea11f207e1726e8a9191ac8e7ebf';
const MEMO = '546692103bc44357';
const NOW = 1_796_900_000_000; // ms — the verifier's fixture clock

const payment = ({ to = PAYEE, amount = '1.0000000' } = {}) => ({
  type: 'payment',
  to,
  from: PAYER,
  amount,
  asset_type: 'native',
  id: '1234',
});

function fakeHorizon({ head = 101, state = null, ops = [payment()] } = {}) {
  return {
    transactions: () => ({
      transaction: () => ({
        call: async () => ({
          hash: TX,
          successful: true,
          memo_type: 'text',
          get memo() {
            return state ? state.memo : MEMO;
          },
          ledger_attr: 100,
          created_at: '2026-12-10T10:50:00Z',
        }),
      }),
    }),
    operations: () => ({ forTransaction: () => ({ call: async () => ({ records: ops }) }) }),
    ledgers: () => ({ order: () => ({ limit: () => ({ call: async () => ({ records: [{ sequence: head }] }) }) }) }),
  };
}

const paidHeader = (txHash, memo) => Buffer.from(JSON.stringify({ txHash, memo })).toString('base64');

async function withServer(opts, fn) {
  const state = { memo: MEMO };
  const server = createServer({
    verifier: createStellarVerifier({ server: fakeHorizon({ state }), now: () => Math.floor(NOW / 1000) }),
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

// ---- naming: one challenge nonce, one entry per asset leg ------------------

test('a quote entry is the challenge nonce plus the asset leg, and fits a Symbol', () => {
  assert.equal(quoteEntry(MEMO, { type: 'native' }), `${MEMO}_native`);
  assert.equal(quoteEntry(MEMO, { code: 'USDC', issuer: 'GISSUER' }), `${MEMO}_usdc`);
  assert.equal(assetSymbol({ type: 'native' }), 'native');
  assert.equal(assetSymbol({ code: 'TUSDC', issuer: 'GISSUER' }), 'tusdc');
  assert.equal(resourceSymbol('/v1/market/BTC'), '_v1_market_BTC');
  assert.ok(quoteEntry(MEMO, { type: 'native' }).length <= 32);
  assert.throws(() => quoteEntry('x'.repeat(30), { type: 'native' }), /too long/);
});

test('a refusal reads as a sentence, not a code', () => {
  assert.match(describeRefusal({ reason: 'quote_amount_mismatch', asset: { type: 'native' } }), /does not match the committed price/);
  assert.match(describeRefusal({ reason: 'quote_unknown' }), /ever committed/);
  assert.match(describeRefusal({ reason: 'quote_already_paid' }), /already paid/);
  assert.match(describeRefusal({ reason: 'quote_expired' }), /expired/);
});

// ---- the book's rules (the contract's rules) -------------------------------

const menu = [
  { asset: { type: 'native' }, priceStroops: 10_000_000n, amount: '1.0000000' },
  { asset: { code: 'USDC', issuer: 'GISSUER' }, priceStroops: 1_000_000n, amount: '0.1000000' },
];

test('an opened quote checks out for the exact payment it was opened for', async () => {
  const book = createLocalQuoteBook({ now: () => NOW });
  const opened = await book.open({ nonce: MEMO, resource: '/v1/market/BTC', options: menu, expiresAt: NOW + 60_000 });
  assert.equal(opened.ok, true);
  assert.deepEqual(opened.entries, [`${MEMO}_native`, `${MEMO}_usdc`]);

  const xlm = await book.check({ nonce: MEMO, resource: '/v1/market/BTC', asset: menu[0].asset, amountStroops: 10_000_000n });
  assert.equal(xlm.ok, true);
  assert.equal(xlm.quote.amountStroops, 10_000_000n);
});

test('a second open of the same nonce cannot overwrite a price a buyer holds', async () => {
  const book = createLocalQuoteBook({ now: () => NOW });
  await book.open({ nonce: MEMO, resource: '/v1/market/BTC', options: menu, expiresAt: NOW + 60_000 });
  const again = await book.open({ nonce: MEMO, resource: '/v1/market/BTC', options: [menu[0]], expiresAt: NOW + 60_000 });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'quote_exists');
});

test('a payment for a different amount, resource or an expired quote is refused', async () => {
  const book = createLocalQuoteBook({ now: () => NOW });
  await book.open({ nonce: MEMO, resource: '/v1/market/BTC', options: menu, expiresAt: NOW + 60_000 });

  const under = await book.check({ nonce: MEMO, resource: '/v1/market/BTC', asset: menu[0].asset, amountStroops: 9_999_999n });
  assert.equal(under.reason, 'quote_amount_mismatch');

  const elsewhere = await book.check({ nonce: MEMO, resource: '/v1/deep/BTC', asset: menu[0].asset });
  assert.equal(elsewhere.reason, 'quote_resource_mismatch');

  const late = await book.check({ nonce: MEMO, resource: '/v1/market/BTC', asset: menu[0].asset, amountStroops: 10_000_000n });
  assert.equal(late.ok, true);
  const after = createLocalQuoteBook({ now: () => NOW + 60_001 });
  await after.open({ nonce: MEMO, resource: '/v1/market/BTC', options: menu, expiresAt: NOW + 60_000 });
  const expired = await after.check({ nonce: MEMO, resource: '/v1/market/BTC', asset: menu[0].asset, amountStroops: 10_000_000n });
  assert.equal(expired.reason, 'quote_expired');
});

test('settling burns the quote: one price pays for exactly one call', async () => {
  const book = createLocalQuoteBook({ now: () => NOW });
  await book.open({ nonce: MEMO, resource: '/v1/market/BTC', options: menu, expiresAt: NOW + 60_000 });
  const first = await book.settle({
    nonce: MEMO,
    resource: '/v1/market/BTC',
    asset: menu[0].asset,
    amountStroops: 10_000_000n,
    payer: PAYER,
    ledger: 6180500,
  });
  assert.equal(first.ok, true);
  const second = await book.settle({
    nonce: MEMO,
    resource: '/v1/market/BTC',
    asset: menu[0].asset,
    amountStroops: 10_000_000n,
    payer: PAYER,
    ledger: 6180501,
  });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'quote_already_paid');
});

test('an entry that was never opened is unknown, not merely unpaid', async () => {
  const book = createLocalQuoteBook({ now: () => NOW });
  const res = await book.check({ nonce: 'ffffffffffffffff', resource: '/v1/market/BTC', asset: menu[0].asset });
  assert.equal(res.reason, 'quote_unknown');
});

// ---- through the meter's HTTP surface -------------------------------------

test('the 402 commits the price, and a matching payment carries its ledger entry', async () => {
  const book = createLocalQuoteBook({ now: () => NOW });
  await withServer({ quoteBook: book }, async (base, state) => {
    const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
    const memo = challenge.accepts[0].extra.memo;
    state.memo = memo;
    // The challenge exists on chain under the nonce it was given.
    const entry = await book.check({ nonce: memo, resource: '/v1/market/BTC', asset: { type: 'native' }, amountStroops: 10_000_000n });
    assert.equal(entry.ok, true);

    const paid = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(TX, memo) } });
    assert.equal(paid.status, 200);
    const body = await paid.json();
    assert.equal(body.paid.amount, '1.0000000');
    assert.equal(body.paid.chainQuote.entry, `${memo}_native`);
    assert.equal(body.paid.chainQuote.mode, 'local');
    // And it is burned afterwards.
    assert.equal((await book.check({ nonce: memo, resource: '/v1/market/BTC', asset: { type: 'native' } })).reason, 'quote_already_paid');
  });
});

test('a price that was swapped on chain is refused with the reason, before serving', async () => {
  const book = createLocalQuoteBook({ now: () => NOW });
  await withServer({ quoteBook: book }, async (base, state) => {
    const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
    const memo = challenge.accepts[0].extra.memo;
    state.memo = memo;
    // Someone edits the committed price between the 402 and the payment: the
    // buyer holds a cheaper number than the chain now says.
    book.entries.get(`${memo}_native`).amountStroops = 1n;

    const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(TX, memo) } });
    assert.equal(res.status, 402);
    const body = await res.json();
    assert.equal(body.error, 'quote_amount_mismatch');
    assert.match(body.detail, /does not match the committed price/);
  });
});

test('a quote that is not on chain at all is refused rather than served', async () => {
  const book = createLocalQuoteBook({ now: () => NOW });
  await withServer({ quoteBook: book }, async (base, state) => {
    const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
    const memo = challenge.accepts[0].extra.memo;
    state.memo = memo;
    book.entries.delete(`${memo}_native`);
    const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(TX, memo) } });
    assert.equal(res.status, 402);
    assert.equal((await res.json()).error, 'quote_unknown');
  });
});

test('a chain outage does not swallow a paid call: it is served, marked unanchored', async () => {
  // A book whose chain is down: settle reports chain_unavailable, the buyer still
  // paid, so the data is served and the receipt says the anchor is missing.
  const flaky = {
    kind: 'stellar:down',
    open: async () => ({ ok: false, reason: 'chain_unavailable' }),
    check: async () => ({ ok: true, entry: 'x', quote: {} }),
    settle: async () => ({ ok: false, reason: 'chain_unavailable' }),
  };
  await withServer({ quoteBook: flaky }, async (base, state) => {
    const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
    const memo = challenge.accepts[0].extra.memo;
    state.memo = memo;
    const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(TX, memo) } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).paid.chainQuote, null);
  });
});

test('/health says where the price lives, so an operator can tell at a glance', async () => {
  const book = createLocalQuoteBook({ now: () => NOW });
  await withServer({ quoteBook: book }, async (base) => {
    const health = await (await fetch(`${base}/health`)).json();
    assert.match(health.quoteBook.mode, /^local/);
  });
  await withServer({}, async (base) => {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.quoteBook.mode, 'process');
  });
});

test('a challenge whose price could not reach the chain is settled the old way, not refused after payment', async () => {
  // A book whose open() fails (RPC down at challenge time): the 402 still goes out,
  // but the price is not on chain — so the meter must not refuse the paid call for a
  // missing chain entry it never wrote. It serves, and chainQuote says null.
  const book = {
    kind: 'stellar:down',
    open: async () => ({ ok: false, reason: 'chain_unavailable' }),
    check: async () => assert.fail('a quote that was never anchored must not be checked'),
    settle: async () => assert.fail('a quote that was never anchored must not be settled on chain'),
  };
  await withServer({ quoteBook: book }, async (base, state) => {
    const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
    const memo = challenge.accepts[0].extra.memo;
    state.memo = memo;
    const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(TX, memo) } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).paid.chainQuote, null);
  });
});

test('a challenge whose price did reach the chain is checked, and a missing entry is refused before serving', async () => {
  const book = createLocalQuoteBook({ now: () => NOW });
  await withServer({ quoteBook: book }, async (base, state) => {
    const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
    const memo = challenge.accepts[0].extra.memo;
    state.memo = memo;
    // The entry exists (open succeeded) but is deleted, i.e. the chain says unknown.
    book.entries.delete(`${memo}_native`);
    const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(TX, memo) } });
    assert.equal(res.status, 402);
    assert.equal((await res.json()).error, 'quote_unknown');
  });
});
