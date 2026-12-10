#!/usr/bin/env node
// Re-deliver every settlement receipt a shop has not confirmed yet.
//
//   node scripts/webhooks-flush.js [--file webhooks/queue.jsonl]
//
// Run it on a timer (cron, a systemd timer, or by hand after an outage). The
// queue is written before each attempt, so an interrupted flush is safe: whatever
// was not confirmed stays pending.
import fs from 'node:fs';
import { createWebhookQueue } from '../src/webhook-queue.js';
import { createWebhookSender } from '../src/webhook.js';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const file = arg('--file', process.env.WEBHOOK_QUEUE || 'webhooks/queue.jsonl');
const secret =
  process.env.WEBHOOK_SECRET ||
  (fs.existsSync('.keys/webhook.secret') ? fs.readFileSync('.keys/webhook.secret', 'utf8').trim() : null);
if (!secret) {
  console.error('no WEBHOOK_SECRET (or .keys/webhook.secret): the receiver could not verify anything');
  process.exit(2);
}

const queue = createWebhookQueue({ file, sender: createWebhookSender({ secret }), log: (l) => console.log(l) });
const pending = queue.pending();
console.log(`${pending.length} pending delivery(ies) in ${file}`);
if (pending.length) {
  const result = await queue.flush();
  console.log(JSON.stringify(result));
  process.exit(result.remaining === 0 ? 0 : 1);
}
