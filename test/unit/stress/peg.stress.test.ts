// Stress: the pool far above and below peg, at several depths. The real bot runs against a simulated
// constant-product pool (market.ts). It must trade only in the direction that the depeg points,
// find the best size, stay within its size and quote limits, and stop once the peg is restored.

import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {ceilDiv} from "../../../src/monitor.js";
import {DIRECTIONS, type Direction} from "../../../src/types.js";
import {liveBot, Market, product, quiet, USDC} from "./market.js";

beforeEach(quiet);
afterEach(() => vi.restoreAllMocks());

const MIN_PROFIT_BPS = 30;
const TIP_BPS = 2_000;
const PEGS = [
  0.8, 0.9, 0.95, 0.98, 0.99, 0.995, 0.998, 1, 1.002, 1.005, 1.01, 1.02, 1.05, 1.1, 1.25,
];
const DEPTHS = [20_000, 100_000, 1_000_000, 10_000_000];
const CASES = PEGS.flatMap((peg) => DEPTHS.map((depthUsd) => ({peg, depthUsd})));

/** Probes and zoom quotes per direction: the ladder, doubling up to maxSize, and 3 zoom rounds of 4. */
const MAX_POOL_QUOTES_PER_SCAN = DIRECTIONS.length * (product.probeAmounts.length + 2 + 3 * 4);

const expected = (peg: number): Direction => (peg > 1 ? "mintAndSell" : "buyAndRedeem");

/** Gross profit of `amountIn`, straight from the market model with no bot code involved. */
function trueGross(m: Market, direction: Direction, amountIn: bigint): bigint {
  if (direction === "buyAndRedeem")
    return m.previewRedeem(m.crvToShares(m.usdcToCrv(amountIn))) / 10n ** 12n - amountIn;
  const shares = m.previewDeposit(amountIn * 10n ** 12n);
  return m.crvToUsdc(m.sharesToCrv(shares - ceilDiv(shares, 100_000n))) - amountIn;
}

/** The best gross profit on a fine geometric grid of sizes from 1 USDC to maxSize. */
function bruteForceBest(m: Market, direction: Direction, gasCost: bigint) {
  let best = {amountIn: 0n, gross: 0n, profitable: false};
  for (let k = 0; k <= 600; k++) {
    const amountIn = BigInt(Math.round(Number(USDC) * Number(product.maxSize / USDC) ** (k / 600)));
    const gross = trueGross(m, direction, amountIn);
    const net = gross - (gross * BigInt(TIP_BPS)) / 10_000n - gasCost;
    const floor = ceilDiv(amountIn * BigInt(MIN_PROFIT_BPS), 10_000n);
    if (gross > best.gross) best = {amountIn, gross, profitable: gross >= floor && net > 0n};
  }
  return best;
}

describe.each(CASES)("peg $peg, pool depth $depthUsd USD", ({peg, depthUsd}) => {
  it("scans within its limits, flags only trades the contract accepts, and finds the best size", async () => {
    const m = new Market({peg, depthUsd});
    const {monitor} = liveBot(m);
    const gasCost = (await monitor.currentGasCost()) as bigint;
    const opps = await monitor.scan(MIN_PROFIT_BPS, gasCost, TIP_BPS);

    expect(m.poolQuotes).toBeLessThanOrEqual(MAX_POOL_QUOTES_PER_SCAN);
    for (const o of opps) {
      expect(o.amountIn).toBeGreaterThan(0n);
      expect(o.amountIn).toBeLessThanOrEqual(product.maxSize);
      if (!o.profitable) continue;
      expect(o.direction).toBe(expected(peg));
      expect(o.grossProfit).toBeGreaterThanOrEqual(ceilDiv(o.amountIn * 30n, 10_000n));
      expect(o.netProfit).toBeGreaterThan(0n);
    }
    if (Math.abs(peg - 1) <= 0.002) expect(opps.some((o) => o.profitable)).toBe(false);

    // No missed trade, and the size search lands within 1% of the brute-force best profit. A best
    // size under the smallest probe is a known gap, pinned by its own test below.
    for (const direction of DIRECTIONS) {
      const best = bruteForceBest(m, direction, gasCost);
      if (!best.profitable || best.amountIn < product.probeAmounts[0]) continue;
      const found = opps.find((o) => o.direction === direction);
      expect(found?.profitable).toBe(true);
      expect(found?.grossProfit ?? 0n).toBeGreaterThanOrEqual((best.gross * 99n) / 100n);
    }
  });

  it("trades only toward the peg, never at a loss, and stops once the spread is gone", async () => {
    const m = new Market({peg, depthUsd});
    const {tick} = liveBot(m);
    const distance = () => Math.abs(m.peg - 1);

    for (let t = 0; t < 10; t++) {
      const before = {trades: m.mined.length, distance: distance()};
      await tick();
      expect(m.mined.length - before.trades).toBeLessThanOrEqual(1);
      if (m.mined.length === before.trades) break;
      expect(distance()).toBeLessThan(before.distance);
    }

    expect(m.mined.every((t) => t.status === "success" && t.profit > 0n)).toBe(true);
    expect(m.mined.every((t) => t.direction === expected(peg))).toBe(true);
    // Converged: a further tick finds nothing to do.
    const trades = m.mined.length;
    await tick();
    expect(m.mined.length).toBe(trades);
  });
});

describe("under peg without the whitelist", () => {
  it("never sends buyAndRedeem, however deep the discount", async () => {
    const m = new Market({peg: 0.8, depthUsd: 1_000_000, whitelisted: false});
    const {tick, wallet} = liveBot(m);
    await tick();
    expect(wallet.writeContract).not.toHaveBeenCalled();
  });
});

describe("a depeg past maxSize", () => {
  it("caps the trade at maxSize when the best size is larger", async () => {
    const m = new Market({peg: 0.7, depthUsd: 50_000_000});
    const {tick} = liveBot(m);
    await tick();
    expect(m.mined).toHaveLength(1);
    expect(m.mined[0].amount).toBe(product.maxSize);
  });
});

describe("a thin pool whose best size is below the smallest probe", () => {
  // KNOWN GAP: a 5% depeg on a 20k pool nets ~8 USDC at ~500 USDC, but the 1,000 USDC probe already
  // loses to price impact. No probe makes a net profit, so refine() never runs and the trade is
  // missed. It loses an opportunity, never funds. Flip to it() once the search looks below the ladder.
  const setup = async (peg: number) => {
    const m = new Market({peg, depthUsd: 20_000});
    const {monitor} = liveBot(m);
    const gasCost = (await monitor.currentGasCost()) as bigint;
    return {m, monitor, gasCost};
  };

  it.each([0.95, 1.05])("has a profitable size below the ladder at peg %s", async (peg) => {
    const {m, gasCost} = await setup(peg);
    const best = bruteForceBest(m, expected(peg), gasCost);
    expect(best.profitable).toBe(true);
    expect(best.amountIn).toBeLessThan(product.probeAmounts[0]);
  });

  it.fails.each([0.95, 1.05])("finds the trade at peg %s", async (peg) => {
    const {monitor, gasCost} = await setup(peg);
    const opps = await monitor.scan(MIN_PROFIT_BPS, gasCost, TIP_BPS);
    expect(opps.some((o) => o.profitable)).toBe(true);
  });
});
