// Live proof of the facilitator on Stellar testnet — no mocks.
//
//   npm run facilitator
//
// Two settlements, both through POST /facilitator/settle:
//
//   1. quote-bound   — a buyer paid the meter's own 402, and the facilitator
//                      settles it from the quote (the price comes from us).
//   2. stateless     — a merchant that never asked us for a quote brings its own
//                      terms and its own payee, and we verify the chain for it.
//
// Then it asks to settle the first hash a second time, and is refused: one
// payment, one settlement, whoever asks.
import { Keypair, Horizon, TransactionBuilder, Networks, Operation, Asset, BASE_FEE, Memo } from '@stellar/stellar-sdk';
import fs from 'node:fs';
import { createServer, createQuoteStore, createReceiptStore } from '../src/meter.js';
import { createStellarVerifier } from '../src/stellar-pay.js';
import { NETWORK_PASSPHRASE } from '../src/stellar-pay.js';

const H = new Horizon.Server(process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org');
const PORT = Number(process.env.PORT || 8792);
const USD_PRICE = Number(process.env.USD_PRICE || 0.1);
const XLM_RATE = Number(process.env.XLM_USD || 0.35);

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
  const res = await H.submitTransaction(tx);
  return res.hash;
};

// Finality takes a ledger or two; a client retries while the chain catches up.
const call = async (url, body, attempts = 10) => {
  for (let i = 0; i < attempts; i += 1) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const out = await res.json();
    const pending = /^not_enough_confirmations/.test(out.invalidReason || out.errorReason || '');
    if (!pending) return out;
    if (i === 0) console.log('WAIT     one ledger to close (finality)…');
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('never reached finality');
};

const main = async () => {
  const payer = keypair('payer');
  const merchant = keypair('merchant');
  const payee = merchant.publicKey();
  console.log(`payer    ${payer.publicKey()}`);
  console.log(`merchant ${payee}`);
  await fund(payer.publicKey());

  const quotes = createQuoteStore();
  const receipts = createReceiptStore({ file: process.env.SPENT_LOG || 'spent.jsonl' });
  const server = createServer({
    verifier: createStellarVerifier({ minConfirmations: 2 }),
    quotes,
    receipts,
    payee,
    offers: [{ asset: { type: 'native', symbol: 'XLM' }, rate: XLM_RATE }],
    usdPrice: USD_PRICE,
    log: () => {},
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const base = `http://127.0.0.1:${PORT}`;

  try {
    const supported = await (await fetch(`${base}/facilitator/supported`)).json();
    console.log(`SUPPORTED ${supported.kinds[0].scheme} on ${supported.kinds[0].network}`);

    // 1) quote-bound
    const quoteRes = await fetch(`${base}/v1/market/BTC`);
    const quote = await quoteRes.json();
    const term = quote.accepts[0];
    const memo = term.extra.memo;
    console.log(`402      ${term.maxAmountRequired} ${term.asset} -> ${term.payTo.slice(0, 8)}…  memo ${memo}`);
    const tx1 = await pay(payer, payee, term.maxAmountRequired, memo);

    const bound = {
      x402Version: 2,
      paymentPayload: { scheme: 'stellar', network: NETWORK_PASSPHRASE, payload: { txHash: tx1, memo } },
      paymentRequirements: {
        scheme: 'stellar',
        network: NETWORK_PASSPHRASE,
        resource: term.resource,
        payTo: term.payTo,
        maxAmountRequired: term.maxAmountRequired,
        asset: term.asset,
        extra: { memo },
      },
    };
    const verified = await call(`${base}/facilitator/verify`, bound);
    console.log(`VERIFY   isValid=${verified.isValid} payer ${String(verified.payer).slice(0, 8)}…`);
    const settled = await call(`${base}/facilitator/settle`, bound);
    console.log(`SETTLE   success=${settled.success} ${settled.transaction?.slice(0, 16)}… ledger ${settled.receipt?.ledger}`);
    const replayed = await call(`${base}/facilitator/settle`, bound);
    console.log(`REPLAY   success=${replayed.success} (${replayed.errorReason})`);

    // 2) stateless: a merchant with its own payee and its own price
    const memo2 = 'stateless-demo-1';
    const tx2 = await pay(payer, payee, '0.5000000', memo2);
    const external = {
      x402Version: 2,
      paymentPayload: { scheme: 'stellar', network: NETWORK_PASSPHRASE, payload: { txHash: tx2, memo: memo2 } },
      paymentRequirements: {
        scheme: 'stellar',
        network: NETWORK_PASSPHRASE,
        resource: 'https://chart-shop.example/chart/ETH',
        payTo: payee,
        maxAmountRequired: '0.5000000',
        asset: 'native',
        extra: { memo: memo2 },
      },
    };
    const extVerified = await call(`${base}/facilitator/verify`, external);
    const extSettled = await call(`${base}/facilitator/settle`, external);
    console.log(`EXTERNAL isValid=${extVerified.isValid} success=${extSettled.success} ${extSettled.transaction?.slice(0, 16)}…`);
    console.log(`         resource ${extSettled.receipt?.resource} amount ${extSettled.receipt?.amount} ${extSettled.receipt?.asset}`);

    // 3) a merchant that does not even price its own item: ask us for the quote
    const quotedRes = await fetch(`${base}/facilitator/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resource: 'https://chart-shop.example/chart/SOL', usd: 0.05, payTo: payee }),
    });
    const quoted = await quotedRes.json();
    const qTerm = quoted.accepts[0];
    console.log(`QUOTE    ${qTerm.maxAmountRequired} ${qTerm.asset} for $0.05  memo ${quoted.quoteId}  expires ${quoted.expiresAt}`);
    const tx3 = await pay(payer, qTerm.payTo, qTerm.maxAmountRequired, qTerm.extra.memo);
    const qSettled = await call(`${base}/facilitator/settle`, {
      x402Version: 2,
      paymentPayload: { scheme: 'stellar', network: NETWORK_PASSPHRASE, payload: { txHash: tx3, memo: quoted.quoteId } },
      paymentRequirements: {
        scheme: 'stellar',
        network: NETWORK_PASSPHRASE,
        resource: qTerm.resource,
        payTo: qTerm.payTo,
        maxAmountRequired: qTerm.maxAmountRequired,
        asset: qTerm.asset,
        extra: { memo: quoted.quoteId },
      },
    });
    console.log(`QUOTED   success=${qSettled.success} ${qSettled.transaction?.slice(0, 16)}… amount ${qSettled.receipt?.amount} ${qSettled.receipt?.asset}`);

    console.log('');
    console.log(`tx quote-bound https://stellar.expert/explorer/testnet/tx/${tx1}`);
    console.log(`tx stateless   https://stellar.expert/explorer/testnet/tx/${tx2}`);
    console.log(`tx quoted      https://stellar.expert/explorer/testnet/tx/${tx3}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
};

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
