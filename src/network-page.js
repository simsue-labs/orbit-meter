// The network page: every merchant in the index, in one page, built only from
// chain events.
//
// This is the tracker the Full Orbit ideas page says does not exist yet ("agent
// payments dashboard"). It answers the question a merchant's own dashboard cannot:
// what is happening across merchants that have never met. Each row links to the
// contract that wrote it, so a reader can verify any number without trusting us.
//
// Same rules as the merchant dashboard: no framework, no chart library, no script.
import { escapeHtml } from './dashboard.js';
import { formatAmount } from './network-index.js';

const short = (s, n = 8) => (s && s.length > n * 2 ? `${s.slice(0, n)}…${s.slice(-4)}` : s || '—');

function assetCells(totalByAsset) {
  const entries = Object.entries(totalByAsset || {});
  if (entries.length === 0) return '—';
  return entries.map(([asset, amount]) => escapeHtml(formatAmount(amount, asset))).join('<br>');
}

/** A horizontal bar per merchant, sized by calls, drawn with divs (no JS, no SVG id). */
function bars(merchants) {
  const max = Math.max(1, ...merchants.map((m) => m.calls));
  return merchants
    .map(
      (m) => `<div class="bar-row">
        <div class="bar-name mono">${escapeHtml(m.label || short(m.contractId))}</div>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.max(2, Math.round((m.calls / max) * 100))}%"></div></div>
        <div class="bar-value">${m.calls}</div>
      </div>`,
    )
    .join('');
}

export function renderNetworkPage({
  network,
  quotes = null,
  explorerBase = 'https://stellar.expert/explorer/testnet/contract',
  generatedAt = null,
  ledgerRange = null,
  source = 'Soroban contract events',
}) {
  const { merchants = [], totals = {} } = network || {};
  const assets = Object.keys(totals.byAsset || {});

  const merchantRows = merchants
    .map(
      (m) => `<tr>
        <td>${m.label ? `<strong>${escapeHtml(m.label)}</strong><br>` : ''}
            <a class="mono" href="${escapeHtml(explorerBase)}/${escapeHtml(m.contractId)}" rel="noreferrer">${escapeHtml(short(m.contractId, 10))}</a></td>
        <td>${m.calls}</td>
        <td>${assetCells(m.totalByAsset)}</td>
        <td>${m.payers}</td>
        <td>${m.resources.length}</td>
        <td class="mono">${m.firstLedger}–${m.lastLedger}</td>
      </tr>`,
    )
    .join('');

  const resourceRows = merchants
    .flatMap((m) => m.resources.map((r) => ({ ...r, merchant: m })))
    .sort((a, b) => b.calls - a.calls)
    .map(
      (r) => `<tr>
        <td class="mono">${escapeHtml(r.resource)}</td>
        <td>${escapeHtml(r.merchant.label || short(r.merchant.contractId, 10))}</td>
        <td>${r.calls}</td>
        <td>${assetCells(r.totalByAsset)}</td>
        <td>${r.payers}</td>
      </tr>`,
    )
    .join('');

  const assetCards = assets
    .map(
      (asset) => `<div class="card"><div class="k">Volume · ${escapeHtml(asset === 'native' ? 'XLM' : asset)}</div>
        <div class="v">${escapeHtml(formatAmount(totals.byAsset[asset], asset))}</div></div>`,
    )
    .join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Orbit Meter — network</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #0b1020; color: #e8ecf7; }
  main { max-width: 1020px; margin: 0 auto; padding: 32px 20px 64px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .sub { color: #8ea0c9; margin: 0 0 24px; font-size: 13px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit,minmax(160px,1fr)); gap: 12px; margin-bottom: 28px; }
  .card { background: #141b33; border: 1px solid #23305a; border-radius: 12px; padding: 14px 16px; }
  .card .k { color: #8ea0c9; font-size: 12px; text-transform: uppercase; letter-spacing: .06em; }
  .card .v { font-size: 22px; font-weight: 600; margin-top: 4px; }
  h2 { font-size: 15px; margin: 28px 0 8px; color: #b9c8ea; text-transform: uppercase; letter-spacing: .06em; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #1e2745; vertical-align: top; }
  th { color: #8ea0c9; font-weight: 500; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  a { color: #7cc2ff; text-decoration: none; }
  .bar-row { display: grid; grid-template-columns: 200px 1fr 48px; gap: 10px; align-items: center; margin: 6px 0; }
  .bar-name { color: #b9c8ea; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar-track { background: #141b33; border: 1px solid #23305a; border-radius: 6px; height: 14px; overflow: hidden; }
  .bar-fill { background: linear-gradient(90deg,#2f6df6,#7cc2ff); height: 100%; }
  .bar-value { text-align: right; color: #8ea0c9; }
  footer { margin-top: 40px; color: #6d7ea6; font-size: 12px; }
  .empty { color: #6d7ea6; padding: 12px 0; }
</style></head>
<body><main>
  <h1>Orbit Meter — network</h1>
  <p class="sub">Pay-per-call receipts recorded on Soroban, indexed from ${escapeHtml(source)}${
    ledgerRange ? ` · ledgers ${escapeHtml(ledgerRange[0])}–${escapeHtml(ledgerRange[1])}` : ''
  } · generated ${escapeHtml(generatedAt || '—')}</p>

  <div class="cards">
    <div class="card"><div class="k">Merchants</div><div class="v">${totals.merchants ?? 0}</div></div>
    <div class="card"><div class="k">Paid calls</div><div class="v">${totals.calls ?? 0}</div></div>
    <div class="card"><div class="k">Distinct payers</div><div class="v">${totals.distinctPayers ?? 0}</div></div>
    ${assetCards}
  </div>

  ${
    quotes && quotes.merchants && quotes.merchants.length
      ? `<h2>Committed prices <span class="sub">(contract v3)</span></h2>
  <p class="sub">A v3 book writes the price before its 402 goes out, then settles the call against it.
  Committed <strong>${quotes.totals.committed}</strong> · settled <strong>${quotes.totals.settled}</strong>
  · offered and not paid <strong>${quotes.totals.unpaid}</strong> (expired or simply unused
  — ${quotes.totals.committed ? Math.round((quotes.totals.settled / quotes.totals.committed) * 100) : 0}% of challenges were paid). A merchant on the older
  contract contributes nothing here — the absence is the old contract, not a missing sale.</p>
  <table>
    <tr><th>Merchant</th><th>Committed</th><th>Settled</th><th>Unpaid</th><th>Ledgers</th></tr>
    ${quotes.merchants
      .map(
        (m) => `<tr>
        <td>${m.label ? `<strong>${escapeHtml(m.label)}</strong><br>` : ''}<a class="mono" href="${escapeHtml(explorerBase)}/${escapeHtml(m.contractId)}" rel="noreferrer">${escapeHtml(short(m.contractId, 10))}</a></td>
        <td>${m.opened}</td><td>${m.settled}</td><td>${m.unpaid}</td>
        <td class="mono">${m.firstLedger ?? '—'}–${m.lastLedger ?? '—'}</td>
      </tr>`,
      )
      .join('')}
  </table>`
      : ''
  }

  <h2>Calls by merchant</h2>
  ${merchants.length ? bars(merchants) : '<p class="empty">No receipts indexed yet.</p>'}

  <h2>Merchants</h2>
  ${
    merchantRows
      ? `<table><tr><th>Merchant</th><th>Calls</th><th>Volume</th><th>Payers</th><th>Resources</th><th>Ledgers</th></tr>${merchantRows}</table>`
      : '<p class="empty">No receipts indexed yet.</p>'
  }

  <h2>Resources</h2>
  ${
    resourceRows
      ? `<table><tr><th>Resource</th><th>Merchant</th><th>Calls</th><th>Volume</th><th>Payers</th></tr>${resourceRows}</table>`
      : '<p class="empty">No receipts indexed yet.</p>'
  }

  <footer>Every number on this page is decoded from an <span class="mono">orbit</span>/<span class="mono">receipt</span>
  contract event — no merchant's database is read. Rebuild it yourself with <span class="mono">npm run network</span>;
  the raw index it wrote is in <span class="mono">data/network.json</span>.</footer>
</main></body></html>`;
}
