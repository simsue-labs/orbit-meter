// Deploy the receipt book to Stellar testnet and record one real paid call in it.
//
//   node scripts/deploy-receipt-contract.js [path/to/orbit_receipt.wasm]
//
// No stellar-cli: the upload, the contract creation and the invoke are three
// ordinary Soroban transactions, built with the same SDK the meter already uses.
// The merchant key in .keys/merchant.secret signs, so the book's writer is the
// account the meter is paid at.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Address,
  Contract,
  Keypair,
  Operation,
  TransactionBuilder,
  Networks,
  rpc,
  xdr,
  nativeToScVal,
  scValToNative,
} from '@stellar/stellar-sdk';

const RPC_URL = process.env.SOROBAN_RPC || 'https://soroban-testnet.stellar.org';
const server = new rpc.Server(RPC_URL);
const wasmPath = process.argv[2] || process.env.WASM_PATH || '../../work/_cargo_target/wasm32v1-none/release/orbit_receipt.wasm';

const secret = fs.readFileSync('.keys/merchant.secret', 'utf8').trim();
const merchant = Keypair.fromSecret(secret);
console.log(`merchant ${merchant.publicKey()}`);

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
  return { hash: sent.hash, result: got.returnValue };
}

const account = await server.getAccount(merchant.publicKey());
const wasm = fs.readFileSync(wasmPath);
console.log(`wasm     ${wasm.length} bytes from ${path.basename(wasmPath)}`);

// 1. upload
const uploadTx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.uploadContractWasm({ wasm }))
  .setTimeout(60)
  .build();
const uploaded = await submit(uploadTx, merchant);
const wasmHash = Buffer.from(scValToNative(uploaded.result));
console.log(`upload   ${uploaded.hash}`);
console.log(`hash     ${Buffer.from(wasmHash).toString('hex')}`);

// 2. create the contract instance
const account2 = await server.getAccount(merchant.publicKey());
// The salt must be exactly 32 bytes. Hashing a label gives a deterministic address
// for a label, and a fresh label per run keeps the create from colliding.
const salt = crypto
  .createHash('sha256')
  .update(process.env.CONTRACT_SALT || `orbit-receipt-${Date.now()}`)
  .digest();
const createTx = new TransactionBuilder(account2, { fee: '1000000', networkPassphrase: Networks.TESTNET })
  .addOperation(
    Operation.createCustomContract({
      address: Address.fromString(merchant.publicKey()),
      wasmHash,
      salt,
    }),
  )
  .setTimeout(60)
  .build();
const created = await submit(createTx, merchant);
const contractId = Address.fromScVal(created.result).toString();
console.log(`create   ${created.hash}`);
console.log(`CONTRACT ${contractId}`);

// 3. init + one real receipt
const contract = new Contract(contractId);
const account3 = await server.getAccount(merchant.publicKey());
const initTx = new TransactionBuilder(account3, { fee: '1000000', networkPassphrase: Networks.TESTNET })
  .addOperation(contract.call('init', Address.fromString(merchant.publicKey()).toScVal()))
  .setTimeout(60)
  .build();
console.log(`init     ${(await submit(initTx, merchant)).hash}`);

const ledger = Number((await server.getLatestLedger()).sequence);
const account4 = await server.getAccount(merchant.publicKey());
const recordTx = new TransactionBuilder(account4, { fee: '1000000', networkPassphrase: Networks.TESTNET })
  .addOperation(
    contract.call(
      'record',
      Address.fromString(process.env.PAYER || merchant.publicKey()).toScVal(),
      nativeToScVal('market_btc', { type: 'symbol' }),
      nativeToScVal(process.env.ASSET || 'native', { type: 'symbol' }),
      nativeToScVal(8453683n, { type: 'i128' }), // 0.8453683 XLM in stroops
      nativeToScVal(BigInt(ledger), { type: 'u64' }),
    ),
  )
  .setTimeout(60)
  .build();
const recorded = await submit(recordTx, merchant);
console.log(`record   ${recorded.hash}`);

// 4. read it back by simulation
const account5 = await server.getAccount(merchant.publicKey());
const readTx = new TransactionBuilder(account5, { fee: '1000000', networkPassphrase: Networks.TESTNET })
  .addOperation(
    contract.call(
      'total',
      nativeToScVal('market_btc', { type: 'symbol' }),
      nativeToScVal(process.env.ASSET || 'native', { type: 'symbol' }),
    ),
  )
  .setTimeout(60)
  .build();
const sim = await server.simulateTransaction(readTx);
const total = scValToNative(sim.result.retval);
console.log(`total    ${total} base units recorded for market_btc`);

fs.writeFileSync('.keys/receipt_contract.id', `${contractId}\n`, { mode: 0o600 });
console.log(`\nwrote .keys/receipt_contract.id`);
void xdr;
