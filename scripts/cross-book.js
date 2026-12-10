#!/usr/bin/env node
// Two books, one price: does a quote live in the book that opened it?
//
//   node scripts/cross-book.js [--book-a CONTRACT_ID]
//
// Deploys a second v3 book (merchant key: .keys/payer.secret, so it is a different
// writer), opens a price in book A, and then tries to settle that same quote in book
// B. The expected answer is a refusal — a quote is a fact about one merchant's book,
// and a network of merchants must not be able to honour each other's prices.
//
// Prints each step with its transaction hash; exits 1 if book B accepts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Address, Contract, Keypair, Operation, TransactionBuilder, Networks, rpc, nativeToScVal, scValToNative } from '@stellar/stellar-sdk';

const RPC = process.env.SOROBAN_RPC || 'https://soroban-testnet.stellar.org';
const server = new rpc.Server(RPC);
const wasmPath = process.env.WASM_PATH || '../../work/_cargo_target/wasm32v1-none/release/orbit_receipt.wasm';
const args = process.argv.slice(2);
const argOf = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
};

const keyOf = (role) => Keypair.fromSecret(fs.readFileSync(`.keys/${role}.secret`, 'utf8').trim());
const merchantA = keyOf('merchant'); // book A's writer
const merchantB = keyOf('payer'); // book B's writer: a different account

const submit = async (tx, signer) => {
  let prepared;
  try {
    prepared = await server.prepareTransaction(tx);
  } catch (err) {
    return { status: 'REFUSED', error: err.message };
  }
  prepared.sign(signer);
  const sent = await server.sendTransaction(prepared);
  if (!sent || sent.status === 'ERROR') return { status: 'ERROR', error: JSON.stringify(sent && sent.errorResult) };
  let got = await server.getTransaction(sent.hash);
  for (let i = 0; i < 40 && got.status === 'NOT_FOUND'; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    got = await server.getTransaction(sent.hash);
  }
  return { status: got.status, hash: sent.hash, retval: got.returnValue ? scValToNative(got.returnValue) : null };
};

const build = async (signer, contract, method, callArgs) => {
  const acct = await server.getAccount(signer.publicKey());
  return new TransactionBuilder(acct, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(contract.call(method, ...callArgs))
    .setTimeout(60)
    .build();
};

const read = async (signer, contract, method, callArgs) => {
  const acct = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(acct, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(contract.call(method, ...callArgs))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  const retval = sim && sim.result && sim.result.retval;
  return retval ? { ok: true, value: scValToNative(retval) } : { ok: false, detail: sim && sim.error };
};

// Book A: the one the walkthrough wrote to (or one named on the command line).
const bookAId =
  argOf('--book-a') ||
  process.env.QUOTE_CONTRACT ||
  (fs.existsSync('.keys/receipt_contract_v3.id') ? fs.readFileSync('.keys/receipt_contract_v3.id', 'utf8').trim() : null);
if (!bookAId) {
  console.error('no book A: pass --book-a <contract id>');
  process.exit(2);
}

// Book B: a fresh v3 deployment written by a different account.
const acct = await server.getAccount(merchantB.publicKey());
const wasm = fs.readFileSync(wasmPath);
const uploaded = await submit(
  new TransactionBuilder(acct, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.uploadContractWasm({ wasm }))
    .setTimeout(60)
    .build(),
  merchantB,
);
console.log(`upload    ${uploaded.hash} (${uploaded.status})`);
const wasmHash = Buffer.from(uploaded.retval);
const acct2 = await server.getAccount(merchantB.publicKey());
const salt = crypto.createHash('sha256').update(`orbit-receipt-v3-b-${Date.now()}`).digest();
const created = await submit(
  new TransactionBuilder(acct2, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.createCustomContract({ address: Address.fromString(merchantB.publicKey()), wasmHash, salt }))
    .setTimeout(60)
    .build(),
  merchantB,
);
const bookBId = String(created.retval);
console.log(`create    ${created.hash} -> ${bookBId}`);

const bookA = new Contract(bookAId);
const bookB = new Contract(bookBId);
console.log(`init      ${(await submit(await build(merchantB, bookB, 'init', [Address.fromString(merchantB.publicKey()).toScVal()]), merchantB)).hash}`);

// One price, opened by book A only.
const nonce = crypto.randomBytes(7).toString('hex');
const entry = `${nonce}_native`;
const expires = BigInt(Math.floor(Date.now() / 1000) + 600);
const opened = await submit(
  await build(merchantA, bookA, 'open_quote', [
    nativeToScVal(entry, { type: 'symbol' }),
    nativeToScVal('_v1_market_BTC', { type: 'symbol' }),
    nativeToScVal('native', { type: 'symbol' }),
    nativeToScVal(5_000_000n, { type: 'i128' }),
    nativeToScVal(expires, { type: 'u64' }),
  ]),
  merchantA,
);
console.log(`open(A)   ${opened.hash} (${opened.status}) entry ${entry}`);

const stateA = await read(merchantA, bookA, 'quote_state', [nativeToScVal(entry, { type: 'symbol' })]);
const stateB = await read(merchantB, bookB, 'quote_state', [nativeToScVal(entry, { type: 'symbol' })]);
console.log(`state A   ${stateA.ok ? stateA.value : stateA.detail}`);
console.log(`state B   ${stateB.ok ? stateB.value : stateB.detail}`);

// The interesting case: book B tries to settle a quote it never opened.
const stolen = await submit(
  await build(merchantB, bookB, 'settle_quote', [
    nativeToScVal(entry, { type: 'symbol' }),
    Address.fromString(merchantB.publicKey()).toScVal(),
    nativeToScVal('_v1_market_BTC', { type: 'symbol' }),
    nativeToScVal('native', { type: 'symbol' }),
    nativeToScVal(5_000_000n, { type: 'i128' }),
    nativeToScVal(BigInt(1), { type: 'u64' }),
  ]),
  merchantB,
);
console.log(`settle(B) ${stolen.status} ${stolen.error || stolen.hash || ''}`);

const callsB = await read(merchantB, bookB, 'calls', [nativeToScVal('_v1_market_BTC', { type: 'symbol' })]);
console.log(`calls B   ${callsB.ok ? callsB.value : callsB.detail} (must be 0)`);

const refused = stolen.status === 'REFUSED';
console.log(`\n${refused ? 'OK' : 'PROBLEM'}: a price opened in book A ${refused ? 'cannot' : 'COULD'} be settled in book B`);
console.log(`book A ${bookAId}\nbook B ${bookBId}`);
process.exit(refused ? 0 : 1);
