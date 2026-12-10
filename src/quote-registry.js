// Where a price lives between the challenge and the money.
//
// The meter issues a quote, sends a 402, and waits for a payment that carries the
// quote's nonce in its memo. Until v3 that quote lived only in the meter's memory:
// if the process restarted, the price was gone; if a second process answered the
// retry, it had never seen the price; and nothing outside the merchant's own server
// could say what price had been offered.
//
// This module gives the meter one interface over two backends:
//
//   * createLocalQuoteBook()  — a Map, mirroring the contract's rules exactly, for
//     tests and for a single-process demo with no chain in the loop.
//   * createSorobanQuoteBook() — the merchant's receipt book on Stellar
//     (`contracts/orbit-receipt`, v3): `open_quote` writes the price before the 402
//     goes out, `quote` reads it back, `settle_quote` books the receipt only if the
//     payment matches the open quote and then burns it.
//
// The reason to put the price on chain is narrow and worth stating plainly: the
// buyer should not have to trust the merchant's server to remember what it quoted.
// With this book, the price of a call is a ledger entry with a transaction hash,
// readable by the buyer, by an auditor, and by any other contract — and the
// merchant cannot take a cheaper payment and book it as if the quoted price had
// been paid.
//
// A quote is a *menu* (one USD price, several assets). A price is
// (resource, asset, amount), so each menu entry is its own on-chain quote under
// `nonce_asset` — the nonce names the challenge, the suffix names the leg.
import { Contract, Keypair, TransactionBuilder, nativeToScVal, scValToNative } from '@stellar/stellar-sdk';
import { assetLabel } from './assets.js';

const SYMBOL_MAX = 32;

/** The asset as the contract sees it: a Symbol, `native` for XLM. */
export function assetSymbol(asset) {
  if (!asset || asset.type === 'native') return 'native';
  return String(asset.code || 'x').toLowerCase();
}

/** The resource path as a Symbol: "/v1/market/BTC" -> "_v1_market_BTC". */
export function resourceSymbol(resource) {
  return String(resource).replace(/[^A-Za-z0-9_]/g, '_').slice(0, SYMBOL_MAX);
}

/** One menu entry's on-chain key: the challenge's nonce plus the asset leg. */
export function quoteEntry(nonce, asset) {
  const key = `${nonce}_${assetSymbol(asset)}`;
  if (key.length > SYMBOL_MAX) throw new Error(`quote entry too long for a Symbol: ${key}`);
  return key;
}

const reasons = {
  unknown: 'quote_unknown',
  paidQuote: 'quote_already_paid',
  expired: 'quote_expired',
  mismatch: 'quote_amount_mismatch',
  resource: 'quote_resource_mismatch',
};

// ---------------------------------------------------------------------------
// The local book: same rules as the contract, no chain, no latency.
// ---------------------------------------------------------------------------
export function createLocalQuoteBook({ now = () => Date.now() } = {}) {
  const entries = new Map();

  async function open({ nonce, resource, options = [], expiresAt }) {
    if (!options.length) return { ok: false, reason: 'nothing_to_quote' };
    for (const o of options) {
      const entry = quoteEntry(nonce, o.asset);
      // A second open with the same nonce must not overwrite a price a buyer may
      // already hold — the contract refuses it too.
      if (entries.has(entry)) return { ok: false, reason: 'quote_exists', entry };
    }
    const opened = [];
    for (const o of options) {
      const entry = quoteEntry(nonce, o.asset);
      entries.set(entry, {
        resource,
        asset: o.asset,
        amountStroops: BigInt(o.priceStroops),
        expiresAt,
        paid: false,
      });
      opened.push(entry);
    }
    return { ok: true, entries: opened, mode: 'local' };
  }

  async function check({ nonce, resource, asset, amountStroops = null }) {
    const entry = quoteEntry(nonce, asset);
    const e = entries.get(entry);
    if (!e) return { ok: false, reason: reasons.unknown, entry };
    if (e.paid) return { ok: false, reason: reasons.paidQuote, entry };
    if (e.expiresAt <= now()) return { ok: false, reason: reasons.expired, entry };
    if (e.resource !== resource) return { ok: false, reason: reasons.resource, entry };
    if (amountStroops !== null && BigInt(amountStroops) !== e.amountStroops) {
      return { ok: false, reason: reasons.mismatch, entry };
    }
    return {
      ok: true,
      entry,
      quote: { resource: e.resource, asset: e.asset, amountStroops: e.amountStroops, expiresAt: e.expiresAt },
    };
  }

  async function settle({ nonce, resource, asset, amountStroops, payer, ledger }) {
    const pre = await check({ nonce, resource, asset, amountStroops });
    if (!pre.ok) return pre;
    entries.get(pre.entry).paid = true;
    return { ok: true, entry: pre.entry, txHash: null, mode: 'local', payer, ledger };
  }

  return { kind: `local:${entries.size}`, open, check, settle, entries };
}

// ---------------------------------------------------------------------------
// The chain book: the receipt contract's quote registry (v3).
// ---------------------------------------------------------------------------
export function createSorobanQuoteBook({
  server,
  contractId,
  signer,
  networkPassphrase,
  log = () => {},
  fee = '1000000',
  pollMs = 1000,
}) {
  const contract = new Contract(contractId);
  const keypair = typeof signer === 'string' ? Keypair.fromSecret(signer) : signer;
  let source = null;

  async function account() {
    if (!source) source = await server.getAccount(keypair.publicKey());
    return source;
  }

  // Reads are simulated, never submitted: a check costs nothing and changes nothing.
  // A public RPC will occasionally rate-limit or hand back a stale account, and a
  // buyer should not lose a paid call to that: one refresh-and-retry, then report.
  async function read(method, args = []) {
    let last = { ok: false, reason: 'chain_unavailable' };
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const acct = await account();
        const tx = new TransactionBuilder(acct, { fee, networkPassphrase })
          .addOperation(contract.call(method, ...args))
          .setTimeout(30)
          .build();
        const sim = await server.simulateTransaction(tx);
        const retval = sim && sim.result && sim.result.retval;
        if (retval) return { ok: true, value: scValToNative(retval) };
        last = { ok: false, reason: 'chain_unavailable', detail: (sim && sim.error) || 'no result' };
      } catch (err) {
        last = { ok: false, reason: 'chain_unavailable', detail: err.message };
      }
      source = null; // the account or the connection is what failed: look again
      if (attempt === 1) await new Promise((r) => setTimeout(r, 400));
    }
    return last;
  }

  // Writes are real transactions, signed by the merchant (the book's only writer).
  async function write(method, args) {
    try {
      source = null; // a write must not build on a sequence number a read already used
      const acct = await account();
      const built = new TransactionBuilder(acct, { fee, networkPassphrase })
        .addOperation(contract.call(method, ...args))
        .setTimeout(30)
        .build();
      const prepared = await server.prepareTransaction(built);
      prepared.sign(keypair);
      const sent = await server.sendTransaction(prepared);
      if (!sent || sent.status === 'ERROR') {
        return { ok: false, reason: 'chain_unavailable', detail: JSON.stringify(sent && sent.errorResult) };
      }
      let got = await server.getTransaction(sent.hash);
      for (let i = 0; i < 30 && got.status === 'NOT_FOUND'; i += 1) {
        await new Promise((r) => setTimeout(r, pollMs));
        got = await server.getTransaction(sent.hash);
      }
      if (got.status !== 'SUCCESS') {
        return { ok: false, reason: 'chain_rejected', txHash: sent.hash, detail: got.status };
      }
      // The contract returns Result<(), Error>: a refusal arrives as a returned
      // error, not a failed transaction. Read it so the caller sees the real reason.
      const retval = got.returnValue;
      if (retval && retval.switch && retval.switch().name !== 'scvVoid') {
        const decoded = scValToNative(retval);
        if (decoded !== undefined && decoded !== null && typeof decoded === 'object' && decoded.err) {
          return { ok: false, reason: `contract:${decoded.err}`, txHash: sent.hash };
        }
      }
      source = null; // the account's sequence number moved; refetch next time
      return { ok: true, txHash: sent.hash };
    } catch (err) {
      return { ok: false, reason: 'chain_unavailable', detail: err.message };
    }
  }

  async function open({ nonce, resource, options = [], expiresAt }) {
    if (!options.length) return { ok: false, reason: 'nothing_to_quote' };
    const opened = [];
    for (const o of options) {
      const entry = quoteEntry(nonce, o.asset);
      const res = await write('open_quote', [
        nativeToScVal(entry, { type: 'symbol' }),
        nativeToScVal(resourceSymbol(resource), { type: 'symbol' }),
        nativeToScVal(assetSymbol(o.asset), { type: 'symbol' }),
        nativeToScVal(BigInt(o.priceStroops), { type: 'i128' }),
        nativeToScVal(BigInt(Math.floor(expiresAt / 1000)), { type: 'u64' }),
      ]);
      if (!res.ok) {
        log(`[quote-book] open ${entry} refused: ${res.reason} ${res.detail || ''}`);
        return { ...res, entry };
      }
      log(`[quote-book] open ${entry} tx ${res.txHash}`);
      opened.push({ entry, txHash: res.txHash });
    }
    return { ok: true, entries: opened.map((o) => o.entry), txs: opened, mode: 'stellar' };
  }

  async function check({ nonce, resource, asset, amountStroops = null }) {
    const entry = quoteEntry(nonce, asset);
    const state = await read('quote_state', [nativeToScVal(entry, { type: 'symbol' })]);
    if (!state.ok) return { ok: false, reason: state.reason, detail: state.detail, entry };
    const label = String(state.value);
    if (label === 'unknown') return { ok: false, reason: reasons.unknown, entry };
    if (label === 'paid') return { ok: false, reason: reasons.paidQuote, entry };
    if (label === 'expired') return { ok: false, reason: reasons.expired, entry };

    const got = await read('quote', [nativeToScVal(entry, { type: 'symbol' })]);
    if (!got.ok) return { ok: false, reason: got.reason, detail: got.detail, entry };
    const q = got.value || {};
    if (q.resource !== resourceSymbol(resource)) return { ok: false, reason: reasons.resource, entry };
    if (amountStroops !== null && BigInt(q.amount) !== BigInt(amountStroops)) {
      return { ok: false, reason: reasons.mismatch, entry, onchainAmount: String(q.amount) };
    }
    return {
      ok: true,
      entry,
      quote: {
        resource: q.resource,
        asset: q.asset,
        amountStroops: BigInt(q.amount),
        expiresAt: Number(q.expires_at) * 1000,
      },
    };
  }

  async function settle({ nonce, resource, asset, amountStroops, payer, ledger }) {
    const pre = await check({ nonce, resource, asset, amountStroops });
    if (!pre.ok) return pre;
    const res = await write('settle_quote', [
      nativeToScVal(pre.entry, { type: 'symbol' }),
      nativeToScVal(payer, { type: 'address' }),
      nativeToScVal(resourceSymbol(resource), { type: 'symbol' }),
      nativeToScVal(assetSymbol(asset), { type: 'symbol' }),
      nativeToScVal(BigInt(amountStroops), { type: 'i128' }),
      nativeToScVal(BigInt(ledger), { type: 'u64' }),
    ]);
    if (!res.ok) return { ...res, entry: pre.entry };
    log(`[quote-book] settle ${pre.entry} tx ${res.txHash}`);
    return { ok: true, entry: pre.entry, txHash: res.txHash, mode: 'stellar' };
  }

  return { kind: `stellar:${contractId}`, open, check, settle, merchant: keypair.publicKey() };
}

/** Human label for a refusal, for logs and for the 402 body. */
export function describeRefusal(quoted) {
  const asset = quoted && quoted.asset ? assetLabel(quoted.asset) : 'asset';
  switch (quoted && quoted.reason) {
    case reasons.unknown:
      return 'no price was ever committed on chain for this quote';
    case reasons.paidQuote:
      return 'this quote has already paid for a call';
    case reasons.expired:
      return 'the committed price has expired';
    case reasons.mismatch:
      return 'the payment does not match the committed price';
    case reasons.resource:
      return 'the committed price is for a different resource';
    default:
      return `quote refused (${(quoted && quoted.reason) || 'unknown'} for ${asset})`;
  }
}
