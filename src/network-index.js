// A public tracker for pay-per-call payments, built from the chain's event stream.
//
// The official Full Orbit ideas page names the gap this fills: "agent payments
// dashboard — there is no public tracker that indexes Stellar's x402 / MPP
// payments yet". A tracker that reads one merchant's own JSONL log is not that: it
// trusts the merchant. This one reads the `orbit`/`receipt` events that each
// receipt book writes on Soroban, so anyone can point it at a list of merchant
// contracts and get the network's volumes without asking any of them.
//
// Nothing here needs a key, a fee or an account: `getEvents` is a read.
//
// Records are the unit of the module:
//   { contractId, resource, asset, payer, amount (BigInt), ledger, closedAt, txHash, eventId }
import { Address, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';

export const ORBIT_TOPICS = ['orbit', 'receipt'];

/**
 * Decode one ScVal as the RPC client hands it back. The client gives real
 * `xdr.ScVal` objects, while a saved fixture is plain JSON, so both are accepted:
 * the SDK converts the first, and the second is read by its type tag.
 */
function decodeMap(entries) {
  const out = {};
  for (const entry of entries) {
    const key = readScVal(entry?.key);
    if (typeof key !== 'string') continue;
    out[key] = readScVal(entry?.val);
  }
  return out;
}

const text = (x) => (typeof x === 'string' || typeof x === 'number' ? String(x) : null);

export function readScVal(v) {
  if (v == null) return null;
  if (typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(readScVal);

  // A real `xdr.ScVal` exposes an accessor per union arm, so `'i128' in scval` is
  // true even though the value there is an Int128Parts object, not a string. It is
  // recognised first and converted by the SDK; the tagged plain form is only for
  // JSON that was never an ScVal, where the tag carries the value as text.
  if (typeof v.toXDR === 'function') {
    try {
      return scValToNative(v);
    } catch {
      return null;
    }
  }

  if (typeof v.symbol === 'string') return v.symbol;
  if (typeof v.string === 'string') return v.string;
  if (typeof v.address === 'string') return v.address;
  if (typeof v.bool === 'boolean') return v.bool;
  const i128 = text(v.i128);
  if (i128 !== null) return BigInt(i128);
  const u64 = text(v.u64);
  if (u64 !== null) return BigInt(u64);
  const u32 = text(v.u32);
  if (u32 !== null) return Number(u32);
  if (Array.isArray(v.vec)) return v.vec.map(readScVal);
  if (Array.isArray(v.map)) return decodeMap(v.map);

  // Last resort: it may still be an ScVal-like object the SDK understands.
  try {
    return scValToNative(v);
  } catch {
    return null;
  }
}

/** The map body of an event as a plain object of decoded values. */
export function readEventBody(value) {
  if (!value) return null;
  const native = readScVal(value);
  if (native && typeof native === 'object' && !Array.isArray(native)) return native;
  return null;
}

/**
 * The contract id of an event, whichever shape the RPC client handed back: a
 * strkey string, an `xdr.ScAddress`, or the raw 32 bytes of the XDR-JSON form.
 */
export function contractIdOf(event) {
  const c = event?.contractId;
  if (!c) return null;
  if (typeof c === 'string') return c;
  // The RPC client wraps a contract id in a `Contract`, whose strkey form is its
  // string value; that is the cheapest and most reliable read.
  const strkey = typeof c.toString === 'function' ? c.toString() : null;
  if (strkey && /^C[A-Z2-7]{55}$/.test(strkey)) return strkey;
  try {
    return Address.fromScAddress(c).toString();
  } catch {
    // not an xdr.ScAddress
  }
  try {
    const bytes = c._id ? Uint8Array.from(Object.values(c._id)) : c instanceof Uint8Array ? c : null;
    if (!bytes) return null;
    return Address.fromScAddress(xdr.ScAddress.fromXDR(Buffer.from(bytes))).toString();
  } catch {
    return null;
  }
}

/**
 * Turn one RPC event into a receipt record, or null when it is not one of ours.
 * A record is only accepted when every field it needs is present and well-typed;
 * a merchant contract can emit anything, and a tracker must not crash (or count)
 * on something else.
 */
export function decodeReceiptEvent(event, { contracts = null } = {}) {
  if (!event || event.type !== 'contract') return null;
  const contractId = contractIdOf(event);
  if (!contractId) return null;
  if (Array.isArray(contracts) && contracts.length > 0) {
    const wanted = contracts.map((c) => (typeof c === 'string' ? c : c.contractId));
    if (!wanted.includes(contractId)) return null;
  }
  const topics = (event.topic || []).map(readScVal);
  if (topics.length < 3) return null;
  if (topics[0] !== ORBIT_TOPICS[0] || topics[1] !== ORBIT_TOPICS[1]) return null;
  const resource = topics[2];
  if (typeof resource !== 'string') return null;

  const body = readEventBody(event.value);
  if (!body) return null;
  const { asset, payer, amount, ledger } = body;
  if (typeof asset !== 'string' || typeof payer !== 'string') return null;
  if (typeof amount !== 'bigint' || typeof ledger !== 'bigint') return null;
  if (amount <= 0n) return null;

  return {
    contractId,
    resource,
    asset,
    payer,
    amount,
    ledger: Number(ledger),
    closedAt: event.ledgerClosedAt || null,
    txHash: event.txHash || null,
    eventId: event.id || `${contractId}:${resource}:${ledger}`,
  };
}

/**
 * The quote registry's events (contract v3).
 *
 * The receipt event says "this call was paid"; the quote events say "this price
 * was committed, and this price was honoured". A tracker that shows both can
 * answer a question a receipt alone cannot: how many of the prices a merchant
 * offered were actually paid, and how many expired unpaid.
 */
export const QUOTE_TOPICS = {
  opened: ['orbit', 'quote_opened'],
  settled: ['orbit', 'quote_settled'],
};

/**
 * Turn one RPC event into a quote record, or null when it is not one of ours.
 *
 *   opened  — { entry, resource, asset, amount (BigInt), expiresAt, ledger, txHash }
 *   settled — { entry, resource, ledger, txHash }
 */
export function decodeQuoteEvent(event, { contracts = null } = {}) {
  if (!event || event.type !== 'contract') return null;
  const contractId = contractIdOf(event);
  if (!contractId) return null;
  if (Array.isArray(contracts) && contracts.length > 0) {
    const wanted = contracts.map((c) => (typeof c === 'string' ? c : c.contractId));
    if (!wanted.includes(contractId)) return null;
  }
  const topics = (event.topic || []).map(readScVal);
  if (topics.length < 3) return null;
  const kind =
    topics[1] === QUOTE_TOPICS.opened[1]
      ? 'quote_opened'
      : topics[1] === QUOTE_TOPICS.settled[1]
        ? 'quote_settled'
        : null;
  if (!kind) return null;
  if (topics[0] !== ORBIT_TOPICS[0]) return null;
  const entry = topics[2];
  if (typeof entry !== 'string') return null;

  const body = readEventBody(event.value);
  if (!body) return null;
  const base = {
    kind,
    contractId,
    entry,
    ledger:
      typeof body.ledger === 'bigint'
        ? Number(body.ledger)
        : typeof event.ledger === 'number'
          ? event.ledger
          : null,
    closedAt: event.ledgerClosedAt || null,
    txHash: event.txHash || null,
    eventId: event.id || `${contractId}:${entry}`,
  };
  if (kind === 'quote_opened') {
    const { resource, asset, amount, expires_at: expiresAt } = body;
    if (typeof resource !== 'string' || typeof asset !== 'string') return null;
    if (typeof amount !== 'bigint' || amount <= 0n) return null;
    return { ...base, resource, asset, amount, expiresAt: typeof expiresAt === 'bigint' ? Number(expiresAt) : null };
  }
  const { resource } = body;
  if (typeof resource !== 'string') return null;
  return { ...base, resource };
}

/** Scan the same contract list for quote events only. */
export async function scanQuotes({
  contracts,
  rpcUrl = 'https://soroban-testnet.stellar.org',
  startLedger = null,
  server = null,
  pageSize = 200,
  maxPages = 50,
  log = () => {},
} = {}) {
  const list = (contracts || []).map((c) => (typeof c === 'string' ? { contractId: c } : c));
  if (list.length === 0) return { quotes: [], latestLedger: null, pages: 0 };
  const S = server || new rpc.Server(rpcUrl);
  const latest = await S.getLatestLedger();
  const from = startLedger ?? Math.max(Number(latest.sequence) - 1000, 0);

  const quotes = [];
  let cursor = null;
  let pages = 0;
  for (let i = 0; i < maxPages; i += 1) {
    const req = { filters: [{ type: 'contract', contractIds: list.map((c) => c.contractId) }], limit: pageSize };
    if (cursor) req.cursor = cursor;
    else req.startLedger = from;
    const page = await S.getEvents(req);
    pages += 1;
    for (const ev of page.events || []) {
      const rec = decodeQuoteEvent(ev, { contracts: list });
      if (rec) quotes.push(rec);
    }
    log(`[network] page ${pages}: ${(page.events || []).length} events, ${quotes.length} quote records`);
    if (!page.events || page.events.length < pageSize) break;
    const next = page.cursor;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return { quotes, latestLedger: Number(latest.sequence), pages };
}

/**
 * Aggregate quote records per merchant: committed, settled, and the difference
 * (prices that were offered and never paid — expired or simply unused).
 */
export function aggregateQuotes(quotes = [], { merchants = [] } = {}) {
  const byContract = new Map();
  const seen = new Set();
  for (const q of quotes) {
    // A re-scan must not double-count: the event id is the identity.
    if (seen.has(q.eventId)) continue;
    seen.add(q.eventId);
    if (!byContract.has(q.contractId)) {
      byContract.set(q.contractId, { contractId: q.contractId, opened: 0, settled: 0, firstLedger: null, lastLedger: null });
    }
    const row = byContract.get(q.contractId);
    if (q.kind === 'quote_opened') row.opened += 1;
    else row.settled += 1;
    if (q.ledger != null) {
      row.firstLedger = row.firstLedger == null ? q.ledger : Math.min(row.firstLedger, q.ledger);
      row.lastLedger = row.lastLedger == null ? q.ledger : Math.max(row.lastLedger, q.ledger);
    }
  }
  const labels = new Map(merchants.map((m) => [m.contractId, m.label]));
  const rows = [...byContract.values()].map((r) => ({
    ...r,
    label: labels.get(r.contractId) || null,
    unpaid: Math.max(0, r.opened - r.settled),
  }));
  return {
    merchants: rows.sort((a, b) => b.opened - a.opened),
    totals: {
      committed: rows.reduce((n, r) => n + r.opened, 0),
      settled: rows.reduce((n, r) => n + r.settled, 0),
      unpaid: rows.reduce((n, r) => n + r.unpaid, 0),
    },
  };
}

/**
 * Aggregate records into a network view.
 *
 * A paid call is identified by (contract, resource, ledger): the contract itself
 * refuses a second record for the same payment, and the same rule here means a
 * re-scanned or overlapping event page cannot double-count volume.
 */
export function aggregateNetwork(records, { merchants = [], generatedAt = null } = {}) {
  const labels = new Map(
    merchants.map((m) => [typeof m === 'string' ? m : m.contractId, (m.label || m.name || null)]),
  );
  const seen = new Set();
  const byMerchant = new Map();
  const payersNetwork = new Set();

  for (const r of records) {
    const key = `${r.contractId}|${r.resource}|${r.ledger}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (!byMerchant.has(r.contractId)) {
      byMerchant.set(r.contractId, {
        contractId: r.contractId,
        label: labels.get(r.contractId) || null,
        calls: 0,
        totalByAsset: {},
        payers: new Set(),
        resources: new Map(),
        firstLedger: r.ledger,
        lastLedger: r.ledger,
        lastClosedAt: r.closedAt,
      });
    }
    const m = byMerchant.get(r.contractId);
    m.calls += 1;
    m.totalByAsset[r.asset] = (m.totalByAsset[r.asset] || 0n) + r.amount;
    m.payers.add(r.payer);
    payersNetwork.add(r.payer);
    m.firstLedger = Math.min(m.firstLedger, r.ledger);
    m.lastLedger = Math.max(m.lastLedger, r.ledger);
    if (r.closedAt && (!m.lastClosedAt || r.closedAt > m.lastClosedAt)) m.lastClosedAt = r.closedAt;

    if (!m.resources.has(r.resource)) {
      m.resources.set(r.resource, { resource: r.resource, calls: 0, totalByAsset: {}, payers: new Set() });
    }
    const res = m.resources.get(r.resource);
    res.calls += 1;
    res.totalByAsset[r.asset] = (res.totalByAsset[r.asset] || 0n) + r.amount;
    res.payers.add(r.payer);
  }

  const merchantList = [...byMerchant.values()]
    .map((m) => ({
      contractId: m.contractId,
      label: m.label,
      calls: m.calls,
      totalByAsset: stringifyTotals(m.totalByAsset),
      payers: m.payers.size,
      resources: [...m.resources.values()]
        .map((r) => ({
          resource: r.resource,
          calls: r.calls,
          totalByAsset: stringifyTotals(r.totalByAsset),
          payers: r.payers.size,
        }))
        .sort((a, b) => b.calls - a.calls),
      firstLedger: m.firstLedger,
      lastLedger: m.lastLedger,
      lastClosedAt: m.lastClosedAt,
    }))
    .sort((a, b) => b.calls - a.calls);

  const networkTotals = {};
  for (const m of merchantList) {
    for (const [asset, amount] of Object.entries(m.totalByAsset)) {
      networkTotals[asset] = (BigInt(networkTotals[asset] || '0') + BigInt(amount)).toString();
    }
  }

  return {
    generatedAt,
    merchants: merchantList,
    totals: {
      merchants: merchantList.length,
      calls: merchantList.reduce((n, m) => n + m.calls, 0),
      distinctPayers: payersNetwork.size,
      byAsset: networkTotals,
      resources: new Set(records.map((r) => `${r.contractId}|${r.resource}`)).size,
    },
  };
}

function stringifyTotals(totals) {
  return Object.fromEntries(Object.entries(totals).map(([a, v]) => [a, v.toString()]));
}

/** Base units -> human amount for the assets the meter quotes (7 decimals). */
export function formatAmount(stroops, asset = 'native') {
  const v = BigInt(stroops);
  const negative = v < 0n;
  const abs = negative ? -v : v;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  const body = frac ? `${whole}.${frac}` : `${whole}`;
  const code = asset === 'native' ? 'XLM' : String(asset).toUpperCase();
  return `${negative ? '-' : ''}${body} ${code}`;
}

/**
 * Scan the event log of a set of merchant contracts.
 *
 * `startLedger` is inclusive; the RPC keeps roughly 7 days of events, so a tracker
 * either keeps its own snapshot (the CLI does, in `data/network.json`) or scans the
 * window it can see. Paging follows the RPC's cursor until it stops handing out
 * events, with a hard page cap so a bad cursor cannot spin forever.
 */
export async function scanNetwork({
  contracts,
  rpcUrl = 'https://soroban-testnet.stellar.org',
  startLedger = null,
  server = null,
  pageSize = 200,
  maxPages = 50,
  log = () => {},
} = {}) {
  const list = (contracts || []).map((c) => (typeof c === 'string' ? { contractId: c } : c));
  if (list.length === 0) return { records: [], latestLedger: null, pages: 0 };
  const S = server || new rpc.Server(rpcUrl);

  const latest = await S.getLatestLedger();
  const from = startLedger ?? Math.max(Number(latest.sequence) - 1000, 0);

  const records = [];
  let cursor = null;
  let pages = 0;
  for (let i = 0; i < maxPages; i += 1) {
    // Only the contract ids go to the RPC. Topic filtering is done client-side by
    // `decodeReceiptEvent`, because RPC providers disagree on the topic filter's
    // shape and a silently empty page is worse than a slightly larger one.
    const req = {
      filters: [{ type: 'contract', contractIds: list.map((c) => c.contractId) }],
      limit: pageSize,
    };
    if (cursor) req.cursor = cursor;
    else req.startLedger = from;

    const page = await S.getEvents(req);
    pages += 1;
    for (const ev of page.events || []) {
      const rec = decodeReceiptEvent(ev, { contracts: list });
      if (rec) records.push(rec);
    }
    log(`[network] page ${pages}: ${(page.events || []).length} events, ${records.length} receipts`);
    if (!page.events || page.events.length < pageSize) break;
    const next = page.cursor;
    if (!next || next === cursor) break;
    cursor = next;
  }

  return { records, latestLedger: Number(latest.sequence), pages };
}

