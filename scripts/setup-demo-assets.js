// Set up the test token the multi-asset demo settles in.
//
//   node scripts/setup-demo-assets.js
//
// On testnet there is no faucet for Circle's USDC, so the demo issues its own
// token (code TUSDC) from an account it controls, gives the buyer a trustline,
// and hands it 1,000 TUSDC. That is enough to exercise the part that matters —
// the meter quotes a dollar price in more than one asset, the buyer pays in the
// one it holds, and the verifier pins the asset by issuer. Point `USDC_ISSUER`
// at Circle's issuer and the same code path settles real USDC.
//
// Testnet only: these keys have no value.
import { Keypair, Horizon, TransactionBuilder, Networks, Operation, Asset, BASE_FEE } from '@stellar/stellar-sdk';
import fs from 'node:fs';
import path from 'node:path';

const H = new Horizon.Server(process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org');
const dir = path.join(process.cwd(), '.keys');
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const load = (role) => {
  try {
    return Keypair.fromSecret(fs.readFileSync(path.join(dir, `${role}.secret`), 'utf8').trim());
  } catch {
    return null;
  }
};

const keep = (role) => {
  const existing = load(role);
  if (existing) return existing;
  const kp = Keypair.random();
  fs.writeFileSync(path.join(dir, `${role}.secret`), `${kp.secret()}\n`, { mode: 0o600 });
  return kp;
};

const fund = async (pub) => {
  const res = await fetch(`https://friendbot.stellar.org?addr=${pub}`);
  if (!res.ok && res.status !== 400) throw new Error(`friendbot ${res.status}`);
};

async function submit(keypair, build) {
  const account = await H.loadAccount(keypair.publicKey());
  const tx = build(new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET }))
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  return H.submitTransaction(tx);
}

const issuer = keep('issuer');
const payer = load('payer') || keep('payer');
const merchant = load('merchant') || keep('merchant');
const CODE = process.env.DEMO_ASSET_CODE || 'TUSDC';
const token = new Asset(CODE, issuer.publicKey());

console.log(`issuer   ${issuer.publicKey()}   (${CODE})`);
console.log(`payer    ${payer.publicKey()}`);
console.log(`merchant ${merchant.publicKey()}`);
await fund(issuer.publicKey());
await fund(payer.publicKey());
await fund(merchant.publicKey());

// 1. both sides need a trustline before the token can move: the buyer to pay it,
//    the merchant to be paid in it.
for (const [role, kp] of [['payer', payer], ['merchant', merchant]]) {
  await submit(kp, (b) => b.addOperation(Operation.changeTrust({ asset: token })));
  console.log(`trust    ${CODE} trustline opened for the ${role}`);
}

// 2. the issuer hands the buyer 1,000 units
const res = await submit(issuer, (b) => b.addOperation(Operation.payment({ destination: payer.publicKey(), asset: token, amount: '1000' })));
console.log(`fund     paid 1000 ${CODE} -> ${res.hash}`);

fs.writeFileSync(path.join(dir, 'demo_issuer.pub'), `${issuer.publicKey()}\n`, { mode: 0o600 });
console.log(`\nDEMO_ISSUER=${issuer.publicKey()}`);
console.log(`tx       https://stellar.expert/explorer/testnet/tx/${res.hash}`);
