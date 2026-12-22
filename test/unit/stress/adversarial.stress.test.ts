// Stress: the market moves against the bot between its quote and its trade: a front-run before the
// send, a sandwich between the send and the block, and yield that accrues mid-tick. A trade must
// either land with profit or never land; a revert must never be retried in the same tick.

import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {attack, GWEI, liveBot, Market, quiet, SIDES} from "./market.js";

beforeEach(quiet);
afterEach(() => vi.restoreAllMocks());

const MIN_PROFIT_BPS = 30;
const TIP_BPS = 2_000;

/** Scan as the tick does, then let `move` change the market before the job runs. */
async function scanThenMove(m: Market, move: () => void) {
  const bot = liveBot(m);
  const gasCost = (await bot.monitor.currentGasCost()) as bigint;
  const opps = await bot.monitor.scan(MIN_PROFIT_BPS, gasCost, TIP_BPS);
  expect(opps[0]?.profitable).toBe(true);
  move();
  await bot.jobs.execute(opps, MIN_PROFIT_BPS, gasCost, TIP_BPS);
  return bot;
}

describe("front-run between the scan and the send", () => {
  it.each([0.9, 0.98, 1.02, 1.1])(
    "sends nothing when the peg is fully restored (peg %s)",
    async (peg) => {
      const m = new Market({peg, depthUsd: 1_000_000});
      const {wallet, client} = await scanThenMove(m, () => m.setPeg(1));
      // Rejected by the fresh quote already, before the simulation that would also reject it.
      expect(client.estimateContractGas).not.toHaveBeenCalled();
      expect(wallet.writeContract).not.toHaveBeenCalled();
    },
  );

  it.each([0.9, 1.1])(
    "trades at a profit, or not at all, after a partial front-run (peg %s)",
    async (peg) => {
      const m = new Market({peg, depthUsd: 1_000_000});
      await scanThenMove(m, () => m.setPeg(1 + (peg - 1) / 2));
      expect(m.mined.every((t) => t.status === "success" && t.profit > 0n)).toBe(true);
    },
  );
});

describe.each(SIDES)("$direction", ({direction, peg, deep}) => {
  const SANDWICH = 20_000n * 10n ** 18n;

  describe("sandwich between the send and the block", () => {
    it("reverts on-chain, is not retried, and loses only gas", async () => {
      const m = new Market({peg, depthUsd: 1_000_000});
      m.onSend = () => attack(m, direction, SANDWICH);
      const balance = m.keeperBalance;
      const {tick, wallet} = liveBot(m);
      await tick();

      expect(wallet.writeContract).toHaveBeenCalledOnce();
      expect(m.mined).toEqual([
        expect.objectContaining({direction, status: "reverted", profit: 0n}),
      ]);
      // The keeper pays the gas of the reverted trade and nothing else: at most the gas limit (the
      // 900k estimate plus a 25% margin) at the 1 gwei base fee.
      expect(balance - m.keeperBalance).toBeLessThanOrEqual(1_125_000n * GWEI);
    });

    it("trades again on the next tick, toward the peg, once the attacker is gone", async () => {
      const m = new Market({peg, depthUsd: 1_000_000});
      m.onSend = () => {
        attack(m, direction, SANDWICH);
        m.onSend = undefined;
      };
      const {tick} = liveBot(m);
      await tick();
      // The attack is large enough to push the pool past peg, so the way back may be the other way.
      const after = m.peg;
      const back = after > 1 ? "mintAndSell" : "buyAndRedeem";
      await tick();
      expect(m.mined.map((t) => `${t.direction} ${t.status}`)).toEqual([
        `${direction} reverted`,
        `${back} success`,
      ]);
      expect(Math.abs(m.peg - 1)).toBeLessThan(Math.abs(after - 1));
    });

    it("a sandwich the profit floor absorbs is impossible: any adverse move past slippage reverts", async () => {
      // The profit floor is the quoted profit less slippageBps, so a tiny squeeze already reverts.
      const m = new Market({peg, depthUsd: 1_000_000});
      m.onSend = () => attack(m, direction, 100n * 10n ** 18n);
      await liveBot(m).tick();
      expect(m.mined).toEqual([expect.objectContaining({direction, status: "reverted"})]);
    });
  });

  describe("simulation reverts at every size", () => {
    it("tries at most 3 sizes, each at most half the last, then gives up", async () => {
      const m = new Market({peg: deep, depthUsd: 10_000_000});
      const bot = liveBot(m);
      const estimate = vi.mocked(bot.client.estimateContractGas);
      estimate.mockRejectedValue(new Error("execution reverted: some on-chain limit"));
      await bot.tick();

      expect(bot.wallet.writeContract).not.toHaveBeenCalled();
      const calls = estimate.mock.calls.map(([call]) => call);
      expect(calls.every((c) => c.functionName === direction)).toBe(true);
      const sizes = calls.map((c) => (c.args as bigint[])[1]);
      expect(sizes.length).toBeGreaterThan(1);
      expect(sizes.length).toBeLessThanOrEqual(3);
      for (let k = 1; k < sizes.length; k++)
        expect(sizes[k]).toBeLessThanOrEqual(sizes[k - 1] / 2n);
    });
  });

  describe("a pool drained to almost nothing", () => {
    it("sends nothing when the pool is too thin to pay for gas", async () => {
      const m = new Market({peg: direction === "buyAndRedeem" ? 0.8 : 1.25, depthUsd: 500});
      const {tick, wallet} = liveBot(m);
      await tick();
      expect(wallet.writeContract).not.toHaveBeenCalled();
      expect(m.poolQuotes).toBeGreaterThan(0);
    });

    it("does not trade into a pool drained after the scan", async () => {
      const m = new Market({peg: deep, depthUsd: 1_000_000});
      const {wallet} = await scanThenMove(m, () => m.setPeg(deep, 1_000));
      expect(wallet.writeContract).not.toHaveBeenCalled();
      expect(m.mined).toHaveLength(0);
    });
  });
});

describe("vault yield mid-tick", () => {
  it("re-quotes after yield accrues between the scan and the send", async () => {
    const m = new Market({peg: 1.05, depthUsd: 1_000_000});
    await scanThenMove(m, () => {
      m.sharePrice18 += m.sharePrice18 / 1_000n; // +10 bps
    });
    expect(m.mined).toEqual([
      expect.objectContaining({direction: "mintAndSell", status: "success"}),
    ]);
  });

  it("mintAndSell absorbs yield of up to 0.1 bps between the send and the block", async () => {
    const m = new Market({peg: 1.05, depthUsd: 1_000_000});
    m.onSend = () => {
      m.sharePrice18 += m.sharePrice18 / 200_000n; // +0.05 bps
    };
    await liveBot(m).tick();
    expect(m.mined).toEqual([expect.objectContaining({status: "success"})]);
  });

  it("mintAndSell reverts, and loses only gas, when yield above 0.1 bps lands first", async () => {
    const m = new Market({peg: 1.05, depthUsd: 1_000_000});
    m.onSend = () => {
      m.sharePrice18 += m.sharePrice18 / 50_000n; // +0.2 bps: fewer shares minted than the swap sells
    };
    await liveBot(m).tick();
    expect(m.mined).toEqual([expect.objectContaining({status: "reverted"})]);
  });
});
