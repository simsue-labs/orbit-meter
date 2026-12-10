// An agent buying a call on its own: read the 402, check it against a budget,
// pick an asset it holds, pay, retry, read the data.
//
//   npm run agent
//
// Uses the same testnet accounts as `npm run demo` (payer pays, merchant is paid)
// and the same meter, so the two halves can be run against each other.
import fs from 'node:fs';
import { Keypair } from '@stellar/stellar-sdk';
import { createServer } from './meter.js';
import { createStellarVerifier } from './stellar-pay.js';
import { createReceiptLog } from './receipts.js';
import { createRateDesk } from './rates.js';
import { readPrice } from './reflector.js';
import { buy, explainChoice } from './agent.js';
import { assetKey } from './assets.js';

const PORT = Number(process.env.AGENT_DEMO_PORT || 8792);
const persisted = (role) => {
  try {
    return Keypair.fromSecret(fs.readFileSync(`.keys/${role}.secret`, 'utf8').trim());
  } catch {
    return null;
  }
};

const payer = persisted('payer');
const merchant = persisted('merchant');
if (!payer || !merchant) {
  console.error('run "npm run accounts" first so the agent has a funded payer');
  process.exit(2);
}
const demoIssuer = (() => {
  try {
    return fs.readFileSync('.keys/demo_issuer.pub', 'utf8').trim();
  } catch {
    return null;
  }
})();

const rateDesk = createRateDesk({
  fallback: { XLM: 0.35, TUSDC: 1 },
  symbols: ['XLM'],
  oracle: (symbol) => readPrice({ symbol, network: 'testnet' }),
});
await rateDesk.refresh();
const rates = Object.fromEntries(Object.entries(rateDesk.rates()).map(([k, v]) => [k, v.rate]));

const offers = [{ asset: { type: 'native', symbol: 'XLM' }, rate: rates.XLM }];
if (demoIssuer) offers.push({ asset: { type: 'credit_alphanum4', code: 'TUSDC', issuer: demoIssuer, symbol: 'TUSDC' }, rate: 1 });

const server = createServer({
  verifier: createStellarVerifier({ minConfirmations: 2 }),
  payee: merchant.publicKey(),
  offers,
  rateDesk,
  usdPrice: 0.1,
  usdPremiumPrice: 0.25,
  receiptLog: createReceiptLog({ file: 'receipts.jsonl' }),
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const base = `http://127.0.0.1:${PORT}`;

// The agent knows which assets it holds and what it thinks they are worth.
const held = new Set([assetKey({ type: 'native' })]);
if (demoIssuer) held.add(assetKey({ type: 'credit_alphanum4', code: 'TUSDC', issuer: demoIssuer }));

try {
  console.log(`agent    ${payer.publicKey()}  budget $0.15/call  holding ${[...held].map((k) => (k === 'native' ? 'XLM' : k.split(':')[0])).join(', ')}`);

  const cheap = await buy(`${base}/v1/market/BTC`, { keypair: payer, budgetUsd: 0.15, rates, held, maxUsd: 0.15 });
  console.log(`BUY      /v1/market/BTC -> ${cheap.ok ? `200, paid ${cheap.receipt.amount} ${cheap.receipt.asset}` : cheap.reason}`);

  const tooDear = await buy(`${base}/v1/deep/BTC`, { keypair: payer, budgetUsd: 0.15, rates, held, maxUsd: 0.15 });
  console.log(`REFUSE   /v1/deep/BTC  -> ${tooDear.ok ? 'unexpectedly bought' : tooDear.reason} (price above the per-call ceiling)`);

  const dry = await buy(`${base}/v1/market/ETH`, { budgetUsd: 0.15, rates, held, maxUsd: 0.15 });
  console.log(`QUOTE    /v1/market/ETH -> would pay ${dry.wouldPay?.amount} ${dry.wouldPay?.asset} (~$${dry.wouldPay?.usd.toFixed(4)})`);

  // The same decision, with its reasons: a small budget and an empty wallet are
  // the two refusals a judge should be able to see rather than infer.
  const challenge = await (await fetch(`${base}/v1/deep/BTC`)).json();
  // Budget and ceiling are separate refusals: give it room under the ceiling ($0.50)
  // so the budget ($0.05) is what refuses the $0.25 call, and the reason says so.
  const poor = explainChoice(challenge.accepts, { budgetUsd: 0.05, rates, held, maxUsd: 0.5 });
  console.log(`DECIDE   /v1/deep/BTC with $0.05 left (ceiling $0.50) -> ${poor.chosen ? 'buy' : 'refuse'}`);
  for (const r of poor.refusals) console.log(`         refused ${r.asset}: ${r.reason}${r.usd ? ` ($${r.usd} > $${r.budgetUsd ?? r.ceilingUsd})` : ''}`);

  const broken = explainChoice(challenge.accepts, { budgetUsd: 1, rates, held: new Set(), maxUsd: 1 });
  for (const r of broken.refusals) console.log(`         refused ${r.asset}: ${r.reason}`);

  const stats = await (await fetch(`${base}/stats`)).json();
  console.log(`STATS    ${stats.calls} paid call(s), $${stats.usdTotal.toFixed(4)}`);
} finally {
  await new Promise((r) => server.close(r));
}
