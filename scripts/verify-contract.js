// Check the receipt book's rules against the live contract, not a mock.
//
//   node scripts/verify-contract.js [contractId]
//
// A real `record` is sent (one testnet transaction), and the rules that must hold
// are probed with simulations, which cost nothing and cannot change state:
//   * the same ledger cannot be recorded twice          -> AlreadyRecorded
//   * a non-positive amount is refused                  -> NotPositive
//   * another account cannot record on the merchant's book -> auth failure
// Then the total is read back and compared with what was sent.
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

const RPC_URL = process.env.SOROBAN_RPC || 'https://soroban-testnet.stellar.org';
const server = new rpc.Server(RPC_URL);
// Prefer the v3 book when it is the one deployed: `record` still exists there, and
// the quote registry is exercised by `npm run quote:anchor` and `npm run quotes`.
const defaultId = fs.existsSync('.keys/receipt_contract_v3.id')
  ? fs.readFileSync('.keys/receipt_contract_v3.id', 'utf8').trim()
  : fs.readFileSync('.keys/receipt_contract.id', 'utf8').trim();
const contractId = process.argv[2] || process.env.RECEIPT_CONTRACT || defaultId;
const merchant = Keypair.fromSecret(fs.readFileSync('.keys/merchant.secret', 'utf8').trim());
const contract = new Contract(contractId);
const RESOURCE = process.env.RESOURCE || 'verify_probe';
const resourceSym = nativeToScVal(RESOURCE, { type: 'symbol' });
const ASSET = process.env.ASSET || 'native';
const assetSym = nativeToScVal(ASSET, { type: 'symbol' });

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}     ${name}${detail ? ` — ${detail}` : ''}`);
  ok ? (pass += 1) : (fail += 1);
};

async function sim({ signer = merchant, amount, ledger, payer }) {
  const account = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(
      contract.call(
        'record',
        Address.fromString(payer).toScVal(),
        resourceSym,
        assetSym,
        nativeToScVal(BigInt(amount), { type: 'i128' }),
        nativeToScVal(BigInt(ledger), { type: 'u64' }),
      ),
    )
    .setTimeout(60)
    .build();
  const res = await server.simulateTransaction(tx);
  return { res, tx };
}

async function send(signer, tx) {
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signer);
  const sent = await server.sendTransaction(prepared);
  let got = await server.getTransaction(sent.hash);
  for (let i = 0; i < 30 && got.status === 'NOT_FOUND'; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    got = await server.getTransaction(sent.hash);
  }
  if (got.status !== 'SUCCESS') throw new Error(`tx ${sent.hash}: ${got.status}`);
  return sent.hash;
}

async function total() {
  const account = await server.getAccount(merchant.publicKey());
  const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(contract.call('total', resourceSym, assetSym))
    .setTimeout(60)
    .build();
  const res = await server.simulateTransaction(tx);
  return BigInt(scValToNative(res.result.retval));
}

console.log(`contract ${contractId}`);
console.log(`merchant ${merchant.publicKey()}`);

const before = await total();
const ledger = Number((await server.getLatestLedger()).sequence) + 1;
const payer = merchant.publicKey();

// 1. a real record
const first = await sim({ amount: 100, ledger, payer });
const hash = await send(merchant, first.tx);
const after = await total();
check('record is accepted and moves the total by exactly the amount', after === before + 100n, `${before} -> ${after} (tx ${hash.slice(0, 12)}…)`);

// 2. the same ledger again
const dup = await sim({ amount: 100, ledger, payer });
const dupErr = rpc.Api.isSimulationError(dup.res) ? dup.res.error : 'no error';
check('the same ledger cannot be counted twice', String(dupErr).includes('AlreadyRecorded') || String(dupErr).includes('Error(Contract, #1)'), String(dupErr).slice(0, 80));

// 3. a non-positive amount
const zero = await sim({ amount: 0, ledger: ledger + 1, payer });
const zeroErr = rpc.Api.isSimulationError(zero.res) ? zero.res.error : 'no error';
check('a zero amount is refused', String(zeroErr).includes('NotPositive') || String(zeroErr).includes('Error(Contract, #2)'), String(zeroErr).slice(0, 80));

// 4. someone else's key
// An existing account that is not the merchant: the meter's payer, if present,
// so no friendbot round-trip is needed.
const stranger = (() => {
  try {
    return Keypair.fromSecret(fs.readFileSync('.keys/payer.secret', 'utf8').trim());
  } catch {
    return Keypair.random();
  }
})();
const foreign = await sim({ signer: stranger, amount: 100, ledger: ledger + 2, payer: stranger.publicKey() });
let foreignErr = 'accepted';
try {
  await send(stranger, foreign.tx);
} catch (err) {
  foreignErr = err.message;
}
check('another account cannot record on this book', foreignErr !== 'accepted', String(foreignErr).slice(0, 100));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
