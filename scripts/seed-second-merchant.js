// Seed a second, independent merchant in the network tracker.
//
// The tracker's claim is that it aggregates merchants that have nothing to do with
// each other: no shared server, no shared database, only the same contract and the
// same event shape. One merchant cannot demonstrate that, so this script deploys a
// second receipt book owned by a different key and books a few calls in it.
//
//   node scripts/seed-second-merchant.js [--key .keys/payer.secret] [--label "Chart Shop"]
//
// It reuses the already-uploaded wasm (its hash is read from .keys/receipt_wasm.hash
// or passed with --wasm-hash), so the only on-chain steps are create, init and record.
import fs from 'node:fs';
import {
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
  nativeToScVal,
  scValToNative,
} from '@stellar/stellar-sdk';

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const RPC_URL = process.env.SOROBAN_RPC || 'https://soroban-testnet.stellar.org';
const server = new rpc.Server(RPC_URL);
const keyFile = arg('--key', '.keys/payer.secret');
const wasmHash = arg('--wasm-hash', fs.existsSync('.keys/receipt_wasm.hash') ? fs.readFileSync('.keys/receipt_wasm.hash', 'utf8').trim() : null);
if (!wasmHash) throw new Error('no wasm hash: pass --wasm-hash or write .keys/receipt_wasm.hash');

const merchant = Keypair.fromSecret(fs.readFileSync(keyFile, 'utf8').trim());
const payerFile = arg('--payer-key', '.keys/merchant.secret');
const payer = fs.existsSync(payerFile)
  ? Keypair.fromSecret(fs.readFileSync(payerFile, 'utf8').trim())
  : merchant;
console.log(`merchant B ${merchant.publicKey()} (key ${keyFile})`);

async function submit(tx, signer) {
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`send failed: ${JSON.stringify(sent.errorResult)}`);
  let got = await server.getTransaction(sent.hash);
  for (let i = 0; i < 30 && got.status === 'NOT_FOUND'; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    got = await server.getTransaction(sent.hash);
  }
  if (got.status !== 'SUCCESS') throw new Error(`tx ${sent.hash} ${got.status}`);
  return { hash: sent.hash, returnValue: got.returnValue };
}

const existing = arg('--contract', null);
let contract;

if (existing) {
  // Book sales on a receipt book that already exists (used to give the tracker a
  // second payer on the same merchant).
  contract = new Contract(existing);
  console.log(`CONTRACT ${existing} (existing)`);
} else {
  const { createHash } = await import('node:crypto');
  const salt = createHash('sha256').update(process.env.SALT || `orbit-merchant-b-${Date.now()}`).digest();

  // 1. create a fresh instance from the same code
  const account = await server.getAccount(merchant.publicKey());
  const createTx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(
      Operation.createCustomContract({
        address: Address.fromString(merchant.publicKey()),
        wasmHash: Buffer.from(wasmHash, 'hex'),
        salt,
      }),
    )
    .setTimeout(60)
    .build();
  const created = await submit(createTx, merchant);
  contract = new Contract(Address.fromScVal(created.returnValue).toString());
  console.log(`create   ${created.hash}`);
  console.log(`CONTRACT ${contract.contractId()}`);

  // 2. become the only writer
  const initAccount = await server.getAccount(merchant.publicKey());
  const initTx = new TransactionBuilder(initAccount, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(contract.call('init', Address.fromString(merchant.publicKey()).toScVal()))
    .setTimeout(60)
    .build();
  console.log(`init     ${(await submit(initTx, merchant)).hash}`);
}

// 3. book three paid calls, in two assets, for a different buyer
const sales = [
  { resource: 'chart_eth', asset: 'native', amount: 2_100_000n },
  { resource: 'chart_eth', asset: 'native', amount: 2_100_000n },
  { resource: 'wallet_risk', asset: 'usdc', amount: 350_000n },
];
for (const sale of sales) {
  const ledger = Number((await server.getLatestLedger()).sequence);
  const acc = await server.getAccount(merchant.publicKey());
  const tx = new TransactionBuilder(acc, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(
      contract.call(
        'record',
        Address.fromString(payer.publicKey()).toScVal(),
        nativeToScVal(sale.resource, { type: 'symbol' }),
        nativeToScVal(sale.asset, { type: 'symbol' }),
        nativeToScVal(sale.amount, { type: 'i128' }),
        nativeToScVal(BigInt(ledger), { type: 'u64' }),
      ),
    )
    .setTimeout(60)
    .build();
  console.log(`record   ${(await submit(tx, merchant)).hash} (${sale.resource} ${sale.asset} ${sale.amount}, ledger ${ledger})`);
}

// 4. read the book back
const readAcc = await server.getAccount(merchant.publicKey());
const readTx = new TransactionBuilder(readAcc, { fee: '1000000', networkPassphrase: Networks.TESTNET })
  .addOperation(contract.call('resources'))
  .setTimeout(60)
  .build();
const sim = await server.simulateTransaction(readTx);
console.log(`resources ${JSON.stringify(scValToNative(sim.result.retval))}`);

fs.appendFileSync('.keys/receipt_contracts.id', `${contract.contractId()} ${arg('--label', 'Chart Shop')}\n`);
console.log(`\nappended to .keys/receipt_contracts.id`);
