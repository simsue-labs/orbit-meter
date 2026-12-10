#!/usr/bin/env node
// Put a price on chain and prove the contract honours it.
//
//   node scripts/anchor-quote.js            # deploy v3 fresh, then exercise it
//   CONTRACT_ID=C... node scripts/anchor-quote.js   # reuse a deployed book
//
// What it does, in order, so the output reads as a story a judge can follow:
//   1. deploy the receipt book (v3) and `init` it with the merchant key
//   2. `open_quote` one price for /v1/market/BTC in XLM, with a real expiry
//   3. read it back (`quote`, `quote_state`) — it says `open`
//   4. try to settle it for one stroop less -> refused, nothing booked
//   5. settle it for the quoted amount -> one call booked, quote `paid`
//   6. try to settle it again -> refused
// Every transaction hash is printed and saved to work/slot_reports/b10_onchain_v3.json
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
  nativeToScVal,
  scValToNative,
} from '@stellar/stellar-sdk';

const RPC_URL = process.env.SOROBAN_RPC || 'https://soroban-testnet.stellar.org';
const server = new rpc.Server(RPC_URL);
const wasmPath =
  process.env.WASM_PATH || '../../work/_cargo_target/wasm32v1-none/release/orbit_receipt.wasm';
const secret = fs.readFileSync('.keys/merchant.secret', 'utf8').trim();
const merchant = Keypair.fromSecret(secret);
const out = { startedAt: new Date().toISOString(), rpc: RPC_URL, merchant: merchant.publicKey(), steps: [] };

const j = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
const log = (line) => {
  console.log(line);
  out.steps.push(line);
};

async function submit(tx, signer = merchant) {
  let prepared;
  try {
    prepared = await server.prepareTransaction(tx);
  } catch (err) {
    // A refused invocation fails in simulation, before a fee is paid: the host
    // error names the contract error (7 = QuoteMismatch, 8 = QuoteAlreadyPaid).
    return { hash: null, status: 'REFUSED', error: err.message };
  }
  prepared.sign(signer);
  const sent = await server.sendTransaction(prepared);
  if (!sent || sent.status === 'ERROR') {
    return { hash: sent && sent.hash, status: 'ERROR', error: JSON.stringify(sent && sent.errorResult) };
  }
  let got = await server.getTransaction(sent.hash);
  for (let i = 0; i < 40 && got.status === 'NOT_FOUND'; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    got = await server.getTransaction(sent.hash);
  }
  const retval = got.returnValue ? scValToNative(got.returnValue) : null;
  return { hash: sent.hash, status: got.status, retval };
}

const call = (contract, method, args) =>
  contract.call(method, ...args);

async function build(contract, method, args) {
  const acct = await server.getAccount(merchant.publicKey());
  return new TransactionBuilder(acct, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(call(contract, method, args))
    .setTimeout(60)
    .build();
}

async function read(contract, method, args) {
  const acct = await server.getAccount(merchant.publicKey());
  const tx = new TransactionBuilder(acct, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(call(contract, method, args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!sim || !sim.result || !sim.result.retval) return { ok: false, detail: (sim && sim.error) || 'no result' };
  return { ok: true, value: scValToNative(sim.result.retval) };
}

// 1. the book: reuse one if told to, otherwise deploy v3 fresh.
let contractId = process.env.CONTRACT_ID;
if (!contractId) {
  const acct = await server.getAccount(merchant.publicKey());
  const wasm = fs.readFileSync(wasmPath);
  log(`wasm     ${wasm.length} bytes`);
  const uploaded = await submit(
    new TransactionBuilder(acct, { fee: '1000000', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.uploadContractWasm({ wasm }))
      .setTimeout(60)
      .build(),
  );
  log(`upload   ${uploaded.hash} (${uploaded.status})`);
  const wasmHash = Buffer.from(uploaded.retval);
  const acct2 = await server.getAccount(merchant.publicKey());
  const salt = crypto.createHash('sha256').update(`orbit-receipt-v3-${Date.now()}`).digest();
  const created = await submit(
    new TransactionBuilder(acct2, { fee: '1000000', networkPassphrase: Networks.TESTNET })
      .addOperation(
        Operation.createCustomContract({ address: Address.fromString(merchant.publicKey()), wasmHash, salt }),
      )
      .setTimeout(60)
      .build(),
  );
  contractId = String(created.retval);
  log(`create   ${created.hash} -> ${contractId}`);
  const contract = new Contract(contractId);
  const initTx = await build(contract, 'init', [Address.fromString(merchant.publicKey()).toScVal()]);
  const inited = await submit(initTx);
  log(`init     ${inited.hash} (${inited.status})`);
  out.contractId = contractId;
} else {
  out.contractId = contractId;
  log(`contract ${contractId} (reused)`);
}

const contract = new Contract(contractId);
const version = await read(contract, 'version', []);
log(`version  ${JSON.stringify(version.value)}`);

// 2. the price, committed before anyone is asked to pay it
const nonce = crypto.randomBytes(8).toString('hex');
const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 600);
const amount = 10_000_000n; // 1.0000000 XLM in stroops
const openTx = await build(contract, 'open_quote', [
  nativeToScVal(`${nonce}_native`, { type: 'symbol' }),
  nativeToScVal('_v1_market_BTC', { type: 'symbol' }),
  nativeToScVal('native', { type: 'symbol' }),
  nativeToScVal(amount, { type: 'i128' }),
  nativeToScVal(expiresAt, { type: 'u64' }),
]);
const opened = await submit(openTx);
log(`open_quote ${nonce}-native ${opened.hash} (${opened.status})`);

const state1 = await read(contract, 'quote_state', [nativeToScVal(`${nonce}_native`, { type: 'symbol' })]);
const quote = await read(contract, 'quote', [nativeToScVal(`${nonce}_native`, { type: 'symbol' })]);
log(`quote_state ${j(state1.value)}  quote ${j(quote.value)}`);

// 3. a cheaper payment must be refused, and must book nothing
const underTx = await build(contract, 'settle_quote', [
  nativeToScVal(`${nonce}_native`, { type: 'symbol' }),
  Address.fromString(process.env.PAYER || merchant.publicKey()).toScVal(),
  nativeToScVal('_v1_market_BTC', { type: 'symbol' }),
  nativeToScVal('native', { type: 'symbol' }),
  nativeToScVal(amount - 1n, { type: 'i128' }),
  nativeToScVal(999_001n, { type: 'u64' }),
]);
const under = await submit(underTx);
log(`settle(underpay) ${under.hash} (${under.status}) retval ${j(under.retval)}`);

// 4. the quoted amount is booked, once
const ledger = Number((await server.getLatestLedger()).sequence);
const settleTx = await build(contract, 'settle_quote', [
  nativeToScVal(`${nonce}_native`, { type: 'symbol' }),
  Address.fromString(process.env.PAYER || merchant.publicKey()).toScVal(),
  nativeToScVal('_v1_market_BTC', { type: 'symbol' }),
  nativeToScVal('native', { type: 'symbol' }),
  nativeToScVal(amount, { type: 'i128' }),
  nativeToScVal(BigInt(ledger), { type: 'u64' }),
]);
const settled = await submit(settleTx);
log(`settle(exact)   ${settled.hash} (${settled.status}) retval ${j(settled.retval)}`);

const state2 = await read(contract, 'quote_state', [nativeToScVal(`${nonce}_native`, { type: 'symbol' })]);
const calls = await read(contract, 'calls', [nativeToScVal('_v1_market_BTC', { type: 'symbol' })]);
const total = await read(contract, 'total', [
  nativeToScVal('_v1_market_BTC', { type: 'symbol' }),
  nativeToScVal('native', { type: 'symbol' }),
]);
log(`after    state ${j(state2.value)} calls ${calls.value} total ${total.value}`);

// 5. the same quote cannot buy a second call
const againTx = await build(contract, 'settle_quote', [
  nativeToScVal(`${nonce}_native`, { type: 'symbol' }),
  Address.fromString(process.env.PAYER || merchant.publicKey()).toScVal(),
  nativeToScVal('_v1_market_BTC', { type: 'symbol' }),
  nativeToScVal('native', { type: 'symbol' }),
  nativeToScVal(amount, { type: 'i128' }),
  nativeToScVal(BigInt(ledger + 1), { type: 'u64' }),
]);
const again = await submit(againTx);
log(`settle(again)   ${again.hash} (${again.status}) retval ${j(again.retval)}`);

out.nonce = nonce;
out.finishedAt = new Date().toISOString();
const dir = path.resolve('../../work/slot_reports');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'b10_onchain_v3.json'), JSON.stringify(out, null, 2));
console.log(`\nsaved work/slot_reports/b10_onchain_v3.json`);
console.log(`contract ${contractId}`);
console.log(`open     https://stellar.expert/explorer/testnet/tx/${opened.hash}`);
console.log(`underpay https://stellar.expert/explorer/testnet/tx/${under.hash}`);
console.log(`settle   https://stellar.expert/explorer/testnet/tx/${settled.hash}`);
console.log(`again    https://stellar.expert/explorer/testnet/tx/${again.hash}`);
