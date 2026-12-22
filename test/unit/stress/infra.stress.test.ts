// Stress: the infrastructure fails under the bot. RPC calls reject, return garbage or hang, the ETH price
// goes stale or nonsensical, and aggregators break or lie. The loop must survive every tick, record
// errors for /status, and never land a trade that the chain would not settle at a profit.

import type {PublicClient, WalletClient} from "viem";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {AggregatorAdapter} from "../../../src/aggregators.js";
import {faultyClient, liveBot, Market, quiet, RECEIVER_SWAP, SIDES} from "./market.js";

beforeEach(quiet);
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.each(SIDES)("$direction", ({direction, peg, deep}) => {
  describe("flaky RPC", () => {
    const SEEDS = Array.from({length: 60}, (_, k) => k + 1);

    it.each(SEEDS)(
      "seed %i: 6 ticks at 15% faults never throw or land a bad trade",
      async (seed) => {
        const m = new Market({peg, depthUsd: 1_000_000});
        const client = faultyClient(m.publicClient(), 0.15, seed);
        const wallet = faultyClient(m.walletClient(), 0.15, seed + 1_000);
        const bot = liveBot(m, {
          client: client as unknown as PublicClient,
          wallet: wallet as unknown as WalletClient,
        });

        for (let t = 0; t < 6; t++) {
          const sent = m.nonce;
          await expect(bot.tick()).resolves.toBeUndefined();
          expect(m.nonce - sent).toBeLessThanOrEqual(1);
        }
        expect(m.mined.every((t) => t.status === "success" && t.profit > 0n)).toBe(true);
        // A garbage quote can win the size search and oversize the first trade past the peg; the
        // fresh quote still requires a real profit, and the next tick profitably trades back. So
        // only the first trade's direction is fixed.
        if (m.mined.length) expect(m.mined[0].direction).toBe(direction);
      },
    );

    it("still trades within 6 ticks for every seed at 5% faults", async () => {
      // A tick makes ~60 RPC calls, so at 15% almost every tick loses one it needs: that rate tests
      // safety, this one tests that faults delay trades and do not stop them.
      for (const seed of SEEDS) {
        const m = new Market({peg, depthUsd: 1_000_000});
        const client = faultyClient(m.publicClient(), 0.05, seed);
        const bot = liveBot(m, {client: client as unknown as PublicClient});
        for (let t = 0; t < 6 && m.mined.length === 0; t++) await bot.tick();
        expect(m.mined, `seed ${seed}`).toEqual([
          expect.objectContaining({direction, status: "success"}),
        ]);
      }
    });

    it("records the error for /status when a tick-level read fails", async () => {
      const m = new Market({peg});
      const bot = liveBot(m);
      vi.mocked(bot.client.readContract).mockRejectedValueOnce(new Error("rpc 503"));
      await bot.tick();
      expect(bot.health.snapshot().lastError).toContain("rpc 503");
      expect(m.nonce).toBe(0);
    });

    it("turns /status 503 while a call hangs, so Render restarts the bot", async () => {
      vi.useFakeTimers();
      const m = new Market({peg});
      const bot = liveBot(m, {config: {healthStaleMs: 300_000}});
      vi.mocked(bot.client.getBlock).mockReturnValue(new Promise(() => {}));
      let done = false;
      bot.health.tickStart();
      void bot.tick().then(() => {
        done = true;
      });

      await vi.advanceTimersByTimeAsync(299_000);
      expect(bot.health.snapshot().ok).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(done).toBe(false);
      expect(bot.health.snapshot().ok).toBe(false);
    });
  });

  // One garbage pool quote (max uint) far above the best size wins the scan, but the fresh quote
  // rejects that size and the bot falls back to a real one. (A garbage quote NEAR the best size can
  // skew the trade by ~20%: see the flaky-RPC seeds. That trade still needs a real profit.)
  it("one garbage quote far from the best size does not oversize the trade", async () => {
    const clean = new Market({peg, depthUsd: 1_000_000});
    await liveBot(clean).tick();
    const best = clean.mined[0].amount;

    const m = new Market({peg, depthUsd: 1_000_000});
    const bot = liveBot(m);
    const read = m.readContract;
    let poisoned = false;
    const sharesIn = direction === "mintAndSell" ? 1n : 0n;
    vi.mocked(bot.client.readContract).mockImplementation((async (call: {
      functionName: string;
      args?: readonly unknown[];
    }) => {
      const [i, , dx] = (call.args ?? []) as bigint[];
      const huge = 50_000n * 10n ** 18n; // a probe well past the best size, in pool units
      if (!poisoned && call.functionName === "get_dy" && i === sharesIn && dx >= huge) {
        poisoned = true;
        return 2n ** 256n - 1n;
      }
      return read(call as never);
    }) as never);
    await bot.tick();

    expect(poisoned).toBe(true);
    expect(m.mined).toHaveLength(1);
    const traded = m.mined[0].amount;
    expect(traded * 10n).toBeLessThanOrEqual(best * 11n);
    expect(traded * 10n).toBeGreaterThanOrEqual(best * 9n);
  });

  describe("ETH price feed", () => {
    const round = (answer: bigint, ageS: number) => [
      1n,
      answer,
      0n,
      BigInt(Math.floor(Date.now() / 1000) - ageS),
      1n,
    ];

    it.each([
      ["stale (4h)", round(3_000n * 10n ** 8n, 4 * 3600)],
      ["zero", round(0n, 60)],
      ["negative", round(-1n, 60)],
    ])("pauses trading on a %s price", async (_, answer) => {
      const m = new Market({peg: deep, depthUsd: 10_000_000});
      const bot = liveBot(m);
      const read = m.readContract;
      vi.mocked(bot.client.readContract).mockImplementation((async (call: {
        functionName: string;
      }) => (call.functionName === "latestRoundData" ? answer : read(call as never))) as never);
      expect(await bot.monitor.currentGasCost()).toBeNull();
      await bot.tick();
      expect(bot.wallet.writeContract).not.toHaveBeenCalled();
    });

    it("trades at a price just inside the 3h freshness window", async () => {
      const m = new Market({peg, priceAgeS: 3 * 3600 - 60});
      await liveBot(m).tick();
      expect(m.mined).toEqual([expect.objectContaining({direction, status: "success"})]);
    });
  });

  describe("broken or lying aggregators", () => {
    const adapter = (name: string, getQuote: AggregatorAdapter["getQuote"]): AggregatorAdapter => ({
      name,
      getQuote,
      buildSwap: vi.fn(async () => RECEIVER_SWAP),
    });

    it.each([
      ["throws", adapter("down", async () => Promise.reject(new Error("502")))],
      ["returns null", adapter("noroute", async () => null)],
      ["returns 0", adapter("zero", async () => 0n)],
      ["returns a negative amount", adapter("negative", async () => -5n)],
    ])("falls back to Curve when the aggregator %s", async (_, agg) => {
      const m = new Market({peg, depthUsd: 1_000_000});
      await liveBot(m, {aggregators: [agg]}).tick();
      expect(m.mined).toEqual([expect.objectContaining({direction, status: "success"})]);
    });

    it("never broadcasts on a quote that the chain cannot fill, and gives up after 3 tries", async () => {
      // A lying aggregator wins every quote. The trade's minAmountOut is built from that quote, so the
      // simulation (the real pool) rejects it: a liar blocks trades, it never makes one lose.
      const liar = adapter("liar", async ({amount}) => amount * 10n ** 15n);
      const m = new Market({peg, depthUsd: 1_000_000});
      const bot = liveBot(m, {aggregators: [liar]});
      await bot.tick();
      expect(bot.wallet.writeContract).not.toHaveBeenCalled();
      expect(vi.mocked(bot.client.estimateContractGas).mock.calls.length).toBeLessThanOrEqual(6);
    });

    it("skips the trade when the aggregator fails to build the swap it quoted", async () => {
      const liar = adapter("nobuild", async ({amount}) => amount * 10n ** 15n);
      vi.mocked(liar.buildSwap).mockRejectedValue(new Error("build failed"));
      const m = new Market({peg, depthUsd: 1_000_000});
      const bot = liveBot(m, {aggregators: [liar]});
      await expect(bot.tick()).resolves.toBeUndefined();
      expect(bot.wallet.writeContract).not.toHaveBeenCalled();
    });
  });
});
