// A shop that is not the meter, and does not want to be.
//
// The facilitator settles the payment; this process hands over the goods. The two
// talk over one signed POST, so the shop needs no Stellar knowledge at all —
// no SDK, no Horizon, no key that can move money. It only has to check a signature
// over the body it received and refuse anything it has already granted.
import http from 'node:http';
import { verifyWebhook } from '../../src/webhook.js';

export function createWebhookShop({ secret, items = {}, log = () => {} } = {}) {
  if (typeof secret !== 'string' || !secret) throw new Error('secret is required');
  const granted = new Map(); // transaction hash -> item, so a retry is never a second sale
  const seen = [];

  const send = (res, code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/webhook') return send(res, 404, { error: 'not_found' });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');

    const verdict = verifyWebhook({ headers: req.headers, body, secret });
    if (!verdict.ok) {
      log(`[shop] refused: ${verdict.reason}`);
      return send(res, 401, { error: verdict.reason });
    }

    let event;
    try {
      event = JSON.parse(body);
    } catch {
      return send(res, 400, { error: 'bad_json' });
    }
    seen.push(event);
    if (event.event !== 'call.settled') return send(res, 202, { ignored: event.event });

    const already = granted.get(event.transaction);
    if (already) {
      // The sender retried, or two receivers raced: the buyer still gets one item.
      return send(res, 200, { granted: false, duplicate: true, item: already });
    }
    const item = items[event.resource] || { id: 'download', title: 'Your file' };
    granted.set(event.transaction, item);
    log(`[shop] granted ${item.id} for ${event.transaction.slice(0, 12)}… (${event.receipt?.amount} ${event.receipt?.asset})`);
    return send(res, 200, { granted: true, item, transaction: event.transaction });
  });

  return { server, granted, seen, listen: (port = 0) => new Promise((r) => server.listen(port, '127.0.0.1', () => r(server.address().port))), close: () => new Promise((r) => server.close(r)) };
}
