// The receipt log.
//
// Every call the meter serves writes one line: which resource, which Stellar
// transaction, which asset, how much, who paid, at which ledger. The file is
// append-only JSONL so a merchant can keep it, ship it to a warehouse, or hand
// it to an auditor, and so the dashboard can be recomputed from nothing but
// these lines.
//
// The log is not the source of truth — the chain is. `npm run audit` re-reads
// every receipt from Horizon and refuses any line whose transaction does not
// exist, does not pay the merchant, or disagrees on amount, asset or memo. A
// log that survives the audit is a statement anyone can check.
import fs from 'node:fs';

export function createReceiptLog({ file = null, now = () => Date.now() } = {}) {
  const entries = [];
  if (file && fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // A torn last line from a crash is skipped, not fatal.
      }
    }
  }
  return {
    entries,
    append(entry) {
      const record = { at: new Date(now()).toISOString(), ...entry };
      entries.push(record);
      if (file) fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      return record;
    },
  };
}

export function summarize(entries, { rates = {} } = {}) {
  const byAsset = {};
  const byResource = {};
  const payers = new Set();
  let usdTotal = 0;
  for (const e of entries) {
    const asset = e.assetLabel || (e.asset?.type === 'native' ? 'XLM' : e.asset?.code) || 'XLM';
    const amount = Number(e.amount || 0);
    const usd = Number(e.usd ?? amount * (rates[asset] ?? 0));
    byAsset[asset] = byAsset[asset] || { calls: 0, amount: 0, usd: 0 };
    byAsset[asset].calls += 1;
    byAsset[asset].amount += amount;
    byAsset[asset].usd += usd;
    byResource[e.resource] = byResource[e.resource] || { calls: 0, usd: 0 };
    byResource[e.resource].calls += 1;
    byResource[e.resource].usd += usd;
    if (e.payer) payers.add(e.payer);
    usdTotal += usd;
  }
  const times = entries.map((e) => e.at).filter(Boolean).sort();
  return {
    calls: entries.length,
    usdTotal: Number(usdTotal.toFixed(6)),
    uniquePayers: payers.size,
    byAsset,
    byResource,
    first: times[0] || null,
    last: times[times.length - 1] || null,
  };
}

/**
 * Calls per hour, for the dashboard's sparkline. Buckets are UTC hours, oldest
 * first, and gaps are filled with zeroes so the shape is honest rather than
 * compressed to the hours that happened to have traffic.
 */
export function hourlySeries(entries, { hours = 12, now = () => Date.now() } = {}) {
  const bucketMs = 60 * 60 * 1000;
  const end = Math.floor(now() / bucketMs) * bucketMs;
  const start = end - (hours - 1) * bucketMs;
  const buckets = new Array(hours).fill(0);
  for (const e of entries) {
    const t = Date.parse(e.at);
    if (!Number.isFinite(t) || t < start) continue;
    const i = Math.floor((t - start) / bucketMs);
    if (i >= 0 && i < hours) buckets[i] += 1;
  }
  return buckets;
}

/** A tiny inline SVG sparkline — no chart library, no JavaScript on the page. */
export function sparkline(values, { width = 320, height = 48, stroke = '#7cc2ff' } = {}) {
  if (!values || values.length === 0) return '';
  const max = Math.max(1, ...values);
  const step = width / Math.max(1, values.length - 1);
  const points = values
    .map((v, i) => `${(i * step).toFixed(1)},${(height - (v / max) * (height - 4) - 2).toFixed(1)}`)
    .join(' ');
  return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="calls per hour">
    <polyline fill="none" stroke="${stroke}" stroke-width="2" points="${points}" />
  </svg>`;
}
