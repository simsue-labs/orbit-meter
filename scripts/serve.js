// Run the meter as a merchant would: on a port, with the receipt log it keeps.
//
//   npm run serve           # http://127.0.0.1:8791/  (dashboard), /stats, /v1/market/:sym
//
// PAYEE_SECRET (a Stellar secret) is only needed to *verify* payments — the
// server reads the merchant's public key out of it and never signs anything.
import fs from 'node:fs';
import { Keypair, rpc, Networks } from '@stellar/stellar-sdk';
import { createServer, createReceiptStore } from '../src/meter.js';
import { createStellarVerifier } from '../src/stellar-pay.js';
import { createReceiptLog } from '../src/receipts.js';
import { createRateDesk } from '../src/rates.js';
import { createMarketFeed } from '../src/market.js';
import { readPrice } from '../src/reflector.js';
import { createSorobanQuoteBook } from '../src/quote-registry.js';

const PORT = Number(process.env.PORT || 8791);
const RECEIPT_LOG = process.env.RECEIPT_LOG || 'receipts.jsonl';

const secret = process.env.PAYEE_SECRET || (() => {
  try {
    return fs.readFileSync('.keys/merchant.secret', 'utf8').trim();
  } catch {
    return null;
  }
})();
if (!secret) {
  console.error('need a merchant account: run "npm run accounts" or set PAYEE_SECRET');
  process.exit(2);
}
const merchant = Keypair.fromSecret(secret);

const offers = [{ asset: { type: 'native', symbol: 'XLM' }, rate: Number(process.env.XLM_USD || 0.35) }];
const demoIssuer = process.env.DEMO_ISSUER || (() => {
  try {
    return fs.readFileSync('.keys/demo_issuer.pub', 'utf8').trim();
  } catch {
    return null;
  }
})();
if (demoIssuer) {
  offers.push({
    asset: { type: 'credit_alphanum4', code: 'TUSDC', issuer: demoIssuer, symbol: 'TUSDC' },
    rate: 1,
  });
}

// Live XLM/USD (Coinbase spot, cached 60s), with the static rate as the floor.
const rateDesk = createRateDesk({
  fallback: { XLM: Number(process.env.XLM_USD || 0.35), TUSDC: 1 },
  symbols: ['XLM'],
  oracle: (symbol) => readPrice({ symbol, network: process.env.STELLAR_NETWORK || 'testnet' }),
});
await rateDesk.refresh();
setInterval(() => rateDesk.refresh().catch(() => {}), 60_000).unref();

// Optional: a running merchant can commit each price to Stellar before its 402 goes
// out (contract v3). Off by default because it spends a fee and a ledger round-trip
// per challenge; on, the price is a ledger entry a buyer can check.
let quoteBook = null;
if (process.env.ONCHAIN_QUOTES === '1') {
  const contractId =
    process.env.QUOTE_CONTRACT ||
    (() => {
      try {
        return fs.readFileSync('.keys/receipt_contract_v3.id', 'utf8').trim();
      } catch {
        return null;
      }
    })();
  if (contractId) {
    quoteBook = createSorobanQuoteBook({
      server: new rpc.Server(process.env.SOROBAN_RPC || 'https://soroban-testnet.stellar.org'),
      contractId,
      signer: merchant,
      networkPassphrase: process.env.STELLAR_NETWORK === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET,
      log: (l) => console.log(l),
    });
  } else {
    console.log('ONCHAIN_QUOTES=1 but no contract id: quotes stay in this process');
  }
}

const server = createServer({
  verifier: createStellarVerifier({ minConfirmations: Number(process.env.MIN_CONFIRMATIONS || 2) }),
  receipts: createReceiptStore({ file: process.env.SPENT_LOG || 'spent.jsonl' }),
  payee: merchant.publicKey(),
  offers,
  rateDesk,
  usdPrice: Number(process.env.USD_PRICE || 0.1),
  usdPremiumPrice: Number(process.env.USD_PREMIUM || 0.25),
  receiptLog: createReceiptLog({ file: RECEIPT_LOG }),
  // The paid resource gets real numbers: public spot stats, labelled with their
  // source and age, and an explicit "unavailable" instead of an invented price.
  market: createMarketFeed(),
  quoteBook,
});

server.listen(PORT, () => {
  console.log(`Orbit Meter on http://127.0.0.1:${PORT}`);
  console.log(`  dashboard  /            stats  /stats`);
  console.log(`  payee      ${merchant.publicKey()}`);
  console.log(`  accepts    ${offers.map((o) => (o.asset.type === 'native' ? 'XLM' : o.asset.code)).join(', ')}`);
  console.log(`  log        ${RECEIPT_LOG}`);
  console.log(`  quotes     ${quoteBook ? 'on chain (v3)' : 'in this process'}`);
});
