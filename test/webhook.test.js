// The webhook that tells a shop a call was paid: the signature, the retries, and
// what the facilitator does when the receiver is down. No network, no keys.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  signWebhook,
  verifyWebhook,
  createWebhookSender,
  isDeliverableWebhook,
} from '../src/webhook.js';
import { createFacilitator } from '../src/facilitator.js';
import { createReceiptStore } from '../src/meter.js';
import { NETWORK_PASSPHRASE } from '../src/stellar-pay.js';
import { createWebhookShop } from '../examples/webhook-shop/shop.js';

const SECRET = 'test-secret-not-a-real-one';
const PAYEE = 'GAON7J6VGGYDZAT2LRGY6JNZSPH5CY2KTRAMTQN4HGQL4KPWLD7ZSM2I';
const OTHER_MERCHANT = `G${'A'.repeat(55)}`;
const PAYER = 'GBF5FZIIBWMSOWBGOQ5XURZEO6Z2K53QTG3NRACIAJOHRB6H3VOB2V5K';
const TX = 'fba6bbd2701ebd9484efd9a7d15d622e43dbea11f207e1726e8a9191ac8e7ebf';
const TX2 = 'aa11bbd2701ebd9484efd9a7d15d622e43dbea11f207e1726e8a9191ac8e7ebf';
const NOW = 1_792_000_000;

const event = { event: 'call.settled', transaction: TX, resource: 'https://shop.example/chart/BTC' };

// ---- the signature ---------------------------------------------------------

test('a signature over a body verifies, and carries the timestamp inside it', () => {
  const body = JSON.stringify(event);
  const header = signWebhook(body, SECRET, NOW);
  assert.match(header, /^t=1792000000,v1=[0-9a-f]{64}$/);
  const verdict = verifyWebhook({ headers: { 'x-orbit-signature': header }, body, secret: SECRET, now: () => NOW });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.age, 0);
});

test('one changed byte in the body is a bad signature', () => {
  const body = JSON.stringify(event);
  const header = signWebhook(body, SECRET, NOW);
  const tampered = body.replace(TX, TX.replace('f', 'e'));
  const verdict = verifyWebhook({ headers: { 'x-orbit-signature': header }, body: tampered, secret: SECRET, now: () => NOW });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'bad_signature');
});

test('a signature older than the tolerance is refused even when it is correct', () => {
  const body = JSON.stringify(event);
  const header = signWebhook(body, SECRET, NOW);
  const verdict = verifyWebhook({ headers: { 'x-orbit-signature': header }, body, secret: SECRET, now: () => NOW + 301 });
  assert.equal(verdict.reason, 'stale_signature');
});

test('a missing, malformed or keyed-differently signature is named, not guessed', () => {
  const body = JSON.stringify(event);
  assert.equal(verifyWebhook({ headers: {}, body, secret: SECRET, now: () => NOW }).reason, 'missing_signature');
  assert.equal(
    verifyWebhook({ headers: { 'x-orbit-signature': 'nonsense' }, body, secret: SECRET, now: () => NOW }).reason,
    'malformed_signature',
  );
  const header = signWebhook(body, 'another-secret', NOW);
  assert.equal(verifyWebhook({ headers: { 'x-orbit-signature': header }, body, secret: SECRET, now: () => NOW }).reason, 'bad_signature');
});

// ---- delivery --------------------------------------------------------------

const response = (status = 200) => ({ ok: status >= 200 && status < 300, status });

test('a receiver that fails twice and then answers is delivered on the third attempt', async () => {
  let calls = 0;
  const waits = [];
  const sender = createWebhookSender({
    secret: SECRET,
    retries: 3,
    baseDelayMs: 10,
    wait: async (ms) => waits.push(ms),
    fetchImpl: async () => {
      calls += 1;
      return response(calls < 3 ? 500 : 200);
    },
  });
  const result = await sender.send('https://shop.example/webhook', event);
  assert.deepEqual(result, { ok: true, attempts: 3, status: 200 });
  assert.deepEqual(waits, [10, 20]); // exponential, and only between attempts
});

test('a receiver that never answers is given up on, with the reason kept', async () => {
  const sender = createWebhookSender({
    secret: SECRET,
    retries: 3,
    baseDelayMs: 1,
    wait: async () => {},
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  const result = await sender.send('https://shop.example/webhook', event);
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 3);
  assert.equal(result.reason, 'transport_error');
});

test('only http(s) urls are deliverable', () => {
  assert.equal(isDeliverableWebhook('https://shop.example/webhook'), true);
  assert.equal(isDeliverableWebhook('http://127.0.0.1:8080/hook'), true);
  assert.equal(isDeliverableWebhook('file:///etc/passwd'), false);
  assert.equal(isDeliverableWebhook('not a url'), false);
  const sender = createWebhookSender({ secret: SECRET });
  return sender.send('file:///etc/passwd', event).then((r) => {
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'invalid_url');
  });
});

// ---- the facilitator's side ------------------------------------------------

function fakeVerifier({ amountStroops = '15000000', ok = true } = {}) {
  return {
    verify: async (args) => {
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
          asset: args.asset || { type: 'native' },
        },
      };
    },
  };
}

const statelessBody = ({ txHash = TX, webhookUrl }) => ({
  x402Version: 2,
  paymentPayload: { scheme: 'stellar', network: NETWORK_PASSPHRASE, payload: { txHash, memo: 'memo-1' } },
  paymentRequirements: {
    scheme: 'stellar',
    network: NETWORK_PASSPHRASE,
    resource: 'https://shop.example/chart/BTC',
    payTo: OTHER_MERCHANT,
    maxAmountRequired: '1.5',
    asset: 'native',
    extra: { memo: 'memo-1' },
  },
  ...(webhookUrl ? { webhookUrl } : {}),
});

test('a settled call is delivered to the shop, signed, and the shop grants the item', async () => {
  const shop = createWebhookShop({ secret: SECRET, items: { 'https://shop.example/chart/BTC': { id: 'chart-btc' } } });
  const port = await shop.listen(0);
  try {
    const fac = createFacilitator({
      verifier: fakeVerifier(),
      receipts: createReceiptStore(),
      webhooks: createWebhookSender({ secret: SECRET }),
      awaitWebhooks: true,
    });
    const result = await fac.settle(statelessBody({ webhookUrl: `http://127.0.0.1:${port}/webhook` }));
    assert.equal(result.success, true);
    assert.deepEqual(result.webhook, { delivered: true, attempts: 1, status: 200, reason: null });
    assert.equal(shop.granted.get(TX).id, 'chart-btc');
    assert.equal(shop.seen.length, 1);
    assert.equal(shop.seen[0].event, 'call.settled');
  } finally {
    await shop.close();
  }
});

test('the same payment settled twice delivers once: a retry is not a second sale', async () => {
  const shop = createWebhookShop({ secret: SECRET });
  const port = await shop.listen(0);
  try {
    const fac = createFacilitator({
      verifier: fakeVerifier(),
      receipts: createReceiptStore(),
      webhooks: createWebhookSender({ secret: SECRET }),
      awaitWebhooks: true,
    });
    const body = statelessBody({ webhookUrl: `http://127.0.0.1:${port}/webhook` });
    const first = await fac.settle(body);
    assert.equal(first.success, true);
    const second = await fac.settle(body);
    assert.equal(second.success, false);
    assert.equal(second.errorReason, 'receipt_already_spent');
    assert.equal(shop.seen.length, 1);
  } finally {
    await shop.close();
  }
});

test('a dead webhook does not fail the settlement: the money moved', async () => {
  const fac = createFacilitator({
    verifier: fakeVerifier(),
    receipts: createReceiptStore(),
    webhooks: createWebhookSender({
      secret: SECRET,
      retries: 2,
      wait: async () => {},
      fetchImpl: async () => response(503),
    }),
    awaitWebhooks: true,
    log: () => {},
  });
  const result = await fac.settle(statelessBody({ webhookUrl: 'https://shop.example/webhook' }));
  assert.equal(result.success, true);
  assert.equal(result.webhook.delivered, false);
  assert.equal(result.webhook.attempts, 2);
  assert.equal(result.webhook.status, 503);
});

test('a settle that names no webhook sends none, and a second receipt has its own id', async () => {
  let sent = 0;
  const fac = createFacilitator({
    verifier: fakeVerifier(),
    receipts: createReceiptStore(),
    webhooks: { send: async () => { sent += 1; return { ok: true, attempts: 1, status: 200 }; } },
    awaitWebhooks: true,
  });
  const quiet = await fac.settle(statelessBody({ txHash: TX2 }));
  assert.equal(quiet.success, true);
  assert.equal(quiet.webhook, undefined);
  assert.equal(sent, 0);
});

// ---- the durable queue -----------------------------------------------------

import { createWebhookQueue } from '../src/webhook-queue.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const queueFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-queue-')), 'queue.jsonl');

test('a delivery that fails stays in the file, and a flush later delivers it', async () => {
  const file = queueFile();
  let up = false;
  const sender = {
    send: async () => (up ? { ok: true, attempts: 1, status: 200 } : { ok: false, attempts: 3, reason: 'transport_error' }),
  };
  const queue = createWebhookQueue({ file, sender });

  const first = await queue.deliver('https://shop.example/webhook', event);
  assert.equal(first.ok, false);
  assert.equal(queue.pending().length, 1);

  // A new process (a new queue object on the same file) sees the pending receipt.
  const restarted = createWebhookQueue({ file, sender });
  assert.equal(restarted.pending().length, 1);

  up = true;
  const result = await restarted.flush();
  assert.deepEqual(result, { tried: 1, delivered: 1, failed: 0, remaining: 0 });
  assert.equal(restarted.pending().length, 0);
});

test('a delivered receipt is not re-sent by a later flush', async () => {
  const file = queueFile();
  let sends = 0;
  const sender = {
    send: async () => {
      sends += 1;
      return { ok: true, attempts: 1, status: 200 };
    },
  };
  const queue = createWebhookQueue({ file, sender });
  await queue.deliver('https://shop.example/webhook', event);
  assert.equal(sends, 1);
  const result = await queue.flush();
  assert.equal(result.tried, 0);
  assert.equal(sends, 1);
});

test('a failed flush keeps the attempt count it had', async () => {
  const file = queueFile();
  const sender = { send: async () => ({ ok: false, attempts: 2, reason: 'http_error', status: 500 }) };
  const queue = createWebhookQueue({ file, sender });
  await queue.deliver('https://shop.example/webhook', event);
  await queue.flush();
  const [pending] = queue.pending();
  assert.equal(pending.attempts, 4); // 2 from the deliver, 2 from the flush
  assert.equal(pending.reason, 'http_error');
});

test('the facilitator accepts a queue where it would accept a sender', async () => {
  const file = queueFile();
  const queue = createWebhookQueue({ file, sender: { send: async () => ({ ok: true, attempts: 1, status: 200 }) } });
  const fac = createFacilitator({
    verifier: fakeVerifier(),
    receipts: createReceiptStore(),
    webhooks: queue,
    awaitWebhooks: true,
  });
  const result = await fac.settle(statelessBody({ webhookUrl: 'https://shop.example/webhook' }));
  assert.equal(result.success, true);
  assert.equal(result.webhook.delivered, true);
  assert.equal(queue.pending().length, 0);
});
