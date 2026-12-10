// The example shop: a merchant with no Stellar code. Its only chain call is to
// the facilitator, so the facilitator is the thing under test here.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createShop } from '../examples/merchant-without-horizon/shop.js';
import { NETWORK_PASSPHRASE } from '../src/stellar-pay.js';

const PAY_TO = 'GAON7J6VGGYDZAT2LRGY6JNZSPH5CY2KTRAMTQN4HGQL4KPWLD7ZSM2I';
const TX = 'fba6bbd2701ebd9484efd9a7d15d622e43dbea11f207e1726e8a9191ac8e7ebf';

async function facilitatorStub(reply) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    seen.push({ url: req.url, body });
    const out = reply(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

async function withShop(fac, fn) {
  const { server } = createShop({ facilitatorUrl: fac.base, payTo: PAY_TO, price: '0.1', log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const proof = (memo, txHash = TX) =>
  Buffer.from(JSON.stringify({ txHash, memo })).toString('base64');

test('the shop quotes its own terms and asks the facilitator to settle them', async () => {
  const fac = await facilitatorStub((body) => ({
    success: true,
    transaction: body.paymentPayload.payload.txHash,
    payer: PAY_TO,
    receipt: { amount: body.paymentRequirements.maxAmountRequired },
  }));
  try {
    await withShop(fac, async (base) => {
      const unpaid = await fetch(`${base}/chart/BTC`);
      assert.equal(unpaid.status, 402);
      const terms = await unpaid.json();
      assert.equal(terms.accepts[0].payTo, PAY_TO);
      assert.equal(terms.accepts[0].network, NETWORK_PASSPHRASE);

      // A memo the shop never issued is not served, even if a payment exists.
      const stranger = await fetch(`${base}/chart/BTC`, { headers: { 'x-payment': proof('not-ours') } });
      assert.equal(stranger.status, 402);
      assert.equal((await stranger.json()).error, 'unknown_memo');
      assert.equal(fac.seen.length, 0);

      const memo = terms.accepts[0].extra.memo;
      const paid = await fetch(`${base}/chart/BTC`, { headers: { 'x-payment': proof(memo) } });
      assert.equal(paid.status, 200);
      const data = await paid.json();
      assert.equal(data.paid.transaction, TX);
      // The shop sent exactly one call, to settle, with its own terms.
      assert.equal(fac.seen.length, 1);
      assert.equal(fac.seen[0].url, '/facilitator/settle');
      assert.equal(fac.seen[0].body.paymentRequirements.resource, '/chart/BTC');
      assert.equal(fac.seen[0].body.paymentRequirements.payTo, PAY_TO);
    });
  } finally {
    await fac.close();
  }
});

test('a payment that is not final yet is refused as retryable, and nothing is served', async () => {
  const fac = await facilitatorStub(() => ({ success: false, errorReason: 'not_enough_confirmations:1/2' }));
  try {
    await withShop(fac, async (base) => {
      const terms = await (await fetch(`${base}/chart/BTC`)).json();
      const memo = terms.accepts[0].extra.memo;
      const res = await fetch(`${base}/chart/BTC`, { headers: { 'x-payment': proof(memo) } });
      assert.equal(res.status, 402);
      const body = await res.json();
      assert.equal(body.retryable, true);
      assert.equal(body.error, 'not_enough_confirmations:1/2');
    });
  } finally {
    await fac.close();
  }
});

test('a replay is refused by the facilitator, and the shop repeats the reason', async () => {
  const fac = await facilitatorStub(() => ({ success: false, errorReason: 'receipt_already_spent' }));
  try {
    await withShop(fac, async (base) => {
      const terms = await (await fetch(`${base}/chart/BTC`)).json();
      const memo = terms.accepts[0].extra.memo;
      const res = await fetch(`${base}/chart/BTC`, { headers: { 'x-payment': proof(memo) } });
      assert.equal(res.status, 402);
      const body = await res.json();
      assert.equal(body.error, 'receipt_already_spent');
      assert.equal(body.retryable, false);
    });
  } finally {
    await fac.close();
  }
});
