#!/usr/bin/env node
// The shop receiving a settlement — no Stellar code, no key, just a signed POST.
//
//   node examples/webhook-shop/run.js
//
// Starts the shop, then plays the facilitator's part locally: one signed delivery,
// the same delivery again (the shop must not grant twice), and a body with one
// byte changed (the shop must refuse it). The facilitator's own path is the same
// code, exercised in test/webhook.test.js.
import crypto from 'node:crypto';
import { createWebhookSender, signWebhook } from '../../src/webhook.js';
import { createWebhookShop } from './shop.js';

const SECRET = process.env.WEBHOOK_SECRET || crypto.randomBytes(16).toString('hex');
const shop = createWebhookShop({
  secret: SECRET,
  items: {
    'https://shop.example/chart/BTC': { id: 'chart-btc', title: 'BTC price chart, one read' },
  },
  log: (line) => console.log(line),
});

const port = await shop.listen(0);
const url = `http://127.0.0.1:${port}/webhook`;
console.log(`shop     ${url}`);
console.log(`secret   ${SECRET.slice(0, 8)}… (generated for this run)\n`);

const event = {
  event: 'call.settled',
  transaction: crypto.randomBytes(32).toString('hex'),
  network: 'Test SDF Network ; September 2015',
  resource: 'https://shop.example/chart/BTC',
  settledAt: new Date().toISOString(),
  receipt: { amount: '0.8453683', asset: 'XLM', payer: 'GBF5FZIIBWMSOWBGOQ5XURZEO6Z2K53QTG3NRACIAJOHRB6H3VOB2V5K' },
};

const sender = createWebhookSender({ secret: SECRET });
const first = await sender.send(url, event);
console.log(`delivery 1  ${JSON.stringify(first)}`);
const again = await sender.send(url, event);
console.log(`delivery 2  ${JSON.stringify(again)} (same transaction: the shop grants once)`);

// A tampered body must be refused before it can grant anything.
const body = JSON.stringify(event);
const good = signWebhook(body, SECRET);
const tampered = await fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-orbit-signature': good },
  body: body.replace('0.8453683', '0.0000001'),
});
console.log(`tampered    ${tampered.status} ${JSON.stringify(await tampered.json())}`);

console.log(`\ngranted: ${[...shop.granted.keys()].length} item(s) for ${shop.seen.length} delivery(ies)`);
await shop.close();
