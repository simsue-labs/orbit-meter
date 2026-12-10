// Create the two accounts the public demo uses, once, and keep them.
//
//   node scripts/make-accounts.js
//
// The merchant (payee) is the account the meter asks to be paid; the payer is the
// account that buys data. Both live on Stellar testnet only: testnet XLM has no
// value, which is exactly why this demo costs nothing to run.
//
// Secrets are written to .keys/ (mode 0600, git-ignored) and printed once.
import { Keypair } from '@stellar/stellar-sdk';
import fs from 'node:fs';
import path from 'node:path';

const dir = path.join(process.cwd(), '.keys');
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

for (const role of ['payer', 'merchant']) {
  const file = path.join(dir, `${role}.secret`);
  if (fs.existsSync(file)) {
    const kp = Keypair.fromSecret(fs.readFileSync(file, 'utf8').trim());
    console.log(`${role.padEnd(8)} ${kp.publicKey()}   (existing)`);
    continue;
  }
  const kp = Keypair.random();
  fs.writeFileSync(file, `${kp.secret()}\n`, { mode: 0o600 });
  console.log(`${role.padEnd(8)} ${kp.publicKey()}   (new, secret in .keys/${role}.secret)`);
}
