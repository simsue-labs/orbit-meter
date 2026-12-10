// End-to-end demo on Stellar testnet: real accounts, real payments in two
// assets, a real verification, and a receipt log that `npm run audit` re-checks
// against the chain.
//
//   npm run demo
//
// Nothing here is mocked — the only thing that is not "production" is the
// network, which is the testnet on purpose (no funds, free accounts).
import { Keypair, Horizon, TransactionBuilder, Networks, Operation, Asset, BASE_FEE, Memo, rpc } from '@stellar/stellar-sdk';
import fs from 'node:fs';
import { createServer, createReceiptStore } from './meter.js';
import { createStellarVerifier } from './stellar-pay.js';
import { createReceiptLog } from './receipts.js';
import { fromStroops } from './assets.js';
import { createRateDesk } from './rates.js';
import { createMarketFeed } from './market.js';
import { readPrice } from './reflector.js';
import { createReceiptBook } from './receipt-book.js';
import { createSorobanQuoteBook } from './quote-registry.js';

const H = new Horizon.Server(process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org');
const PORT = Number(process.env.PORT || 8791);
const USD_PRICE = Number(process.env.USD_PRICE || 0.1);
const USD_PREMIUM = Number(process.env.USD_PREMIUM || 0.25);
const XLM_RATE = Number(process.env.XLM_USD || 0.35); // USD per XLM
const TOKEN_RATE = 1; // the test token is a dollar
const RECEIPT_LOG = process.env.RECEIPT_LOG || 'receipts.jsonl';

// Reuse the persisted testnet accounts when they exist (see
// scripts/make-accounts.js and scripts/setup-demo-assets.js), so repeated runs
// and the README point at the same on-chain history.
const persisted = (role) => {
  try {
    return Keypair.fromSecret(fs.readFileSync(`.keys/${role}.secret`, 'utf8').trim());
  } catch {
    return null;
  }
};
const demoIssuer = (() => {
  try {
    return fs.readFileSync('.keys/demo_issuer.pub', 'utf8').trim();
  } catch {
    return process.env.DEMO_ISSUER || null;
  }
})();

const fund = async (publicKey) => {
  const res = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
  // friendbot answers 400 for an account that already exists; that is fine.
  if (!res.ok && res.status !== 400) throw new Error(`friendbot ${res.status}`);
  return res.status;
};

const pay = async (payer, destination, amount, memo, asset = Asset.native()) => {
  const account = await H.loadAccount(payer.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination, asset, amount }))
    .addMemo(Memo.text(memo))
    .setTimeout(60)
    .build();
  tx.sign(payer);
  const res = await H.submitTransaction(tx);
  return res.hash;
};

const paidHeader = (txHash, memo, asset) =>
  Buffer.from(JSON.stringify(asset ? { txHash, memo, asset } : { txHash, memo })).toString('base64');

// Stellar closes a ledger every ~5s. A merchant that asks for two ledgers has to
// let one close; the client simply retries until the answer is not "not enough
// confirmations yet", which is exactly what a buyer would do.
const settle = async (url, txHash, memo, asset, attempts = 8) => {
  for (let i = 0; i < attempts; i += 1) {
    const res = await fetch(url, { headers: { 'x-payment': paidHeader(txHash, memo, asset) } });
    const body = await res.json();
    const pending = res.status === 402 && String(body.error || '').startsWith('not_enough_confirmations');
    if (!pending) return { res, body };
    if (i === 0) console.log('WAIT     one ledger to close (finality)…');
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('never reached finality');
};

async function main() {
  const payer = persisted('payer') || Keypair.random();
  const merchant = persisted('merchant') || Keypair.random();
  console.log(`payer    ${payer.publicKey()}`);
  console.log(`merchant ${merchant.publicKey()}   (the meter's payee)`);
  console.log('funding both through Stellar testnet friendbot…');
  await fund(payer.publicKey());
  await fund(merchant.publicKey());

  // One live read of XLM/USD so the printed price is a real market price; the
  // static rate stays the fallback, so the demo still runs if the feed is down.
  const rateDesk = createRateDesk({
    fallback: { XLM: XLM_RATE, TUSDC: 1 },
    symbols: ['XLM'],
    oracle: (symbol) => readPrice({ symbol, network: process.env.STELLAR_NETWORK || 'testnet' }),
  });
  await rateDesk.refresh();
  const xlmRate = rateDesk.rateFor('XLM');
  console.log(`rate     XLM $${xlmRate.rate} (${xlmRate.source}${xlmRate.contractId ? ` ${xlmRate.contractId.slice(0, 6)}…` : ''})`);

  const offers = [{ asset: { type: 'native', symbol: 'XLM' }, rate: XLM_RATE }];
  const tokenAsset = demoIssuer ? { type: 'credit_alphanum4', code: 'TUSDC', issuer: demoIssuer, symbol: 'TUSDC' } : null;
  if (tokenAsset) {
    offers.push({ asset: tokenAsset, rate: TOKEN_RATE });
    console.log(`token    TUSDC issued by ${demoIssuer} (run "npm run assets" to set it up)`);
  } else {
    console.log('token    (no DEMO_ISSUER: run "npm run assets" to also settle in a second asset)');
  }

  const receiptLog = createReceiptLog({ file: RECEIPT_LOG });
  // Optional: also write each call into the on-chain receipt book. Off unless
  // asked for, because it spends a fee and a ledger round-trip per call.
  let receiptBook = null;
  if (process.env.ONCHAIN_RECEIPTS === '1') {
    try {
      const contractId =
        process.env.RECEIPT_CONTRACT || fs.readFileSync('.keys/receipt_contract.id', 'utf8').trim();
      receiptBook = createReceiptBook({ contractId, signer: merchant, log: (l) => console.log(l) });
      console.log(`onchain  receipts book ${contractId}`);
    } catch (err) {
      console.log(`onchain  (skipped: ${err.message})`);
    }
  }
  // Optional: commit each quoted price on chain *before* the 402 goes out, and book
  // the receipt through `settle_quote` (which the contract only honours when the
  // payment matches the committed price exactly). This is the v3 path; it replaces
  // the plain `record`, so the receipt is not written twice.
  let quoteBook = null;
  if (process.env.ONCHAIN_QUOTES === '1') {
    try {
      const contractId =
        process.env.QUOTE_CONTRACT ||
        process.env.RECEIPT_CONTRACT ||
        fs.readFileSync('.keys/receipt_contract_v3.id', 'utf8').trim();
      quoteBook = createSorobanQuoteBook({
        server: new rpc.Server(process.env.SOROBAN_RPC || 'https://soroban-testnet.stellar.org'),
        contractId,
        signer: merchant,
        networkPassphrase: Networks.TESTNET,
        log: (l) => console.log(l),
      });
      console.log(`quoted   on-chain price book ${contractId}`);
    } catch (err) {
      console.log(`quoted   (skipped: ${err.message})`);
    }
  }
  const verifier = createStellarVerifier({ minConfirmations: 2 });
  const server = createServer({
    verifier,
    receipts: createReceiptStore({ file: process.env.SPENT_LOG || 'spent.jsonl' }),
    payee: merchant.publicKey(),
    offers,
    usdPrice: USD_PRICE,
    usdPremiumPrice: USD_PREMIUM,
    rateDesk,
    receiptBook,
    quoteBook,
    receiptLog,
    market: createMarketFeed(),
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const base = `http://127.0.0.1:${PORT}`;

  try {
    const first = await (await fetch(`${base}/v1/market/BTC`)).json();
    const term = first.accepts[0];
    console.log(
      `\n402      ${first.accepts.length} option(s): ${first.accepts
        .map((a) => `${a.maxAmountRequired} ${a.asset === 'native' ? 'XLM' : a.asset.split(':')[0]}`)
        .join(' | ')}  memo "${term.extra.memo}"`,
    );

    const tx1 = await pay(payer, term.payTo, term.maxAmountRequired, term.extra.memo);
    console.log(`PAY      sent ${term.maxAmountRequired} XLM with memo "${term.extra.memo}" -> ${tx1}`);

    const { res: ok, body } = await settle(`${base}/v1/market/BTC`, tx1, term.extra.memo);
    console.log(
      `DATA     http ${ok.status} | ${body.symbol} $${body.last} USD (${body.source}${body.stale ? ', stale' : ''}) | paid ${body.paid.amount} ${body.paid.asset} @ ledger ${body.paid.ledger} (${body.paid.confirmations} conf)`,
    );

    const replay = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': paidHeader(tx1, term.extra.memo) } });
    console.log(`REPLAY   same hash again -> http ${replay.status} "${(await replay.json()).error}"`);

    if (tokenAsset) {
      // The same merchant, the same USD price, paid in the token instead of XLM.
      const deep = await (await fetch(`${base}/v1/deep/BTC`)).json();
      const tokenTerm = deep.accepts.find((a) => a.asset.startsWith('TUSDC:'));
      const token = new Asset('TUSDC', demoIssuer);
      const tx2 = await pay(payer, tokenTerm.payTo, tokenTerm.maxAmountRequired, tokenTerm.extra.memo, token);
      console.log(`PAY-2    sent ${tokenTerm.maxAmountRequired} TUSDC with the same quote's memo -> ${tx2}`);
      const second = await settle(`${base}/v1/deep/BTC`, tx2, tokenTerm.extra.memo, 'TUSDC');
      console.log(
        `DATA-2   http ${second.res.status} | paid ${second.body.paid.amount} ${second.body.paid.asset} @ ledger ${second.body.paid.ledger}`,
      );
    }

    // A quote paid with the wrong memo: the payment cannot fund a quote it does
    // not carry.
    const third = await (await fetch(`${base}/v1/market/ETH`)).json();
    const thirdTerm = third.accepts[0];
    const tx3 = await pay(payer, thirdTerm.payTo, thirdTerm.maxAmountRequired, 'not-the-nonce');
    const wrong = await fetch(`${base}/v1/market/ETH`, { headers: { 'x-payment': paidHeader(tx3, thirdTerm.extra.memo) } });
    console.log(`MEMO     payment memo "not-the-nonce" vs quote -> http ${wrong.status} "${(await wrong.json()).error}"`);

    // Underpay: one stroop short of the XLM price.
    const fourth = await (await fetch(`${base}/v1/market/SOL`)).json();
    const fourthTerm = fourth.accepts[0];
    const shortAmount = fromStroops(BigInt(Math.round(Number(fourthTerm.maxAmountRequired) * 1e7)) - 1n);
    const tx4 = await pay(payer, fourthTerm.payTo, shortAmount, fourthTerm.extra.memo);
    const under = await fetch(`${base}/v1/market/SOL`, { headers: { 'x-payment': paidHeader(tx4, fourthTerm.extra.memo) } });
    console.log(`UNDERPAY asked ${fourthTerm.maxAmountRequired} XLM, sent ${shortAmount} -> http ${under.status} "${(await under.json()).error}"`);

    const stats = await (await fetch(`${base}/stats`)).json();
    console.log(`\nSTATS    ${stats.calls} paid calls, $${stats.usdTotal.toFixed(4)}, ${stats.uniquePayers} payer(s)`);
    for (const [asset, v] of Object.entries(stats.byAsset)) {
      console.log(`         ${asset.padEnd(6)} ${v.calls} call(s)  ${v.amount.toFixed(7)}  $${v.usd.toFixed(4)}`);
    }
    console.log(`DASH     ${base}/  (HTML)   ${base}/stats (JSON)`);

    if (receiptBook) {
      // The book is written after the response, so give the last record a moment.
      await new Promise((r) => setTimeout(r, 12000));
      const onchain = await receiptBook.total('/v1/market/BTC').catch(() => null);
      console.log(`BOOK     total for market_BTC on chain: ${onchain}`);
    }

    console.log('\nEverything above happened on Stellar testnet; the hashes are public.');
    if (!quoteBook) {
      console.log('The price in this run lived in the meter\'s memory. Run it again with');
      console.log('  ONCHAIN_QUOTES=1 npm run demo');
      console.log('to commit each price to Stellar before the 402 goes out (contract v3), and');
      console.log('  npm run quotes -- --all');
      console.log('to re-check those calls against the chain.');
    }
    console.log(`https://stellar.expert/explorer/testnet/tx/${tx1}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

main().catch((err) => {
  console.error('demo failed:', err.message);
  process.exitCode = 1;
});
