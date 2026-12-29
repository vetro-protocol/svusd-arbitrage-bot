// Stress: high, spiking and unaffordable gas. The monitor's gas gate and the executor's cap must agree
// at every base fee, and no gas condition may lead to a broadcast that the keeper cannot afford or
// that the profit does not cover.

import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {TxPlan} from "../../../src/executor.js";
import {GWEI, liveBot, Market, quiet, rng, SIDES} from "./market.js";

beforeEach(quiet);
afterEach(() => vi.restoreAllMocks());

const CAP_GWEI = 40;
/** Headroom is 25%, so the max fee reaches the cap at a base fee of 32 gwei. */
const BASE_AT_CAP = 32n * GWEI;

const okPlan = (): TxPlan => ({label: "probe", simulate: vi.fn(async () => {}), send: vi.fn()});

describe("gas cap agreement between the monitor and the executor", () => {
  const random = rng(7);
  const fees = [
    1n,
    GWEI / 1000n,
    1n * GWEI,
    BASE_AT_CAP - 1n,
    BASE_AT_CAP,
    BASE_AT_CAP + 1n,
    33n * GWEI,
    500n * GWEI,
    10_000n * GWEI,
    ...Array.from({length: 200}, () => BigInt(Math.floor(random() * 60 * 1e9))),
  ];

  it.each(fees)("base fee %s wei: both price it, or both refuse", async (baseFee) => {
    const m = new Market();
    m.baseFee = baseFee;
    const config = {maxGasPriceGwei: CAP_GWEI, txMode: "dry-run" as const};
    const {monitor, executor} = liveBot(m, {config});
    const gasCost = await monitor.currentGasCost();
    const {status} = await executor.run(okPlan());
    expect(gasCost === null).toBe(status === "skipped-gas-cap");
    expect(gasCost === null).toBe(baseFee > BASE_AT_CAP);
  });

  it("prices gas linearly in the base fee", async () => {
    const m = new Market({ethUsd: 3_000});
    const {monitor} = liveBot(m, {config: {gasUnits: 1_000_000}});
    m.baseFee = 10n * GWEI;
    // 10 gwei x 1M gas = 0.01 ETH = 30 USDC.
    expect(await monitor.currentGasCost()).toBe(30_000_000n);
  });
});

describe.each(SIDES)("$direction", ({direction, mild, peg, deep}) => {
  const tradedOnce = (m: Market) =>
    expect(m.mined).toEqual([expect.objectContaining({direction, status: "success"})]);

  describe("high gas", () => {
    it("does not trade when the base fee is above the cap, however wide the spread", async () => {
      const m = new Market({peg: deep, depthUsd: 10_000_000, baseFeeGwei: 200});
      const {tick, wallet, client} = liveBot(m);
      await tick();
      expect(wallet.writeContract).not.toHaveBeenCalled();
      expect(client.simulateContract).not.toHaveBeenCalled();
    });

    it("does not trade when gas under the cap eats the whole spread", async () => {
      // At 1 gwei this pool pays ~8 USDC net; at 30 gwei gas alone is ~81 USDC.
      const control = new Market({peg: mild, depthUsd: 100_000, baseFeeGwei: 1});
      await liveBot(control).tick();
      tradedOnce(control);

      const m = new Market({peg: mild, depthUsd: 100_000, baseFeeGwei: 30});
      const {tick, wallet} = liveBot(m);
      await tick();
      expect(wallet.writeContract).not.toHaveBeenCalled();
    });
  });

  describe("a gas spike between the scan and the send", () => {
    it("skips the trade when the spike crosses the cap", async () => {
      const m = new Market({peg, depthUsd: 1_000_000, baseFeeGwei: 100});
      m.nextBaseFees = [1n * GWEI]; // the monitor's read; the executor then sees 100 gwei
      const {tick, wallet, executor} = liveBot(m);
      const run = vi.spyOn(executor, "run");
      await tick();
      expect(wallet.writeContract).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalled();
      for (const r of run.mock.results) expect((await r.value).status).toBe("skipped-gas-cap");
    });

    it("still lands a trade after one block's worth of base fee rise (+12.5%)", async () => {
      const m = new Market({peg: mild, depthUsd: 100_000, baseFeeGwei: 1.125});
      m.nextBaseFees = [1n * GWEI];
      await liveBot(m).tick();
      tradedOnce(m);
    });

    // KNOWN GAP: Jobs re-quotes the trade before it sends, but reuses the tick's gas cost. A spike that
    // stays under the cap is broadcast against the old price: here the trade nets ~8 USDC but its gas
    // is now ~81 USDC. On mainnet the base fee rises at most 12.5% a block, so the gap is small within
    // one tick. Flip to it() once Jobs prices gas again before it sends.
    it.fails("does not send when the spike under the cap makes the trade unprofitable", async () => {
      const m = new Market({peg: mild, depthUsd: 100_000, baseFeeGwei: 30});
      m.nextBaseFees = [1n * GWEI];
      const {tick, wallet} = liveBot(m);
      await tick();
      expect(wallet.writeContract).not.toHaveBeenCalled();
    });
  });

  describe("a keeper with too little ETH for gas", () => {
    it("fails in simulation, never broadcasts, and tries at most 3 sizes", async () => {
      // 900k gas at 1.25 gwei max fee needs ~0.0011 ETH.
      const m = new Market({peg: deep, depthUsd: 10_000_000, keeperBalance: 10n ** 15n});
      const {tick, wallet, client} = liveBot(m);
      await tick();
      expect(wallet.writeContract).not.toHaveBeenCalled();
      expect(m.nonce).toBe(0);
      const calls = vi.mocked(client.simulateContract).mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.length).toBeLessThanOrEqual(3);
      for (const [call] of calls) expect(call.functionName).toBe(direction);
    });

    it("trades once the balance covers gas x max fee", async () => {
      const m = new Market({peg: deep, depthUsd: 10_000_000, keeperBalance: 10n ** 16n});
      await liveBot(m).tick();
      tradedOnce(m);
    });
  });
});
