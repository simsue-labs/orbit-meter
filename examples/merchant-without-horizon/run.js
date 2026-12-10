// End-to-end: a shop with no Stellar code sells one call through the facilitator.
//
//   npm run example:merchant
//
// It starts the facilitator (Orbit Meter) and the shop, then acts as a buyer:
// take the shop's terms, pay on testnet carrying its memo, present the hash, and
// get the data. The shop never sees Horizon; the facilitator never serves data.
import { Keypair, Horizon, TransactionBuilder, Networks, Operation, Asset, BASE_FEE, Memo } from '@stellar/stellar-sdk';
import fs from 'node:fs';
import { createServer, createQuoteStore, createReceiptStore } from '../../src/meter.js';
import { createStellarVerifier, NETWORK_PASSPHRASE } from '../../src/stellar-pay.js';
import { createShop } from './shop.js';

const H = new Horizon.Server(process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org');
const FACILITATOR_PORT = Number(process.env.FACILITATOR_PORT || 8795);
const SHOP_PORT = Number(process.env.SHOP_PORT || 8796);
const PRICE = process.env.PRICE || '0.1000000';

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

const get = async (url, txHash, memo) => {
  const headers = txHash ? { 'x-payment': Buffer.from(JSON.stringify({ txHash, memo })).toString('base64') } : {};
  const res = await fetch(url, { headers });
  return { status: res.status, body: await res.json() };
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
    usdPrice: 0.1,
    log: () => {},
  });
  await new Promise((r) => facilitator.listen(FACILITATOR_PORT, '127.0.0.1', r));

  // The shop's only configuration: where the facilitator is, and where to get paid.
  const { server: shop } = createShop({
    facilitatorUrl: `http://127.0.0.1:${FACILITATOR_PORT}`,
    payTo: merchant.publicKey(),
    price: PRICE,
  });
  await new Promise((r) => shop.listen(SHOP_PORT, '127.0.0.1', r));

  const url = `http://127.0.0.1:${SHOP_PORT}/chart/BTC`;
  try {
    const quote = await get(url);
    const term = quote.body.accepts[0];
    console.log(`402      ${term.maxAmountRequired} ${term.asset} -> ${term.payTo.slice(0, 8)}…  memo ${term.extra.memo}`);

    const tx = await pay(payer, term.payTo, term.maxAmountRequired, term.extra.memo);
    console.log(`PAY      ${tx.slice(0, 16)}…`);

    let served;
    for (let i = 0; i < 10; i += 1) {
      served = await get(url, tx, term.extra.memo);
      if (served.status !== 402 || !served.body.retryable) break;
      if (i === 0) console.log('WAIT     one ledger to close (finality)…');
      await new Promise((r) => setTimeout(r, 3000));
    }
    console.log(`SERVE    http ${served.status} ${served.status === 200 ? `${served.body.symbol} ${served.body.price} paid ${served.body.paid.amount} XLM` : served.body.error}`);

    const replay = await get(url, tx, term.extra.memo);
    console.log(`REPLAY   http ${replay.status} ${replay.body.error}`);

    console.log('');
    console.log(`tx https://stellar.expert/explorer/testnet/tx/${tx}`);
  } finally {
    await new Promise((r) => shop.close(r));
    await new Promise((r) => facilitator.close(r));
  }
};

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
