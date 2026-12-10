// A webhook that survives being restarted.
//
// The sender in webhook.js is honest about failure: it retries three times and
// reports how it went. But a retry that only lives in memory dies with the
// process, and a settlement whose receipt never reached the shop is exactly the
// thing a shop would rather not lose. So a delivery is written to a file first,
// and only removed when the receiver has said yes.
//
//   const queue = createWebhookQueue({ file: 'webhooks/queue.jsonl', sender });
//   await queue.deliver(url, event)   // durable: enqueue, then try
//   await queue.flush()               // re-try everything still pending
//
// The file is append-only JSONL: one line per attempt, and the current state is
// the last line per id. That keeps a crash in the middle of a write from losing
// the earlier attempts, which a rewrite-in-place would.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function createWebhookQueue({ file, sender, log = () => {}, now = () => new Date().toISOString() } = {}) {
  if (!sender || typeof sender.send !== 'function') throw new Error('a sender is required');

  const read = () => {
    if (!fs.existsSync(file)) return new Map();
    const state = new Map();
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // a half-written line is not a delivery record
      }
      if (!row || !row.id) continue;
      if (row.done) state.delete(row.id);
      else state.set(row.id, { ...state.get(row.id), ...row });
    }
    return state;
  };

  const append = (row) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  };

  return {
    async deliver(url, event) {
      const id = crypto.randomBytes(8).toString('hex');
      append({ id, url, event, enqueuedAt: now(), done: false });
      const result = await sender.send(url, event);
      append({ id, done: result.ok, attempts: result.attempts, status: result.status ?? null, reason: result.reason ?? null, at: now() });
      if (!result.ok) log(`[webhook-queue] ${id} kept for a later flush (${result.reason})`);
      return { ...result, id, durable: true };
    },

    pending() {
      return [...read().values()];
    },

    async flush() {
      const rows = [...read().values()];
      const out = { tried: rows.length, delivered: 0, failed: 0, remaining: 0 };
      for (const row of rows) {
        const result = await sender.send(row.url, row.event);
        append({
          id: row.id,
          done: result.ok,
          attempts: (row.attempts || 0) + result.attempts,
          status: result.status ?? null,
          reason: result.reason ?? null,
          at: now(),
        });
        if (result.ok) out.delivered += 1;
        else out.failed += 1;
      }
      out.remaining = [...read().values()].length;
      log(`[webhook-queue] flush: ${out.delivered} delivered, ${out.failed} failed, ${out.remaining} pending`);
      return out;
    },
  };
}
