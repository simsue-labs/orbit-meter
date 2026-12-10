// The static shop, end to end, as the browser would do it.
//
//   npm run example:static-shop
//
// This is the headless twin of examples/static-shop/index.html. It starts the
// facilitator and a bare static file server (no shop logic — that is the point:
// static hosting is all the shop has), then plays the buyer:
//
//   1. PREFLIGHT  the page's origin asks the facilitator for permission (CORS)
//   2. QUOTE      POST /facilitator/quote — the shop has no price feed of its own
//   3. PAY        a testnet payment carrying the memo the quote issued
//   4. VERIFY ×2  safe to repeat: checking a payment does not spend it
//   5. SETTLE     once, from the quote, at the merchant's own address
//   6. SETTLE ×2  refused: one payment buys one item, whoever asks
import { Keypair, Horizon, TransactionBuilder, Networks, Operation, Asset, BASE_FEE, Memo } from '@stellar/stellar-sdk';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, createQuoteStore, createReceiptStore } from '../../src/meter.js';
import { createStellarVerifier, NETWORK_PASSPHRASE } from '../../src/stellar-pay.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const H = new Horizon.Server(process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org');
const FAC_PORT = Number(process.env.FACILITATOR_PORT || 8797);
const STATIC_PORT = Number(process.env.STATIC_PORT || 8798);
const USD = Number(process.env.USD || 0.05);

const keypair = (role) => Keypair.fromSecret(fs.readFileSync(`.keys/${role}.secret`, 'utf8').trim());
const fund = async (publicKey) => {
  const res = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
  if (!res.ok && res.status !== 400) throw new Error(`friendbot ${res.status}`);
};

const pay = async (payer, destination, amount, memo) => {
  const account = await H.loadAccount(payer.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination, asset: Asset.native(), amount }))
    .addMemo(Memo.text(memo))
    .setTimeout(60)
    .build();
  tx.sign(payer);
  return (await H.submitTransaction(tx)).hash;
};

// What the page does with fetch(): the Origin header is the page's own address,
// which is a different origin from the facilitator — that is why CORS matters here.
const call = async (pathname, body, { origin, method = body === undefined ? 'GET' : 'POST' } = {}) => {
  const res = await fetch(`http://127.0.0.1:${FAC_PORT}${pathname}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(origin ? { origin } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, ok: res.ok, body: parsed, cors: res.headers.get('access-control-allow-origin') };
};

const settleFrom = async (page, option, txHash, attempts = 10) => {
  for (let i = 0; i < attempts; i += 1) {
    const out = await call('/facilitator/settle', {
      x402Version: 2,
      paymentPayload: { scheme: 'stellar', network: option.network, payload: { txHash, memo: option.extra.memo } },
      paymentRequirements: option,
    }, { origin: page });
    const pending = /^not_enough_confirmations/.test(out.body?.errorReason || '');
    if (!pending) return out;
    if (i === 0) console.log('WAIT       one ledger to close (finality)…');
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('never reached finality');
};

const main = async () => {
  const payer = keypair('payer');
  const merchant = keypair('merchant');
  await fund(payer.publicKey());

  const facilitator = createServer({
    verifier: createStellarVerifier({ minConfirmations: 2 }),
    quotes: createQuoteStore(),
    receipts: createReceiptStore({ file: process.env.SPENT_LOG || 'spent.jsonl' }),
    payee: merchant.publicKey(),
    offers: [{ asset: { type: 'native', symbol: 'XLM' }, rate: 0.35 }],
    usdPrice: USD,
    log: () => {},
  });
  await new Promise((r) => facilitator.listen(FAC_PORT, '127.0.0.1', r));

  // Static hosting only: one file, no routes, no logic. GitHub Pages would do.
  const staticServer = http.createServer((req, res) => {
    const file = req.url === '/' || req.url.startsWith('/?') ? 'index.html' : req.url.slice(1).split('?')[0];
    const target = path.join(here, path.basename(file));
    if (!fs.existsSync(target)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(target));
  });
  await new Promise((r) => staticServer.listen(STATIC_PORT, '127.0.0.1', r));

  const page = `http://127.0.0.1:${STATIC_PORT}`;
  const resource = 'https://static-shop.example/btc-24h';
  console.log(`facilitator  http://127.0.0.1:${FAC_PORT}`);
  console.log(`page         ${page}   (static hosting; no shop server)`);
  console.log(`merchant     ${merchant.publicKey()}`);

  try {
    // 1. The browser's preflight, exactly as it would send it.
    const pre = await call('/facilitator/quote', undefined, { method: 'OPTIONS', origin: page });
    console.log(`PREFLIGHT  http ${pre.status}  allow-origin ${pre.cors}`);

    // 2. A quote, from a page the facilitator has never heard of.
    const quote = await call('/facilitator/quote', {
      resource, usd: USD, payTo: merchant.publicKey(), description: 'BTC — 24h summary',
    }, { origin: page });
    if (!quote.ok) throw new Error(`quote failed: ${JSON.stringify(quote.body)}`);
    const option = quote.body.accepts[0];
    console.log(`QUOTE      ${option.maxAmountRequired} ${option.asset}  memo ${option.extra.memo}  (cors ${quote.cors})`);

    // 3. Pay on testnet with the memo the quote issued.
    const tx = await pay(payer, option.payTo, option.maxAmountRequired, option.extra.memo);
    console.log(`PAY        ${tx.slice(0, 16)}…`);

    // 4. Verify is repeatable: the page may ask again if a response was lost.
    const envelope = {
      x402Version: 2,
      paymentPayload: { scheme: 'stellar', network: option.network, payload: { txHash: tx, memo: option.extra.memo } },
      paymentRequirements: option,
    };
    let verified;
    for (let i = 0; i < 10; i += 1) {
      verified = await call('/facilitator/verify', envelope, { origin: page });
      if (!/^not_enough_confirmations/.test(verified.body?.invalidReason || '')) break;
      if (i === 0) console.log('WAIT       one ledger to close (finality)…');
      await new Promise((r) => setTimeout(r, 3000));
    }
    console.log(`VERIFY 1   valid=${verified.body.isValid}  ${verified.body.invalidReason || `payer ${verified.body.payer.slice(0, 8)}… ledger ${verified.body.receipt.ledger}`}`);
    const again = await call('/facilitator/verify', envelope, { origin: page });
    console.log(`VERIFY 2   valid=${again.body.isValid}  (checking did not spend it)`);

    // 5. Settle once, from the quote: the price comes from the quote, not the page.
    const settled = await settleFrom(page, option, tx);
    console.log(`SETTLE     success=${settled.body.success}  ${settled.body.receipt?.amount} ${settled.body.receipt?.asset} ledger ${settled.body.receipt?.ledger}`);

    // 6. The same payment again: refused.
    const replay = await call('/facilitator/settle', envelope, { origin: page });
    console.log(`SETTLE ×2  success=${replay.body.success}  ${replay.body.errorReason}`);

    console.log('');
    console.log(`tx https://stellar.expert/explorer/testnet/tx/${tx}`);
  } finally {
    await new Promise((r) => staticServer.close(r));
    await new Promise((r) => facilitator.close(r));
  }
};

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
