// MeterGate on Stellar: a pay-per-call meter that verifies a real Stellar
// payment before it serves data.
//
// The buyer gets HTTP 402 with terms (asset, amount, payee, memo nonce), sends
// the payment on Stellar together with that memo, and presents the transaction
// hash. The meter then reads the chain through Horizon and decides:
//
//   * the transaction succeeded;
//   * it is buried under `minConfirmations` ledgers (Stellar finalises in ~5s,
//     so a handful of ledgers is already deep);
//   * it contains a payment to exactly this payee, in exactly this asset, of at
//     least the quoted amount;
//   * its memo equals the nonce of the challenge we issued, which ties the
//     payment to this quote and this resource;
//   * it is fresh;
//   * and its hash has not been spent before (one hash, one call, one resource).
//
// The Stellar memo is what the EVM x402 flow has to emulate with a signed
// authorization: it makes the payment itself carry the quote it is paying.
import { Horizon } from '@stellar/stellar-sdk';

export const HORIZON_TESTNET = 'https://horizon-testnet.stellar.org';
export const NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';

const STROOPS = 10_000_000n; // 7 decimals

// "1.5" -> 15000000n. Returns null for anything that is not a plain amount.
export function toStroops(amount) {
  const s = String(amount ?? '').trim();
  if (!/^\d+(\.\d{1,7})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * STROOPS + BigInt((frac + '0'.repeat(7)).slice(0, 7));
}

export function fromStroops(stroops) {
  const v = BigInt(stroops);
  return `${v / STROOPS}.${(v % STROOPS).toString().padStart(7, '0')}`;
}

// The asset a payment must be in. Native XLM has no issuer; a token asset is
// identified by code + issuer, and both are compared.
export function sameAsset(op, asset) {
  if (!asset || asset.type === 'native') {
    return op.asset_type === 'native';
  }
  return (
    op.asset_type !== 'native' &&
    op.asset_code === asset.code &&
    op.asset_issuer === asset.issuer
  );
}

/**
 * Find the payment that pays this exact quote inside one transaction record.
 *
 * `record` is what Horizon returns for GET /transactions/{hash} plus
 * .operations() — the tests feed it straight in.
 */
export function findPayment({
  transaction,
  operations,
  payee,
  asset,
  assets,
  priceStroops,
  priceStroopsByKey,
  memo,
}) {
  if (!transaction.successful) return { ok: false, reason: 'tx_failed' };
  if (String(transaction.memo || '') !== String(memo)) {
    return { ok: false, reason: `memo_mismatch:${transaction.memo || 'none'}` };
  }
  // One asset or a menu of them: the payment operation itself says which asset
  // was used, so a buyer that does not name one still settles in the asset it
  // actually sent — and only in an asset the quote offered.
  const menu = assets && assets.length ? assets : [asset];
  let sawPaymentToPayee = false;
  for (const op of operations) {
    if (op.type !== 'payment') continue;
    if (op.to !== payee) continue;
    sawPaymentToPayee = true;
    const match = menu.find((candidate) => sameAsset(op, candidate));
    if (!match) continue;
    const paid = toStroops(op.amount);
    if (paid === null) continue;
    const required = priceStroopsByKey
      ? priceStroopsByKey[assetKeyOf(match)]
      : priceStroops;
    if (required == null) continue;
    if (paid < BigInt(required)) {
      return { ok: false, reason: `underpaid:${op.amount}`, assetMatched: match };
    }
    return {
      ok: true,
      asset: match,
      payment: { from: op.from, to: op.to, amount: op.amount, amountStroops: paid.toString(), opId: op.id },
    };
  }
  if (sawPaymentToPayee) return { ok: false, reason: 'asset_not_quoted' };
  return { ok: false, reason: 'payment_not_found' };
}

function assetKeyOf(asset) {
  return !asset || asset.type === 'native' ? 'native' : `${asset.code}:${asset.issuer}`;
}

/**
 * A verifier bound to one Horizon server (injectable for tests).
 * verify({ txHash, payee, asset, priceStroops, memo }) -> { ok, receipt } | { ok:false, reason }
 */
export function createStellarVerifier({
  horizonUrl = process.env.HORIZON_URL || HORIZON_TESTNET,
  server = null,
  now = () => Math.floor(Date.now() / 1000),
  minConfirmations = 2,
  maxAgeSeconds = 15 * 60,
  clockSkewSeconds = 60,
} = {}) {
  const H = server || new Horizon.Server(horizonUrl);

  return {
    network: NETWORK_PASSPHRASE,
    async verify({ txHash, payee, asset = { type: 'native' }, assets = null, priceStroops, priceStroopsByKey = null, memo }) {
      if (!/^[0-9a-f]{64}$/i.test(String(txHash || ''))) return { ok: false, reason: 'bad_tx_hash' };

      let tx;
      let operations;
      try {
        tx = await H.transactions().transaction(txHash).call();
        const page = await H.operations().forTransaction(txHash).call();
        operations = page.records;
      } catch (err) {
        const status = err?.response?.status;
        if (status === 404) return { ok: false, reason: 'tx_not_found' };
        return { ok: false, reason: `horizon_unavailable:${status || err.message}` };
      }

      const found = findPayment({
        transaction: tx,
        operations,
        payee,
        asset,
        assets,
        priceStroops,
        priceStroopsByKey,
        memo,
      });
      if (!found.ok) return found;

      // Depth: Stellar closes a ledger every ~5s; a payment two ledgers back is
      // already final for this purpose. Confirmations come from Horizon, not the
      // caller.
      const head = await H.ledgers().order('desc').limit(1).call();
      const latest = Number(head.records[0].sequence);
      const txLedger = Number(tx.ledger_attr ?? tx.ledger);
      const confirmations = latest - txLedger + 1;
      if (confirmations < minConfirmations) {
        return { ok: false, reason: `not_enough_confirmations:${confirmations}/${minConfirmations}` };
      }

      const closedAt = Math.floor(new Date(tx.created_at).getTime() / 1000);
      if (!Number.isFinite(closedAt)) {
        return { ok: false, reason: 'tx_timestamp_unreadable' };
      }
      // A close time in the future is not a fresh payment; it is a broken clock
      // or a doctored record, and either way it must not pass as fresh.
      if (closedAt > now() + clockSkewSeconds) {
        return { ok: false, reason: `tx_timestamp_in_future:${closedAt - now()}s` };
      }
      if (now() - closedAt > maxAgeSeconds) {
        return { ok: false, reason: `stale_tx:${now() - closedAt}s` };
      }

      return {
        ok: true,
        receipt: {
          txHash,
          ledger: txLedger,
          confirmations,
          closedAt,
          memo,
          asset: found.asset || asset,
          amount: found.payment.amount,
          amountStroops: found.payment.amountStroops,
          from: found.payment.from,
          to: found.payment.to,
        },
      };
    },
  };
}
