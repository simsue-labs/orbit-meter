// The rate desk decides what a call costs in each asset, so its failure modes are
// money: a feed that is down, a feed that disagrees with the chain, a stale value
// being passed off as fresh. Each one has a case here, and none touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateDesk } from '../src/rates.js';

const now = () => 1_800_000_000_000;

const spot = (amount) => async () => ({
  ok: true,
  json: async () => ({ data: { amount: String(amount) } }),
});
const failing = async () => {
  throw new Error('feed down');
};

test('the oracle wins and a nearby spot feed is reported as agreeing', async () => {
  const desk = createRateDesk({
    fallback: { XLM: 0.5 },
    oracle: async () => ({ rate: 0.1182, timestamp: 1_799_999_000, contractId: 'CAAA' }),
    fetchImpl: spot(0.1186),
    now,
  });
  await desk.refresh();
  const xlm = desk.rateFor('XLM');
  assert.equal(xlm.source, 'oracle');
  assert.equal(xlm.rate, 0.1182); // the oracle's own number
  assert.equal(xlm.crossCheck.disputed, false);
  assert.equal(xlm.crossCheck.spot, 0.1186);
  assert.equal(xlm.crossCheck.spreadPct, 0.337); // 0.0004 / 0.1186
});

test('a feed that disagrees is named, and the cheaper side of the two is quoted', async () => {
  const desk = createRateDesk({
    fallback: { XLM: 0.5 },
    oracle: async () => ({ rate: 0.05 }), // an oracle that is clearly wrong
    fetchImpl: spot(0.12),
    maxSpreadPct: 10,
    now,
  });
  await desk.refresh();
  const xlm = desk.rateFor('XLM');
  assert.equal(xlm.crossCheck.disputed, true);
  // Quoting the lower rate means more of the asset is charged: never undercharge.
  assert.equal(xlm.rate, 0.05);
  assert.equal(xlm.oracleRate, 0.05);
  assert.ok(xlm.crossCheck.spreadPct > 10);
});

test('a disputed oracle that is too high is quoted at the spot rate instead', async () => {
  const desk = createRateDesk({
    oracle: async () => ({ rate: 0.9 }), // implausibly high
    fetchImpl: spot(0.12),
    now,
  });
  await desk.refresh();
  assert.equal(desk.rateFor('XLM').rate, 0.12);
});

test('a dead spot feed never fails the quote, it just loses the second opinion', async () => {
  const desk = createRateDesk({
    oracle: async () => ({ rate: 0.1182 }),
    fetchImpl: failing,
    now,
  });
  await desk.refresh();
  const xlm = desk.rateFor('XLM');
  assert.equal(xlm.rate, 0.1182);
  assert.equal(xlm.crossCheck, undefined);
});

test('without an oracle the spot feed is used, and its failure leaves the labelled fallback', async () => {
  const live = createRateDesk({ fallback: { XLM: 0.5 }, fetchImpl: spot(0.25), now });
  await live.refresh();
  assert.equal(live.rateFor('XLM').source, 'feed');
  assert.equal(live.rateFor('XLM').rate, 0.25);

  const down = createRateDesk({ fallback: { XLM: 0.5 }, fetchImpl: failing, now });
  await down.refresh();
  const xlm = down.rateFor('XLM');
  assert.equal(xlm.source, 'fallback');
  assert.equal(xlm.rate, 0.5);
  // A fallback is labelled with no age: it was never live.
  assert.equal(xlm.ageSeconds, null);
});

test('a cached rate is served without a second refresh, and goes stale by age', async () => {
  let calls = 0;
  let clock = 1_800_000_000_000;
  const desk = createRateDesk({
    oracle: async () => {
      calls += 1;
      return { rate: 0.1 + calls / 1000 };
    },
    fetchImpl: failing,
    ttlMs: 60_000,
    now: () => clock,
  });
  await desk.refresh();
  await desk.refresh();
  assert.equal(calls, 1);
  assert.equal(desk.rateFor('XLM').rate, 0.101);
  clock += 61_000;
  await desk.refresh();
  assert.equal(calls, 2);
  assert.ok(Math.abs(desk.rateFor('XLM').rate - 0.102) < 1e-9);
});

test('rates() lists every configured symbol, including ones only in the fallback', async () => {
  const desk = createRateDesk({
    fallback: { XLM: 0.5, TUSDC: 1 },
    symbols: ['XLM'],
    oracle: async (symbol) => ({ rate: symbol === 'XLM' ? 0.12 : 1 }),
    fetchImpl: failing,
    now,
  });
  await desk.refresh();
  const rates = desk.rates();
  assert.deepEqual(Object.keys(rates).sort(), ['TUSDC', 'XLM']);
  assert.equal(rates.XLM.rate, 0.12);
  assert.equal(rates.TUSDC.rate, 1);
});
