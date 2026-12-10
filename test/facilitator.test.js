// The facilitator: verify (repeatable) and settle (once), over the same chain
// verifier the meter uses. No network here: the verifier is a function.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFacilitator, parseRequirementAsset, FACILITATOR_VERSION } from '../src/facilitator.js';
import { createServer, createQuoteStore, createReceiptStore } from '../src/meter.js';
import { NETWORK_PASSPHRASE, toStroops } from '../src/stellar-pay.js';

const PAYEE = 'GAON7J6VGGYDZAT2LRGY6JNZSPH5CY2KTRAMTQN4HGQL4KPWLD7ZSM2I';
const OTHER_MERCHANT = `G${'A'.repeat(55)}`; // valid shape: another merchant's address
const PAYER = 'GBF5FZIIBWMSOWBGOQ5XURZEO6Z2K53QTG3NRACIAJOHRB6H3VOB2V5K';
const TX = 'fba6bbd2701ebd9484efd9a7d15d622e43dbea11f207e1726e8a9191ac8e7ebf';
const TX2 = 'aa11bbd2701ebd9484efd9a7d15d622e43dbea11f207e1726e8a9191ac8e7ebf';

const XLM = { type: 'native', symbol: 'XLM' };
const TUSDC = { type: 'credit_alphanum4', code: 'TUSDC', issuer: 'GISSUER_T', symbol: 'TUSDC' };

function fakeVerifier({ amountStroops = '15000000', ok = true } = {}) {
  const calls = [];
  return {
    calls,
    verify: async (args) => {
      calls.push(args);
      if (!ok) return { ok: false, reason: 'underpaid:0.1' };
      return {
        ok: true,
        receipt: {
          txHash: args.txHash,
          memo: args.memo,
          amountStroops,
          ledger: 6179000,
          confirmations: 3,
          from: PAYER,
          asset: args.asset || XLM,
        },
      };
    },
  };
}

const statelessBody = ({ txHash = TX, payTo = OTHER_MERCHANT, amount = '1.5', asset = 'native', memo = 'memo-1' } = {}) => ({
  x402Version: 2,
  paymentPayload: { scheme: 'stellar', network: NETWORK_PASSPHRASE, payload: { txHash, memo } },
  paymentRequirements: {
    scheme: 'stellar',
    network: NETWORK_PASSPHRASE,
    resource: 'https://shop.example/chart/BTC',
    payTo,
    maxAmountRequired: amount,
    asset,
    extra: { memo },
  },
});

test('the facilitator announces the scheme and network it speaks', () => {
  const fac = createFacilitator({ verifier: fakeVerifier(), receipts: createReceiptStore() });
  const s = fac.supported();
  assert.equal(s.x402Version, FACILITATOR_VERSION);
  assert.equal(s.kinds.length, 1);
  assert.equal(s.kinds[0].scheme, 'stellar');
  assert.equal(s.kinds[0].network, NETWORK_PASSPHRASE);
});

test('an asset label is parsed the way a 402 writes it', () => {
  assert.deepEqual(parseRequirementAsset('native'), { type: 'native', symbol: 'XLM' });
  assert.deepEqual(parseRequirementAsset('USDC:G' + 'A'.repeat(55)), {
    type: 'credit_alphanum4',
    code: 'USDC',
    issuer: 'G' + 'A'.repeat(55),
    symbol: 'USDC',
  });
  assert.equal(parseRequirementAsset('USDC'), null);
  assert.equal(parseRequirementAsset('USDC:notakey'), null);
});

test('a merchant that runs its own quotes can settle through the facilitator', async () => {
  const verifier = fakeVerifier();
  const fac = createFacilitator({ verifier, receipts: createReceiptStore(), log: () => {} });
  const out = await fac.verify(statelessBody());
  assert.equal(out.isValid, true);
  assert.equal(out.receipt.amount, '1.5000000');
  assert.equal(out.receipt.asset, 'XLM');
  assert.equal(out.receipt.resource, 'https://shop.example/chart/BTC');
  // The chain bundle used the merchant's own payee and price, not ours.
  assert.equal(verifier.calls[0].payee, OTHER_MERCHANT);
  assert.equal(verifier.calls[0].priceStroops, toStroops('1.5'));
});

test('verify can be repeated; settle is the one that spends', async () => {
  const receipts = createReceiptStore();
  const fac = createFacilitator({ verifier: fakeVerifier(), receipts, log: () => {} });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await fac.verify(statelessBody())).isValid, true);
  }
  const first = await fac.settle(statelessBody());
  assert.equal(first.success, true);
  assert.equal(first.transaction, TX);
  const again = await fac.settle(statelessBody());
  assert.equal(again.success, false);
  assert.equal(again.errorReason, 'receipt_already_spent');
  // And after settling, verify agrees it is gone.
  assert.equal((await fac.verify(statelessBody())).isValid, false);
});

test('the same payment cannot buy two resources', async () => {
  const fac = createFacilitator({ verifier: fakeVerifier(), receipts: createReceiptStore(), log: () => {} });
  assert.equal((await fac.settle(statelessBody())).success, true);
  const other = statelessBody();
  other.paymentRequirements.resource = 'https://shop.example/chart/ETH';
  const out = await fac.settle(other);
  assert.equal(out.success, false);
  assert.equal(out.errorReason, 'receipt_bound_to_other_resource');
});

test('a failed verification releases the hash, so a retry can still settle', async () => {
  const receipts = createReceiptStore();
  const failing = fakeVerifier({ ok: false });
  const fac = createFacilitator({ verifier: failing, receipts, log: () => {} });
  const out = await fac.settle(statelessBody());
  assert.equal(out.success, false);
  assert.equal(out.errorReason, 'underpaid:0.1');
  // Nothing was committed: the same hash is free to try again.
  assert.equal(receipts.wasSpent(TX, 'https://shop.example/chart/BTC'), null);
});

test('a quote this meter issued wins over the caller’s price', async () => {
  const verifier = fakeVerifier();
  const quotes = createQuoteStore();
  const fac = createFacilitator({ verifier, receipts: createReceiptStore(), quotes, payee: PAYEE, log: () => {} });
  const memo = quotes.issue({
    resource: '/v1/market/BTC',
    options: [
      { asset: XLM, amount: '0.2857143' },
      { asset: TUSDC, amount: '0.1000000' },
    ],
  });
  const body = {
    x402Version: 2,
    paymentPayload: { scheme: 'stellar', network: NETWORK_PASSPHRASE, payload: { txHash: TX2, memo } },
    paymentRequirements: {
      scheme: 'stellar',
      network: NETWORK_PASSPHRASE,
      resource: '/v1/market/BTC',
      payTo: PAYEE,
      maxAmountRequired: '0.0000001', // the caller tries to pay a stroop
      extra: { memo },
    },
  };
  const out = await fac.settle(body);
  assert.equal(out.success, true);
  // Menu mode: the verifier receives every quoted asset and their prices.
  assert.equal(verifier.calls[0].assets.length, 2);
  assert.equal(verifier.calls[0].priceStroopsByKey.native, toStroops('0.2857143').toString());
  // The quote is now used, so the same memo cannot pay again.
  assert.equal(quotes.peek(memo).ok, false);
});

test('quote-bound settlement refuses another merchant’s payee', async () => {
  const quotes = createQuoteStore();
  const fac = createFacilitator({ verifier: fakeVerifier(), receipts: createReceiptStore(), quotes, payee: PAYEE, log: () => {} });
  const memo = quotes.issue({ resource: '/v1/market/BTC', options: [{ asset: XLM, amount: '0.2' }] });
  const body = statelessBody({ txHash: TX2, payTo: OTHER_MERCHANT });
  body.paymentRequirements.resource = '/v1/market/BTC';
  body.paymentRequirements.extra = { memo };
  body.paymentPayload.payload.memo = memo;
  const out = await fac.verify(body);
  assert.equal(out.isValid, false);
  assert.equal(out.invalidReason, 'pay_to_not_this_merchant');
});

test('bad terms are answered before the chain is asked anything', async () => {
  const verifier = fakeVerifier();
  const fac = createFacilitator({ verifier, receipts: createReceiptStore(), log: () => {} });
  const cases = [
    [{}, 'missing_payment_requirements'],
    [{ ...statelessBody(), paymentPayload: undefined }, 'missing_payment_payload'],
  ];
  for (const [body, reason] of cases) {
    assert.equal((await fac.verify(body)).invalidReason, reason);
  }

  const net = statelessBody();
  net.paymentRequirements.network = 'mainnet';
  assert.equal((await fac.verify(net)).invalidReason, 'unsupported_network:mainnet');

  const scheme = statelessBody();
  scheme.paymentRequirements.scheme = 'exact';
  assert.equal((await fac.verify(scheme)).invalidReason, 'unsupported_scheme:exact');

  const payTo = statelessBody({ payTo: 'not-a-key' });
  assert.equal((await fac.verify(payTo)).invalidReason, 'invalid_pay_to');

  const hash = statelessBody({ txHash: 'deadbeef' });
  assert.equal((await fac.verify(hash)).invalidReason, 'bad_tx_hash');

  const noMemo = statelessBody();
  noMemo.paymentPayload.payload.memo = '';
  noMemo.paymentRequirements.extra = {};
  assert.equal((await fac.verify(noMemo)).invalidReason, 'missing_memo');

  const asset = statelessBody({ asset: 'DOGE' });
  assert.equal((await fac.verify(asset)).invalidReason, 'unsupported_asset:DOGE');

  const amount = statelessBody({ amount: '1,5' });
  assert.equal((await fac.verify(amount)).invalidReason, 'invalid_amount:1,5');

  assert.equal(verifier.calls.length, 0);
});

test('a merchant can ask the facilitator to price its item and hand out the 402', async () => {
  const verifier = fakeVerifier();
  const quotes = createQuoteStore();
  const priceFor = (usd) => [
    { asset: XLM, amount: '0.2857143', priceStroops: 2_857_143n, usd },
    { asset: TUSDC, amount: '0.1000000', priceStroops: 1_000_000n, usd },
  ];
  const fac = createFacilitator({
    verifier,
    receipts: createReceiptStore(),
    quotes,
    payee: PAYEE,
    priceFor,
    log: () => {},
  });

  const quoted = fac.quote({ resource: 'https://other-shop.example/chart/ETH', usd: 0.1, payTo: OTHER_MERCHANT });
  assert.equal(quoted.ok, true);
  assert.equal(quoted.accepts.length, 2);
  assert.equal(quoted.accepts[0].payTo, OTHER_MERCHANT);
  assert.equal(quoted.accepts[1].asset, `TUSDC:${TUSDC.issuer}`);
  assert.equal(quoted.accepts[0].extra.memo, quoted.quoteId);
  assert.ok(Date.parse(quoted.expiresAt) > Date.now());

  // The merchant hands that body out; the buyer pays the merchant's own address,
  // and the quote — issued for that merchant — settles against it.
  const body = {
    x402Version: 2,
    paymentPayload: { scheme: 'stellar', network: NETWORK_PASSPHRASE, payload: { txHash: TX2, memo: quoted.quoteId } },
    paymentRequirements: {
      scheme: 'stellar',
      network: NETWORK_PASSPHRASE,
      resource: 'https://other-shop.example/chart/ETH',
      payTo: OTHER_MERCHANT,
      maxAmountRequired: '9.9', // ignored: the quote's menu decides
      asset: 'native',
      extra: { memo: quoted.quoteId },
    },
  };
  const out = await fac.settle(body);
  assert.equal(out.success, true);
  // Named native -> the XLM leg of the menu is the one checked.
  assert.equal(verifier.calls[0].priceStroops, 2_857_143n);

  // A quote issued for that merchant cannot be settled to a different payee.
  const stolen = fac.quote({ resource: '/other', usd: 0.1, payTo: OTHER_MERCHANT });
  const hijack = {
    x402Version: 2,
    paymentPayload: { scheme: 'stellar', network: NETWORK_PASSPHRASE, payload: { txHash: TX, memo: stolen.quoteId } },
    paymentRequirements: {
      scheme: 'stellar',
      network: NETWORK_PASSPHRASE,
      resource: '/other',
      payTo: PAYEE,
      maxAmountRequired: '9.9',
      asset: 'native',
      extra: { memo: stolen.quoteId },
    },
  };
  assert.equal((await fac.verify(hijack)).invalidReason, 'pay_to_not_this_merchant');
});

test('a quote request with bad terms is refused, and so is quoting when no price feed is wired', () => {
  const fac = createFacilitator({ verifier: fakeVerifier(), receipts: createReceiptStore(), quotes: createQuoteStore(), log: () => {} });
  assert.equal(fac.quote({ resource: '/x', usd: 0.1, payTo: OTHER_MERCHANT }).reason, 'quoting_not_configured');

  const priced = createFacilitator({
    verifier: fakeVerifier(),
    receipts: createReceiptStore(),
    quotes: createQuoteStore(),
    priceFor: () => [{ asset: XLM, amount: '1.0000000', priceStroops: 10_000_000n }],
  });
  assert.equal(priced.quote({ usd: 0.1, payTo: OTHER_MERCHANT }).reason, 'missing_resource');
  assert.equal(priced.quote({ resource: '/x', payTo: 'nope', usd: 0.1 }).reason, 'invalid_pay_to');
  assert.equal(priced.quote({ resource: '/x', payTo: OTHER_MERCHANT, usd: 0 }).reason, 'invalid_usd');
  assert.equal(priced.quote({ resource: '/x', payTo: OTHER_MERCHANT, usd: 5000 }).reason, 'invalid_usd');
  assert.equal(
    priced.quote({ resource: '/x', payTo: OTHER_MERCHANT, usd: 0.1, description: 'd'.repeat(201) }).reason,
    'description_too_long',
  );
});

test('the meter serves the facilitator endpoints over HTTP', async () => {
  const verifier = fakeVerifier();
  const server = createServer({ payee: PAYEE, verifier, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.facilitator.settle, '/facilitator/settle');

    const supported = await (await fetch(`${base}/facilitator/supported`)).json();
    assert.equal(supported.kinds[0].scheme, 'stellar');

    const post = await fetch(`${base}/facilitator/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(statelessBody()),
    });
    assert.equal(post.status, 200);
    assert.equal((await post.json()).isValid, true);

    const wrongMethod = await fetch(`${base}/facilitator/settle`);
    assert.equal(wrongMethod.status, 405);

    const badJson = await fetch(`${base}/facilitator/settle`, { method: 'POST', body: '{oops' });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error, 'invalid_json');

    const quoted = await fetch(`${base}/facilitator/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resource: '/chart/ETH', usd: 0.1, payTo: OTHER_MERCHANT }),
    });
    assert.equal(quoted.status, 200);
    const qb = await quoted.json();
    assert.equal(qb.accepts[0].payTo, OTHER_MERCHANT);
    assert.ok(qb.quoteId);

    const badQuote = await fetch(`${base}/facilitator/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ usd: 0.1, payTo: OTHER_MERCHANT }),
    });
    assert.equal(badQuote.status, 400);
    assert.equal((await badQuote.json()).error, 'missing_resource');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
