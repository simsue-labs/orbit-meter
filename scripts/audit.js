// Audit the receipt log against the chain.
//
//   node scripts/audit.js [receipts.jsonl]
//
// For every line, this reads the transaction from Horizon and checks that it
// exists, succeeded, carries the recorded memo, pays the merchant in the
// recorded asset, and moved at least the recorded amount. It never trusts the
// log: the point is that a merchant, a buyer, or a judge can rerun this and get
// the same numbers the dashboard shows.
import fs from 'node:fs';
import { Horizon } from '@stellar/stellar-sdk';
import { findPayment } from '../src/stellar-pay.js';

const file = process.argv[2] || process.env.RECEIPT_LOG || 'receipts.jsonl';
const H = new Horizon.Server(process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org');

if (!fs.existsSync(file)) {
  console.error(`no receipt log at ${file} (run the demo first)`);
  process.exit(2);
}

const entries = fs
  .readFileSync(file, 'utf8')
  .split('\n')
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l));

let ok = 0;
const failures = [];
for (const e of entries) {
  try {
    const tx = await H.transactions().transaction(e.txHash).call();
    const ops = (await H.operations().forTransaction(e.txHash).call()).records;
    // The recorded amount is the amount served, which can be above the quoted
    // price (the buyer overpaid on purpose); check the payment of at least that.
    const found = findPayment({
      transaction: tx,
      operations: ops,
      payee: e.payee || process.env.PAYEE,
      asset: e.asset,
      priceStroops: BigInt(Math.round(Number(e.amount) * 1e7)),
      memo: e.memo,
    });
    if (!found.ok) throw new Error(found.reason);
    ok += 1;
    console.log(`OK       ${e.txHash.slice(0, 12)}… ${e.amount} ${e.assetLabel} ${e.resource}`);
  } catch (err) {
    failures.push({ txHash: e.txHash, reason: err.message });
    console.log(`FAIL     ${e.txHash.slice(0, 12)}… ${err.message}`);
  }
}

console.log(`\n${ok}/${entries.length} receipts confirmed on ${H.serverURL.toString()}`);
if (failures.length) {
  console.log('Unconfirmed:', JSON.stringify(failures, null, 2));
  process.exit(1);
}
