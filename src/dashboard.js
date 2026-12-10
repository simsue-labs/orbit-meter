// A one-page dashboard for the meter, rendered from the receipt log.
//
// No framework, no build step, no chart library: the judges (and a merchant)
// should be able to `curl` this page and read it. Numbers come from the log,
// the log is re-checkable against Horizon with `npm run audit`.
import { sparkline } from './receipts.js';
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

const short = (s, n = 8) => (s && s.length > n * 2 ? `${s.slice(0, n)}…${s.slice(-4)}` : s || '—');

export function renderDashboard({ stats, entries = [], merchant, network, explorerBase, generatedAt }) {
  const rows = entries
    .slice(-25)
    .reverse()
    .map(
      (e) => `<tr>
        <td class="mono">${escapeHtml(e.at?.replace('T', ' ').slice(0, 19))}</td>
        <td>${escapeHtml(e.resource)}</td>
        <td>${escapeHtml(e.amount)} ${escapeHtml(e.assetLabel || (e.asset?.type === 'native' ? 'XLM' : e.asset?.code))}</td>
        <td class="mono"><a href="${escapeHtml(explorerBase)}/${escapeHtml(e.txHash)}" rel="noreferrer">${escapeHtml(short(e.txHash))}</a></td>
        <td class="mono">${
          e.chainQuote
            ? `<a href="${escapeHtml(explorerBase)}/${escapeHtml(e.chainQuote.txHash)}" rel="noreferrer" title="the price committed before the payment">${escapeHtml(e.chainQuote.entry)}</a>`
            : '<span title="price lived in the meter\'s memory (receipts before v3)">—</span>'
        }</td>
        <td class="mono">${escapeHtml(short(e.payer))}</td>
        <td>${escapeHtml(e.ledger ?? '—')}</td>
      </tr>`,
    )
    .join('');

  const assetRows = Object.entries(stats.byAsset)
    .map(
      ([asset, v]) => `<tr><td>${escapeHtml(asset)}</td><td>${v.calls}</td>
        <td>${escapeHtml(v.amount.toFixed(7))}</td><td>$${v.usd.toFixed(4)}</td></tr>`,
    )
    .join('');

  const series = stats.series || [];
  const maxCalls = Math.max(1, ...series);
  const spark = series.length ? sparkline(series) : '';

  const resourceRows = Object.entries(stats.byResource)
    .sort((a, b) => b[1].calls - a[1].calls)
    .map(([resource, v]) => `<tr><td class="mono">${escapeHtml(resource)}</td><td>${v.calls}</td><td>$${v.usd.toFixed(4)}</td></tr>`)
    .join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Orbit Meter — ${escapeHtml(merchant)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #0b1020; color: #e8ecf7; }
  main { max-width: 980px; margin: 0 auto; padding: 32px 20px 64px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .sub { color: #8ea0c9; margin: 0 0 24px; font-size: 13px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit,minmax(150px,1fr)); gap: 12px; margin-bottom: 28px; }
  .card { background: #141b33; border: 1px solid #23305a; border-radius: 12px; padding: 14px 16px; }
  .card .k { color: #8ea0c9; font-size: 12px; text-transform: uppercase; letter-spacing: .06em; }
  .card .v { font-size: 24px; font-weight: 600; margin-top: 4px; }
  h2 { font-size: 15px; margin: 28px 0 8px; color: #b9c8ea; text-transform: uppercase; letter-spacing: .06em; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #1e2745; }
  th { color: #8ea0c9; font-weight: 500; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  a { color: #7cc2ff; text-decoration: none; }
  footer { margin-top: 40px; color: #6d7ea6; font-size: 12px; }
  .empty { color: #6d7ea6; padding: 12px 0; }
  .checks { margin: 0; padding-left: 20px; color: #c9d4ee; max-width: 78ch; }
  .checks li { margin: 7px 0; line-height: 1.5; }
  .checks b { color: #eaf0ff; }
</style></head>
<body><main>
  <h1>Orbit Meter</h1>
  <p class="sub">Pay-per-call data, settled on Stellar · merchant <span class="mono">${escapeHtml(merchant)}</span> · ${escapeHtml(network)} · generated ${escapeHtml(generatedAt)}</p>

  <div class="cards">
    <div class="card"><div class="k">Paid calls</div><div class="v">${stats.calls}</div></div>
    <div class="card"><div class="k">Revenue (USD)</div><div class="v">$${stats.usdTotal.toFixed(2)}</div></div>
    <div class="card"><div class="k">Unique payers</div><div class="v">${stats.uniquePayers}</div></div>
    <div class="card"><div class="k">Assets accepted</div><div class="v">${Object.keys(stats.byAsset).length || 0}</div></div>
  </div>

  ${spark ? `<h2>Calls per hour (last ${series.length})</h2>
  <p class="sub">Busiest hour in this window: ${maxCalls} call${maxCalls === 1 ? '' : 's'}.</p>
  ${spark}` : ''}

  <h2>By asset</h2>
  ${assetRows ? `<table><tr><th>Asset</th><th>Calls</th><th>Amount</th><th>USD</th></tr>${assetRows}</table>` : '<p class="empty">No paid calls yet.</p>'}

  <h2>By resource</h2>
  ${resourceRows ? `<table><tr><th>Resource</th><th>Calls</th><th>USD</th></tr>${resourceRows}</table>` : '<p class="empty">No paid calls yet.</p>'}

  <h2>How a receipt is checked</h2>
  <ol class="checks">
    <li><b>The payment carries a quote.</b> The 402 hands out a 28-byte memo and a price in the asset the buyer holds; the payment's text memo must be a quote this merchant issued for this resource, and it must be unspent.</li>
    <li><b>The price was committed first.</b> With the v3 receipt book the price is written to Stellar <i>before</i> the 402 is sent (<span class="mono">open_quote</span>); the payment has to match that entry exactly, and settling it (<span class="mono">settle_quote</span>) books the call and burns the quote, so one price cannot pay twice.</li>
    <li><b>The chain is asked, not the log.</b> The verifier reads the transaction and its operations from Horizon: the amount is at least the quoted price, the asset code <i>and issuer</i> are pinned, and the payment has two ledgers of finality behind it.</li>
    <li><b>Anyone can re-run it.</b> <span class="mono">npm run audit</span> re-reads every row below from Horizon; <span class="mono">npm run network</span> rebuilds the tracker from contract events; <span class="mono">npm run quote:anchor</span> shows the committed price being enforced.</li>
  </ol>

  <h2>Latest receipts</h2>
  ${
    rows
      ? `<table><tr><th>Time (UTC)</th><th>Resource</th><th>Paid</th><th>Transaction</th><th>Committed price</th><th>Payer</th><th>Ledger</th></tr>${rows}</table>`
      : '<p class="empty">No paid calls yet — run <span class="mono">npm run demo</span>.</p>'
  }

  <footer>Every row is a Stellar payment. Re-check them independently with <span class="mono">npm run audit</span>
  · the whole network (every merchant's receipts, from chain events) is at <a href="network.html">network.html</a>
  (it re-reads each transaction from Horizon). Log: <span class="mono">${escapeHtml(stats.first || '—')}</span> → <span class="mono">${escapeHtml(stats.last || '—')}</span>.</footer>
</main></body></html>`;
}
