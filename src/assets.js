// Assets and prices.
//
// A meter that only takes XLM can only be used by people who already hold XLM.
// An agent usually holds dollars. So the meter quotes one USD list price and
// settles it in any asset the merchant accepts: XLM, USDC, EURC, or a test
// token on testnet. The buyer picks the entry from the 402 challenge it can
// actually pay, and the verifier pins the asset by code *and* issuer, so a
// token that merely calls itself USDC is not USDC.
//
// Rates are USD per unit of the asset. They are configuration, not truth:
// a production merchant feeds them from an oracle (Reflector, SEP-40) or from
// its treasury desk; the demo uses a static table so it runs offline.

export const STROOP_SCALE = 10_000_000n; // 7 decimals on Stellar for every asset

// Well-known issuers. Testnet values are what the demo uses; set the env vars
// to the issuer you actually trust on the network you run on.
export const KNOWN_ISSUERS = {
  USDC: {
    testnet: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    mainnet: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  },
  EURC: {
    testnet: 'GB3Q6QDZX76FHDQWT4WO5Y5NSINXBUGP2SC6CPVRTB7VL5Q2Z3RM4D7',
    mainnet: 'GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2',
  },
};

export const NETWORKS = {
  testnet: 'Test SDF Network ; September 2015',
  mainnet: 'Public Global Stellar Network ; September 2015',
};

export function assetKey(asset) {
  if (!asset || asset.type === 'native') return 'native';
  return `${asset.code}:${asset.issuer}`;
}

export function assetLabel(asset) {
  return asset && asset.type !== 'native' ? asset.code : 'XLM';
}

/**
 * Resolve an asset by symbol. `TUSDC`/`TEURC` are tokens the demo issues to
 * itself on testnet; they exist so the multi-asset path can be run end to end
 * without asking anyone for a faucet.
 */
export function resolveAsset(symbol, { env = process.env, network = 'testnet', demoIssuer = null } = {}) {
  const s = String(symbol || '').toUpperCase();
  if (s === 'XLM' || s === 'NATIVE') return { type: 'native', symbol: 'XLM' };
  if (s === 'TUSDC' || s === 'TEURC') {
    const issuer = demoIssuer || env.DEMO_ISSUER;
    if (!issuer) throw new Error(`${s} needs DEMO_ISSUER (run: npm run assets)`);
    return { type: 'credit_alphanum4', code: s, issuer, symbol: s };
  }
  const issuer = env[`${s}_ISSUER`] || KNOWN_ISSUERS[s]?.[network];
  if (!issuer) throw new Error(`unknown asset ${s}: set ${s}_ISSUER`);
  return { type: 'credit_alphanum4', code: s, issuer, symbol: s };
}

/**
 * USD list price -> amount in one asset, rounded **up** to the stroop.
 * Rounding up matters: rounding to nearest would let a buyer pay a fraction of
 * a stroop less on every call and still pass the ">=" check.
 */
export function amountForUsd(usd, ratePerUnit) {
  const price = Number(usd);
  const rate = Number(ratePerUnit);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`bad usd price: ${usd}`);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error(`bad rate: ${ratePerUnit}`);
  // Work in integer micro-USD and stroops to avoid float drift at the boundary.
  const unitsStroops = Math.ceil((price * 1e6 * Number(STROOP_SCALE)) / (rate * 1e6));
  return fromStroops(BigInt(unitsStroops));
}

export function toStroops(amount) {
  const s = String(amount ?? '').trim();
  if (!/^\d+(\.\d{1,7})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * STROOP_SCALE + BigInt((frac + '0'.repeat(7)).slice(0, 7));
}

export function fromStroops(stroops) {
  const v = BigInt(stroops);
  return `${v / STROOP_SCALE}.${(v % STROOP_SCALE).toString().padStart(7, '0')}`;
}

/** USD value of an amount, for the dashboard (display only, never for a check). */
export function usdValue(amount, ratePerUnit) {
  const stroops = toStroops(amount);
  if (stroops === null) return null;
  return Number(stroops) / Number(STROOP_SCALE) * Number(ratePerUnit);
}

/**
 * The set of settlement options for one resource.
 * rates: { XLM: 0.35, TUSDC: 1, ... } — USD per unit. A symbol without a rate is skipped.
 */
export function quoteOptions({ usd, assets, rates }) {
  const options = [];
  for (const asset of assets) {
    const label = assetLabel(asset);
    const rate = rates[label];
    if (!rate) continue;
    options.push({ asset, amount: amountForUsd(usd, rate), usd });
  }
  if (options.length === 0) throw new Error('no asset has a rate');
  return options;
}
