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

const all = args.includes('--all');
const wanted = all
  ? entries.slice().reverse().filter((e) => e.chainQuote)
  : entries
      .slice()
      .reverse()
      .filter((e) => (txArg ? e.txHash === txArg : memoFlag ? e.memo === memoFlag : false));
if (wanted.length === 0) {
  console.log(`no receipt line for ${all ? '--all (no receipt has a committed price)' : txArg || memoFlag || '(nothing given)'} in ${file}`);
  console.log('pass a payment tx hash, --memo <nonce>, or --all; run the demo first if the log is empty');
  process.exit(2);
}

const contractId =
  process.env.CONTRACT_ID ||
  process.env.QUOTE_CONTRACT ||
  (fs.existsSync('.keys/receipt_contract_v3.id') ? fs.readFileSync('.keys/receipt_contract_v3.id', 'utf8').trim() : null);
const secret = fs.existsSync('.keys/merchant.secret') ? fs.readFileSync('.keys/merchant.secret', 'utf8').trim() : null;

const H = new Horizon.Server(process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org');
const server = new rpc.Server(process.env.SOROBAN_RPC || 'https://soroban-testnet.stellar.org');

let contract = null;
let merchant = null;
if (contractId && secret) {
  contract = new Contract(contractId);
  merchant = Keypair.fromSecret(secret);
}

const readContract = async (method, arg) => {
  const acct = await server.getAccount(merchant.publicKey());
  const built = new TransactionBuilder(acct, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(contract.call(method, arg))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(built);
  const retval = sim && sim.result && sim.result.retval;
  return retval ? { ok: true, value: scValToNative(retval) } : { ok: false, detail: sim && sim.error };
};

async function checkOne(receipt, { verbose = true } = {}) {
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

  if (verbose) {
    console.log(`receipt   ${receipt.resource}  ${receipt.amount} ${receipt.assetLabel || ''}  ${receipt.txHash}`);
    console.log(
      `payment   ${payment.ok ? 'OK' : 'FAIL'} ${
        payment.ok
          ? `${payment.payment.amountStroops} stroops from ${payment.payment.from} (ledger ${tx.ledger_attr ?? '?'})`
          : payment.reason
      }`,
    );
  }

  if (!contract) {
    return { ok: payment.ok, verdict: payment.ok ? 'OK: payment verified (no contract configured)' : `FAIL: ${payment.reason}`, receipt };
  }

  const entryName = quoteEntry(receipt.memo, receipt.asset);
  const state = await readContract('quote_state', nativeToScVal(entryName, { type: 'symbol' }));
  const quote = await readContract('quote', nativeToScVal(entryName, { type: 'symbol' }));
  if (verbose) {
    console.log(`committed ${quote.ok ? JSON.stringify(quote.value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : quote.detail}  (${entryName})`);
    console.log(`state     ${state.ok ? state.value : `unreadable: ${state.detail}`}`);
  }

  let verdict = 'no committed price on chain for this receipt';
  if (quote.ok && state.ok) {
    const amountMatches = BigInt(quote.value.amount) === BigInt(Math.round(Number(receipt.amount) * 1e7));
    const resourceOk = quote.value.resource === String(receipt.resource).replace(/[^A-Za-z0-9_]/g, '_');
    const assetOk = quote.value.asset === assetSymbol(receipt.asset);
    verdict =
      state.value === 'paid' && amountMatches && resourceOk && assetOk
        ? 'OK: the payment matches the price committed on chain, and the quote is burned'
        : `MISMATCH: state=${state.value} amount=${amountMatches} resource=${resourceOk} asset=${assetOk}`;
    if (verbose && receipt.chainQuote?.txHash) {
      console.log(`settle    https://stellar.expert/explorer/testnet/tx/${receipt.chainQuote.txHash}`);
    }
  }
  if (verbose) console.log(`verdict   ${verdict}`);
  return { ok: payment.ok && verdict.startsWith('OK'), verdict, receipt, entry: entryName };
}

let failed = 0;
for (const receipt of wanted) {
  try {
    const result = await checkOne(receipt, { verbose: !all });
    if (all) {
      console.log(`${result.ok ? 'OK  ' : 'FAIL'} ${receipt.txHash.slice(0, 12)}… ${receipt.amount} ${receipt.assetLabel || ''} ${receipt.resource} — ${result.verdict}`);
    }
    if (!result.ok) failed += 1;
  } catch (err) {
    failed += 1;
    console.log(`${all ? 'FAIL ' : ''}${receipt.txHash.slice(0, 12)}… ${err.message}`);
  }
}
if (all) console.log(`\n${wanted.length - failed}/${wanted.length} receipts with a committed price check out`);
process.exit(failed === 0 ? 0 : 1);
