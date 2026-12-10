// End-to-end demo on Stellar testnet: real accounts, a real payment, a real
// verification. Nothing here is mocked — the only thing that is not "production"
// is the network, which is the testnet on purpose (no funds, free accounts).
//
//   node src/demo.js
import { Keypair, Horizon, TransactionBuilder, Networks, Operation, Asset, BASE_FEE, Memo } from '@stellar/stellar-sdk';
import fs from 'node:fs';
import { createServer } from './meter.js';
import { createStellarVerifier } from './stellar-pay.js';

const H = new Horizon.Server(process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org');
const PORT = Number(process.env.PORT || 8791);
const PRICE = process.env.PRICE_XLM || '1.00';
const PREMIUM = process.env.PREMIUM_XLM || '2.00';

// Reuse the persisted testnet accounts when they exist (see
// scripts/make-accounts.js), so repeated runs and the README point at the same
// on-chain history. Without them the demo falls back to fresh random accounts.
const persisted = (role) => {
  const file = `.keys/${role}.secret`;
  try {
    return Keypair.fromSecret(fs.readFileSync(file, 'utf8').trim());
  } catch {
    return null;
  }
};

const fund = async (publicKey) => {
  const res = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
  if (!res.ok && res.status !== 200) throw new Error(`friendbot ${res.status}`);
  // friendbot already-funded accounts answer 400; either way, load the account
  return res.status;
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

const paidHeader = (txHash, memo) =>
  Buffer.from(JSON.stringify({ txHash, memo })).toString('base64');

// Stellar closes a ledger every ~5s. A merchant that asks for two ledgers has to
// let one close; the client simply retries until the answer is not "not enough
// confirmations yet", which is exactly what a buyer would do.
const settle = async (url, txHash, memo, attempts = 8) => {
  for (let i = 0; i < attempts; i += 1) {
    const res = await fetch(url, { headers: { 'x-payment': paidHeader(txHash, memo) } });
    const body = await res.json();
    const pending = res.status === 402 && String(body.error || '').startsWith('not_enough_confirmations');
    if (!pending) return { res, body };
    if (i === 0) console.log('WAIT     one ledger to close (finality)…');
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('never reached finality');
};

async function main() {
  const payer = persisted('payer') || Keypair.random();
  const merchant = persisted('merchant') || Keypair.random();
  console.log(`payer    ${payer.publicKey()}`);
  console.log(`merchant ${merchant.publicKey()}   (the meter's payee)`);
  console.log('funding both through Stellar testnet friendbot…');
  await fund(payer.publicKey());
  await fund(merchant.publicKey());

  const verifier = createStellarVerifier({ minConfirmations: 2 });
  const server = createServer({ verifier, payee: merchant.publicKey(), price: PRICE, premiumPrice: PREMIUM });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const base = `http://127.0.0.1:${PORT}`;

  try {
    const first = await (await fetch(`${base}/v1/market/BTC`)).json();
    const term = first.accepts[0];
    console.log(`\n402      ${term.scheme} ${term.maxAmountRequired} ${term.asset} -> ${term.payTo.slice(0, 12)}…  memo "${term.extra.memo}"`);

    const tx1 = await pay(payer, term.payTo, '1.50', term.extra.memo);
    console.log(`PAY      sent 1.50 XLM with memo "${term.extra.memo}" -> ${tx1}`);

    const { res: ok, body } = await settle(`${base}/v1/market/BTC`, tx1, term.extra.memo);
    console.log(`DATA     http ${ok.status} | ${body.symbol} spot ${body.spotXlmPerUnit} XLM | paid ${body.paid.amount} XLM @ ledger ${body.paid.ledger} (${body.paid.confirmations} conf)`);

    const replay = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(tx1, term.extra.memo) } });
    console.log(`REPLAY   same hash again -> http ${replay.status} "${(await replay.json()).error}"`);

    // A second quote, deliberately underpaid.
    const deep = await (await fetch(`${base}/v1/deep/BTC`)).json();
    const deepTerm = deep.accepts[0];
    const tx2 = await pay(payer, deepTerm.payTo, '1.50', deepTerm.extra.memo);
    const under = await fetch(`${base}/v1/deep/BTC`, { headers: { 'x-payment': paidHeader(tx2, deepTerm.extra.memo) } });
    console.log(`UNDERPAY ${deepTerm.maxAmountRequired} XLM asked, 1.50 sent -> http ${under.status} "${(await under.json()).error}"`);

    // A third quote, paid with the wrong memo: the payment cannot fund a quote it
    // does not carry.
    const third = await (await fetch(`${base}/v1/market/ETH`)).json();
    const thirdTerm = third.accepts[0];
    const tx3 = await pay(payer, thirdTerm.payTo, '1.50', 'not-the-nonce');
    const wrong = await fetch(`${base}/v1/market/ETH`, { headers: { 'x-payment': paidHeader(tx3, thirdTerm.extra.memo) } });
    console.log(`MEMO     payment memo "not-the-nonce" vs quote -> http ${wrong.status} "${(await wrong.json()).error}"`);

    console.log('\nEverything above happened on Stellar testnet; the hashes are public.');
    console.log(`https://stellar.expert/explorer/testnet/tx/${tx1}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

main().catch((err) => {
  console.error('demo failed:', err.message);
  process.exitCode = 1;
});
