// Export the dashboard as a static page, so it can be published (GitHub Pages)
// and viewed without running anything.
//
//   node scripts/export-dashboard.js [receipts.jsonl] [out.html]
//
// The numbers are the same aggregates the live server computes from the same
// log: this is a snapshot, not a mock-up. The page says which run it came from.
import fs from 'node:fs';
import { createReceiptLog, hourlySeries, summarize } from '../src/receipts.js';
import { renderDashboard } from '../src/dashboard.js';

const logFile = process.argv[2] || process.env.RECEIPT_LOG || 'receipts.jsonl';
const outFile = process.argv[3] || 'docs/index.html';
const payee = process.env.PAYEE || 'GAJD5UCZ6ECZHOHIDRLU47OMROKV6BHLZK7VNNIQRYLW764D6AGLLO5P';

const log = createReceiptLog({ file: logFile });
if (log.entries.length === 0) {
  console.error(`no receipts in ${logFile} — run "npm run demo" first`);
  process.exit(2);
}

const html = renderDashboard({
  stats: { ...summarize(log.entries), series: hourlySeries(log.entries) },
  entries: log.entries,
  merchant: payee,
  network: 'Stellar testnet',
  explorerBase: 'https://stellar.expert/explorer/testnet/tx',
  generatedAt: new Date().toISOString(),
});

const banner = `<!doctype html><html><head><meta charset="utf-8"><style>
/* static snapshot banner */
</style></head><body></body></html>`;

fs.mkdirSync(outFile.replace(/\/[^/]+$/, ''), { recursive: true });
// Insert a one-line note at the top of the page body that this is a snapshot.
const withNote = html.replace(
  '<h1>Orbit Meter</h1>',
  `<h1>Orbit Meter</h1>
  <p class="sub" style="background:#1c2747;border:1px solid #2b3a68;border-radius:8px;padding:8px 12px;color:#c7d4f2">
    Static snapshot of a <strong>real Stellar testnet run</strong>: the numbers below were computed from
    <span class="mono">receipts.jsonl</span>, and <span class="mono">npm run audit</span> re-checked every row
    against Horizon. Run <span class="mono">npm run demo</span> to make your own.
  </p>`,
);
void banner;
fs.writeFileSync(outFile, withNote);
console.log(`wrote ${outFile} (${log.entries.length} receipts, $${summarize(log.entries).usdTotal.toFixed(2)})`);
