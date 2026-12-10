// The buyer: an agent with a budget that pays for one call, by itself.
//
// The meter's side of x402 is only half of the story. The other half is the
// client that reads a 402, decides whether the price is one it agreed to, picks
// the asset it can actually pay, sends the payment, and retries — with no human
// and no subscription.
//
// This is deliberately small and dependency-injected: `fetchImpl` and `pay` can
// be replaced, so the decision logic is tested offline and the money path is one
// function you can read.
import { Keypair, Horizon, TransactionBuilder, Networks, Operation, Asset, BASE_FEE, Memo } from '@stellar/stellar-sdk';
import { assetKey, assetLabel } from './assets.js';

const DEFAULT_MAX_USD = 0.5;

/** Turn an `accepts` entry's asset string into what the SDK needs. */
export function parseAcceptAsset(entry) {
  if (!entry || entry.asset === 'native') return { type: 'native', symbol: 'XLM' };
  const [code, issuer] = String(entry.asset).split(':');
  if (!code || !issuer) throw new Error(`bad asset in challenge: ${entry.asset}`);
  return { type: 'credit_alphanum4', code, issuer, symbol: code };
}

/**
 * chooseAccept(accepts, { budgetUsd, rates, held })
 *   - keeps only assets the agent can hold (held: Set of asset keys, or null for "anything")
 *   - converts each price to USD with the agent's own rate table
 *   - refuses anything above its per-call ceiling or left in the budget
 *   - returns the cheapest, so a small budget buys the most calls
 */
export function chooseAccept(accepts = [], { budgetUsd = Infinity, rates = {}, held = null, maxUsd = DEFAULT_MAX_USD } = {}) {
  const priced = [];
  for (const entry of accepts) {
    let asset;
    try {
      asset = parseAcceptAsset(entry);
    } catch {
      continue;
    }
    const key = assetKey(asset);
    if (held && !held.has(key)) continue;
    const amountStr = String(entry.maxAmountRequired ?? '');
    const amount = Number(amountStr);
    const rate = rates[assetLabel(asset)];
    if (!Number.isFinite(amount) || !Number.isFinite(rate)) continue;
    const usd = amount * rate;
    if (usd > maxUsd + 1e-9) continue;
    if (usd > budgetUsd + 1e-9) continue;
    priced.push({ entry, asset, amount, amountStr, usd });
  }
  priced.sort((a, b) => a.usd - b.usd);
  return priced[0] || null;
}

const paidHeader = (txHash, memo, asset) =>
  Buffer.from(JSON.stringify({ txHash, memo, asset: asset ? assetLabel(asset) : undefined })).toString('base64');

async function defaultPay({ keypair, horizonUrl, destination, amount, asset, memo }) {
  const H = new Horizon.Server(horizonUrl || 'https://horizon-testnet.stellar.org');
  const account = await H.loadAccount(keypair.publicKey());
  const stellarAsset =
    asset.type === 'native' ? Asset.native() : new Asset(asset.code, asset.issuer);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination, asset: stellarAsset, amount }))
    .addMemo(Memo.text(memo))
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  const res = await H.submitTransaction(tx);
  return res.hash;
}

/**
 * buy(url, options) -> { ok, status, body, receipt } | { ok:false, reason }
 *
 * Reasons are stable strings so a caller can branch: not_a_challenge,
 * no_acceptable_asset, over_budget, payment_failed.
 */
export async function buy(url, {
  keypair = null,
  budgetUsd = Infinity,
  rates = {},
  held = null,
  maxUsd = DEFAULT_MAX_USD,
  fetchImpl = globalThis.fetch,
  pay = defaultPay,
  horizonUrl = process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org',
  confirmations = 2,
  retries = 6,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
} = {}) {
  const first = await fetchImpl(url);
  if (first.status !== 402) return { ok: false, reason: 'not_a_challenge', status: first.status };
  const challenge = await first.json();
  const choice = chooseAccept(challenge.accepts, { budgetUsd, rates, held, maxUsd });
  if (!choice) return { ok: false, reason: 'no_acceptable_asset', challenge };

  const { entry, asset, amount, amountStr, usd } = choice;
  if (!keypair) return { ok: true, dryRun: true, wouldPay: { asset: assetLabel(asset), amount, usd }, challenge };
  log(`paying ${amount} ${assetLabel(asset)} (~$${usd.toFixed(4)}) to ${entry.payTo} memo ${entry.extra.memo}`);

  let txHash;
  try {
    txHash = await pay({
      keypair,
      horizonUrl,
      destination: entry.payTo,
      amount: amountStr, // the SDK wants the exact decimal string it will put on chain
      asset,
      memo: entry.extra.memo,
    });
  } catch (err) {
    return { ok: false, reason: `payment_failed:${err.message}` };
  }

  // The meter may answer 402 "not enough confirmations" while the ledger closes;
  // a buyer retries rather than paying twice.
  for (let i = 0; i < retries; i += 1) {
    const res = await fetchImpl(url, { headers: { 'x-payment': paidHeader(txHash, entry.extra.memo, asset) } });
    const body = await res.json().catch(() => null);
    const pending = res.status === 402 && String(body?.error || '').startsWith('not_enough_confirmations');
    if (!pending) {
      if (res.status === 200) return { ok: true, status: 200, body, receipt: { txHash, asset: assetLabel(asset), amount, usd } };
      return { ok: false, reason: `rejected:${body?.error || res.status}`, status: res.status };
    }
    void confirmations;
    await sleep(3000);
  }
  return { ok: false, reason: 'never_final', txHash };
}

export { Keypair, Networks };
