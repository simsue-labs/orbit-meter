// Build the public network tracker from chain events.
//
//   node scripts/index-network.js [--start-ledger N] [--out data/network.json]
//                                 [--html docs/network.html] [--rpc URL]
//
// Merchants come from `merchants.json` (contractId + label) and from the
// `NETWORK_CONTRACTS` environment variable (comma-separated contract ids), so a new
// merchant joins the tracker by being listed — it does not have to run any code
// from this repo, which is the point.
import fs from 'node:fs';
import path from 'node:path';
import { scanNetwork, aggregateNetwork, scanQuotes, aggregateQuotes } from '../src/network-index.js';
import { renderNetworkPage } from '../src/network-page.js';

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const rpcUrl = arg('--rpc', process.env.SOROBAN_RPC || 'https://soroban-testnet.stellar.org');
const outPath = arg('--out', 'data/network.json');
const htmlPath = arg('--html', 'docs/network.html');
const startLedger = arg('--start-ledger', process.env.START_LEDGER || null);

function loadMerchants() {
  const list = [];
  const file = path.resolve('merchants.json');
  if (fs.existsSync(file)) {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const m of Array.isArray(parsed) ? parsed : parsed.merchants || []) {
      if (m && m.contractId) list.push({ contractId: m.contractId, label: m.label || null });
    }
  }
  for (const id of (process.env.NETWORK_CONTRACTS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!list.some((m) => m.contractId === id)) list.push({ contractId: id, label: null });
  }
  return list;
}

const merchants = loadMerchants();
if (merchants.length === 0) {
  console.error('no merchants: add contract ids to merchants.json or NETWORK_CONTRACTS');
  process.exit(1);
}

const { records, latestLedger, pages } = await scanNetwork({
  contracts: merchants,
  rpcUrl,
  startLedger: startLedger ? Number(startLedger) : null,
  log: (line) => console.log(line),
});

// Quote events come from the same books, but only v3 writes them: a merchant on
// the old contract simply contributes nothing here. A failure to read them must
// not cost the receipt view, so it is caught and reported.
let quoteView = null;
try {
  const { quotes } = await scanQuotes({
    contracts: merchants,
    rpcUrl,
    startLedger: startLedger ? Number(startLedger) : null,
    log: (line) => console.log(line),
  });
  quoteView = aggregateQuotes(quotes, { merchants });
  console.log(
    `[network] quotes: ${quoteView.totals.committed} committed, ${quoteView.totals.settled} settled, ${quoteView.totals.unpaid} unpaid`,
  );
} catch (err) {
  console.log(`[network] quotes (skipped: ${err.message})`);
}

const generatedAt = new Date().toISOString();
const network = aggregateNetwork(records, { merchants, generatedAt });

const snapshot = {
  generatedAt,
  rpc: rpcUrl,
  latestLedger,
  pagesScanned: pages,
  merchants,
  network,
  quotes: quoteView,
  records: records.map((r) => ({ ...r, amount: r.amount.toString() })),
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`);

const html = renderNetworkPage({
  network,
  quotes: quoteView,
  generatedAt,
  ledgerRange: records.length
    ? [Math.min(...records.map((r) => r.ledger)), Math.max(...records.map((r) => r.ledger))]
    : null,
});
if (htmlPath) {
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  fs.writeFileSync(htmlPath, html);
}

console.log(`\n${network.totals.merchants} merchant(s) · ${network.totals.calls} paid call(s) · ` +
  `${network.totals.distinctPayers} distinct payer(s) · ${pages} page(s) scanned (latest ledger ${latestLedger})`);
for (const [asset, amount] of Object.entries(network.totals.byAsset)) {
  console.log(`  volume ${asset}: ${amount} base units`);
}
for (const m of network.merchants) {
  console.log(`  ${m.label || m.contractId} — ${m.calls} calls, ${m.payers} payers, ${m.resources.length} resources`);
}
console.log(`wrote ${outPath}${htmlPath ? ` and ${htmlPath}` : ''}`);
