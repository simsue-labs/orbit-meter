// A static shop has no server to proxy its calls, so the facilitator has to be
// reachable from a browser on another origin. That is CORS, and it is the one
// thing this test proves: the preflight, the header, the restricted-origin case,
// and the quote → verify ×2 → settle → refuse path a page actually walks.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createServer, createQuoteStore, createReceiptStore } from '../src/meter.js';
import { NETWORK_PASSPHRASE } from '../src/stellar-pay.js';

const PAYEE = 'GAON7J6VGGYDZAT2LRGY6JNZSPH5CY2KTRAMTQN4HGQL4KPWLD7ZSM2I';
const PAYER = 'GBF5FZIIBWMSOWBGOQ5XURZEO6Z2K53QTG3NRACIAJOHRB6H3VOB2V5K';
const PAGE = 'https://static-shop.example';
const TX = 'fba6bbd2701ebd9484efd9a7d15d622e43dbea11f207e1726e8a9191ac8e7ebf';
const XLM = { type: 'native', symbol: 'XLM' };

function fakeVerifier() {
  return {
    verify: async (args) => ({
      ok: true,
      receipt: {
        txHash: args.txHash,
        memo: args.memo,
        amountStroops: '14285720',
        ledger: 6181000,
        confirmations: 2,
        from: PAYER,
        asset: args.asset || XLM,
      },
    }),
  };
}

async function withServer(options, fn) {
  const server = createServer({
    verifier: fakeVerifier(),
    quotes: createQuoteStore(),
    receipts: createReceiptStore(),
    payee: PAYEE,
    offers: [{ asset: XLM, rate: 0.35 }],
    usdPrice: 0.05,
    log: () => {},
    ...options,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const req = async (url, { method = 'GET', body, origin } = {}) => {
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(origin ? { origin } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, acao: res.headers.get('access-control-allow-origin') };
};

test('a page on another origin may preflight the facilitator', async () => {
  await withServer({}, async (base) => {
    const pre = await req(`${base}/facilitator/quote`, { method: 'OPTIONS', origin: PAGE });
    assert.equal(pre.status, 204);
    assert.equal(pre.acao, '*');
  });
});

test('the quote a page receives carries the CORS header it needs to read', async () => {
  await withServer({}, async (base) => {
    const out = await req(`${base}/facilitator/quote`, {
      method: 'POST',
      origin: PAGE,
      body: { resource: 'https://static-shop.example/btc-24h', usd: 0.05, payTo: PAYEE },
    });
    assert.equal(out.status, 200);
    assert.equal(out.acao, '*');
    assert.equal(out.body.accepts[0].payTo, PAYEE);
    assert.equal(out.body.accepts[0].network, NETWORK_PASSPHRASE);
  });
});

test('a static page can quote, verify twice, settle once, and is refused the second time', async () => {
  await withServer({}, async (base) => {
    const quote = await req(`${base}/facilitator/quote`, {
      method: 'POST',
      origin: PAGE,
      body: { resource: 'https://static-shop.example/btc-24h', usd: 0.05, payTo: PAYEE, description: 'BTC — 24h summary' },
    });
    const option = quote.body.accepts[0];
    const envelope = {
      x402Version: 2,
      paymentPayload: { scheme: 'stellar', network: option.network, payload: { txHash: TX, memo: option.extra.memo } },
      paymentRequirements: option,
    };

    const v1 = await req(`${base}/facilitator/verify`, { method: 'POST', origin: PAGE, body: envelope });
    assert.equal(v1.body.isValid, true);
    const v2 = await req(`${base}/facilitator/verify`, { method: 'POST', origin: PAGE, body: envelope });
    assert.equal(v2.body.isValid, true, 'verify is repeatable: it does not spend');

    const s1 = await req(`${base}/facilitator/settle`, { method: 'POST', origin: PAGE, body: envelope });
    assert.equal(s1.body.success, true);
    assert.equal(s1.body.receipt.amount, '1.4285720');
    assert.equal(s1.acao, '*');

    const s2 = await req(`${base}/facilitator/settle`, { method: 'POST', origin: PAGE, body: envelope });
    assert.equal(s2.body.success, false);
    assert.equal(s2.body.errorReason, 'receipt_already_spent');
  });
});

test('a merchant can restrict which pages may call the facilitator', async () => {
  const restricted = { facilitatorCors: [PAGE] };
  await withServer(restricted, async (base) => {
    const allowed = await req(`${base}/facilitator/quote`, { method: 'OPTIONS', origin: PAGE });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.acao, PAGE);

    const stranger = await req(`${base}/facilitator/quote`, { method: 'OPTIONS', origin: 'https://not-my-shop.example' });
    assert.equal(stranger.status, 403);
    assert.equal(stranger.acao, null);

    const noHeader = await req(`${base}/facilitator/quote`, {
      method: 'POST',
      origin: 'https://not-my-shop.example',
      body: { resource: 'https://static-shop.example/btc-24h', usd: 0.05, payTo: PAYEE },
    });
    assert.equal(noHeader.acao, null, 'an unlisted origin gets no permission to read the answer');
  });
});

test('CORS can be switched off entirely for a closed deployment', async () => {
  await withServer({ facilitatorCors: null }, async (base) => {
    const pre = await req(`${base}/facilitator/quote`, { method: 'OPTIONS', origin: PAGE });
    assert.equal(pre.status, 403);
    const post = await req(`${base}/facilitator/quote`, {
      method: 'POST',
      origin: PAGE,
      body: { resource: 'https://static-shop.example/btc-24h', usd: 0.05, payTo: PAYEE },
    });
    assert.equal(post.acao, null);
  });
});

test('the static shop page is one file with no server-side code in it', () => {
  const html = readFileSync(new URL('../examples/static-shop/index.html', import.meta.url), 'utf8');
  assert.match(html, /\/facilitator\/quote/);
  assert.match(html, /\/facilitator\/verify/);
  assert.match(html, /\/facilitator\/settle/);
  // The page must not carry a secret or a signing key: a static file cannot keep one.
  assert.doesNotMatch(html, /S[A-Z2-7]{55}/, 'no Stellar secret key belongs in a static page');
});
