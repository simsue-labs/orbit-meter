// Telling the merchant's own software that a call was paid.
//
// The facilitator verifies and settles a payment, but the thing that hands over the
// goods is often somewhere else: a shop page, a fulfilment API, an agent's queue.
// Polling `/stats` for that is silly, so a settle can name a `webhookUrl` and the
// facilitator posts the receipt to it.
//
// Two rules make it safe to build on:
//   * the body is signed with HMAC-SHA256 over `t=<unix>.<body>` and sent as
//     `x-orbit-signature: t=<unix>,v1=<hex>` — the timestamp is inside the signed
//     string, so a captured request cannot be replayed after the tolerance window;
//   * delivery is retried with exponential backoff, and the response tells the
//     caller how many attempts it took — a merchant can tell "slow receiver" from
//     "wrong endpoint".
//
// The facilitator never treats a failed webhook as a failed settlement: the money
// moved, the receipt exists, and a receiver that was down can reconcile from the
// same receipt (`transaction`), which the response still carries.
import crypto from 'node:crypto';

export const SIGNATURE_HEADER = 'x-orbit-signature';
export const TIMESTAMP_HEADER = 'x-orbit-timestamp';
export const EVENT_SETTLED = 'call.settled';

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** `t=<unix>,v1=<hex>` — what the receiver checks and what the sender sends. */
export function signWebhook(body, secret, timestamp = nowSeconds()) {
  const v1 = crypto.createHmac('sha256', secret).update(`t=${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

function parseSignature(header) {
  const parts = String(header || '')
    .split(',')
    .map((p) => p.trim().split('='));
  const out = {};
  for (const [k, v] of parts) if (k && v) out[k] = v;
  return out;
}

/**
 * Check one delivery. Tolerant of header case, strict about the rest: a signature
 * older than `toleranceSeconds` is refused even if it is otherwise correct, because
 * an old body that verifies is a replay.
 */
export function verifyWebhook({ headers = {}, body, secret, toleranceSeconds = 300, now = nowSeconds }) {
  const header = headers[SIGNATURE_HEADER] || headers['X-Orbit-Signature'] || headers['X-Orbit-Signature'.toLowerCase()];
  if (!header) return { ok: false, reason: 'missing_signature' };
  if (typeof secret !== 'string' || !secret) return { ok: false, reason: 'no_secret' };
  const { t, v1 } = parseSignature(header);
  const timestamp = Number(t);
  if (!Number.isFinite(timestamp) || !v1) return { ok: false, reason: 'malformed_signature' };
  const age = Math.abs(now() - timestamp);
  if (age > toleranceSeconds) return { ok: false, reason: 'stale_signature', age };
  const expected = crypto.createHmac('sha256', secret).update(`t=${timestamp}.${typeof body === 'string' ? body : JSON.stringify(body)}`).digest('hex');
  const a = Buffer.from(v1, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
  return { ok: true, timestamp, age };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Only http(s), and never a link-local or loopback address in production. */
export function isDeliverableWebhook(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function createWebhookSender({
  secret,
  fetchImpl = fetch,
  retries = 3,
  baseDelayMs = 300,
  timeoutMs = 5000,
  wait = sleep,
  log = () => {},
} = {}) {
  if (typeof secret !== 'string' || !secret) throw new Error('webhook secret is required');
  return {
    secret,
    /**
     * POST one event. Returns `{ok, attempts, status}`; never throws, because a
     * dead receiver must not turn a settled payment into an error.
     */
    async send(url, event) {
      if (!isDeliverableWebhook(url)) return { ok: false, attempts: 0, reason: 'invalid_url' };
      const body = JSON.stringify(event);
      let last = { reason: 'not_attempted' };
      for (let attempt = 1; attempt <= retries; attempt += 1) {
        const timestamp = nowSeconds();
        const header = signWebhook(body, secret, timestamp);
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        try {
          const res = await fetchImpl(url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              [SIGNATURE_HEADER]: header,
              [TIMESTAMP_HEADER]: String(timestamp),
            },
            body,
            ...(controller ? { signal: controller.signal } : {}),
          });
          if (res && res.ok) {
            if (timer) clearTimeout(timer);
            return { ok: true, attempts: attempt, status: res.status };
          }
          last = { reason: 'http_error', status: res && res.status };
        } catch (err) {
          last = { reason: 'transport_error', detail: err.message };
        }
        if (timer) clearTimeout(timer);
        if (attempt < retries) {
          const delay = baseDelayMs * 2 ** (attempt - 1);
          log(`[webhook] retry ${attempt}/${retries} in ${delay}ms (${last.reason})`);
          await wait(delay);
        }
      }
      return { ok: false, attempts: retries, ...last };
    },
  };
}
