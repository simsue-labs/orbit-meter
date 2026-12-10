// Where the USD rate comes from.
//
// The meter quotes one USD price in several assets, so it needs a USD price per
// unit of each asset. A merchant wants that from a live market, not from a
// constant in a file — but a meter must also never refuse to quote because a
// price feed is down, and must never quote a stale price as if it were fresh.
//
// So: fetch, cache for a short window, and fall back to the configured rate with
// the age of the value reported. `/health` shows which one is in use, so a
// buyer can see whether it is being quoted off a live rate or a fallback.
//
// Two sources, in order: an on-chain oracle (Reflector, SEP-40) and a public spot
// feed. The oracle wins because it is the price a Stellar contract would see, and
// because a meter that quotes from the same oracle its buyers can read is a meter
// whose price can be checked by anyone. The static fallback is the floor.
//
// Both sources are pluggable (`oracle`, `fetchImpl`) so the tests never touch the
// network.

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 2500;

// Coinbase's public spot endpoint needs no key: { data: { amount: "0.35" } }
async function coinbaseSpot(symbol, fetchImpl, timeoutMs) {
  const pair = `${symbol}-USD`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://api.coinbase.com/v2/prices/${pair}/spot`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`feed ${res.status}`);
    const body = await res.json();
    const rate = Number(body?.data?.amount);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error('feed: bad amount');
    return rate;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * createRateDesk({ fallback, symbols, fetchImpl, ttlMs, now })
 *   fallback: { XLM: 0.35, TUSDC: 1 }   USD per unit, used when the feed is down
 *   symbols:  assets to price from the feed (default ['XLM'])
 * rateFor(symbol) -> { rate, source: 'feed'|'fallback', ageSeconds }
 */
export function createRateDesk({
  fallback = {},
  symbols = ['XLM'],
  oracle = null,
  fetchImpl = globalThis.fetch,
  ttlMs = DEFAULT_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const cache = new Map(); // symbol -> { rate, at, source }

  const fresh = (entry) => entry && now() - entry.at < ttlMs;

  return {
    async refresh() {
      for (const symbol of symbols) {
        const current = cache.get(symbol);
        if (fresh(current)) continue;
        try {
          if (oracle) {
            const quoted = await oracle(symbol); // { rate, timestamp?, contractId? }
            const rate = Number(quoted?.rate);
            if (!Number.isFinite(rate) || rate <= 0) throw new Error('oracle: bad rate');
            cache.set(symbol, {
              rate,
              at: now(),
              source: 'oracle',
              oracleAt: quoted.timestamp ?? null,
              contractId: quoted.contractId ?? null,
            });
            continue;
          }
          throw new Error('no oracle');
        } catch {
          // fall through to the HTTP feed
        }
        try {
          const rate = await coinbaseSpot(symbol, fetchImpl, timeoutMs);
          cache.set(symbol, { rate, at: now(), source: 'feed' });
        } catch {
          // Keep the last good value but let its age show; a stale number that is
          // labelled stale is better than no quote at all.
          if (!current) cache.set(symbol, { rate: fallback[symbol], at: 0, source: 'fallback' });
        }
      }
      return this.rates();
    },
    // Synchronous: the HTTP handler must answer even if a refresh is in flight.
    rateFor(symbol) {
      const entry = cache.get(symbol);
      if (entry && Number.isFinite(entry.rate)) {
        return {
          rate: entry.rate,
          source: entry.source,
          ageSeconds: Math.round((now() - entry.at) / 1000),
          oracleAt: entry.oracleAt ?? undefined,
          contractId: entry.contractId ?? undefined,
        };
      }
      const rate = fallback[symbol];
      return { rate, source: 'fallback', ageSeconds: null };
    },
    rates() {
      const out = {};
      for (const symbol of new Set([...symbols, ...Object.keys(fallback)])) {
        out[symbol] = this.rateFor(symbol);
      }
      return out;
    },
  };
}
