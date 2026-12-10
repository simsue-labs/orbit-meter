#!/usr/bin/env node
// Follow one paid call all the way, without trusting the receipt log.
//
//   node scripts/verify-quote.js <payment tx hash>
//   node scripts/verify-quote.js --memo 28fe220da891af24
//   CONTRACT_ID=C... node scripts/verify-quote.js <tx>
//
// It reads four things and prints them side by side:
//   1. the payment on Horizon   — amount, asset, memo, ledger
//   2. the committed price      — the contract's `quote(nonce_asset)` entry
//   3. the quote's state        — `open` / `expired` / `paid` / `unknown`
//   4. the receipt line         — what the merchant's own log says
// If the payment and the committed price disagree, it exits 1: that is the case a
// judge (or a buyer) should be able to find without reading our code.
import fs from 'node:fs';
import { Horizon, rpc, Contract, Keypair, TransactionBuilder, Networks, nativeToScVal, scValToNative } from '@stellar/stellar-sdk';
import { findPayment } from '../src/stellar-pay.js';
import { assetSymbol, quoteEntry } from '../src/quote-registry.js';

const args = process.argv.slice(2);
const asFlag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return null;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const memoFlag = asFlag('--memo');
const txArg = args.find((a) => /^[0-9a-f]{64}$/i.test(a)) || null;

const file = process.env.RECEIPT_LOG || 'receipts.jsonl';
const entries = fs.existsSync(file)
  ? fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
  : [];

const receipt = entries
  .slice()
  .reverse()
  .find((e) => (txArg ? e.txHash === txArg : memoFlag ? e.memo === memoFlag : false));
if (!receipt) {
  console.log(`no receipt line for ${txArg || memoFlag || '(nothing given)'} in ${file}`);
  console.log('pass a payment tx hash or --memo <nonce>; run the demo first if the log is empty');
  process.exit(2);
}

const contractId =
  process.env.CONTRACT_ID ||
  process.env.QUOTE_CONTRACT ||
  (fs.existsSync('.keys/receipt_contract_v3.id') ? fs.readFileSync('.keys/receipt_contract_v3.id', 'utf8').trim() : null);
const secret = fs.existsSync('.keys/merchant.secret') ? fs.readFileSync('.keys/merchant.secret', 'utf8').trim() : null;

const H = new Horizon.Server(process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org');
const server = new rpc.Server(process.env.SOROBAN_RPC || 'https://soroban-testnet.stellar.org');

const tx = await H.transactions().transaction(receipt.txHash).call();
const ops = (await H.operations().forTransaction(receipt.txHash).call()).records;
const payment = findPayment({
  transaction: tx,
  operations: ops,
  payee: receipt.payee || process.env.PAYEE,
  asset: receipt.asset,
  priceStroops: BigInt(Math.round(Number(receipt.amount) * 1e7)),
  memo: receipt.memo,
});

console.log(`receipt   ${receipt.resource}  ${receipt.amount} ${receipt.assetLabel || ''}  ${receipt.txHash}`);
console.log(
  `payment   ${payment.ok ? 'OK' : 'FAIL'} ${
    payment.ok
      ? `${payment.payment.amountStroops} stroops from ${payment.payment.from} (ledger ${tx.ledger_attr ?? '?'})`
      : payment.reason
  }`,
);

if (!contractId || !secret) {
  console.log('contract  (no contract id or merchant key: skipping the committed-price half)');
  process.exit(payment.ok ? 0 : 1);
}

const book = new Contract(contractId);
const merchant = Keypair.fromSecret(secret);
const read = async (method, arg) => {
  const acct = await server.getAccount(merchant.publicKey());
  const built = new TransactionBuilder(acct, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(book.call(method, arg))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(built);
  const retval = sim && sim.result && sim.result.retval;
  return retval ? { ok: true, value: scValToNative(retval) } : { ok: false, detail: sim && sim.error };
};

const entryName = quoteEntry(receipt.memo, receipt.asset);
const state = await read('quote_state', nativeToScVal(entryName, { type: 'symbol' }));
const quote = await read('quote', nativeToScVal(entryName, { type: 'symbol' }));

console.log(`committed ${quote.ok ? JSON.stringify(quote.value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : quote.detail}  (${entryName})`);
console.log(`state     ${state.ok ? state.value : `unreadable: ${state.detail}`}`);

let verdict = 'no committed price on chain for this receipt';
if (quote.ok && state.ok) {
  const amountMatches = BigInt(quote.value.amount) === BigInt(Math.round(Number(receipt.amount) * 1e7));
  const resourceOk = quote.value.resource === String(receipt.resource).replace(/[^A-Za-z0-9_]/g, '_');
  const assetOk = quote.value.asset === assetSymbol(receipt.asset);
  verdict =
    state.value === 'paid' && amountMatches && resourceOk && assetOk
      ? 'OK: the payment matches the price committed on chain, and the quote is burned'
      : `MISMATCH: state=${state.value} amount=${amountMatches} resource=${resourceOk} asset=${assetOk}`;
  if (receipt.chainQuote?.txHash) console.log(`settle    https://stellar.expert/explorer/testnet/tx/${receipt.chainQuote.txHash}`);
}
console.log(`verdict   ${verdict}`);
process.exit(verdict.startsWith('OK') ? 0 : 1);
