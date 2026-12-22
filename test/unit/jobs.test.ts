// Jobs.execute control flow, with the collaborators mocked.

import {beforeEach, describe, expect, it, vi} from "vitest";
import type {Arbitrage} from "../../src/arbitrage.js";
import type {Executor} from "../../src/executor.js";
import {Jobs} from "../../src/jobs.js";
import type {Monitor} from "../../src/monitor.js";
import {SVUSD_PRODUCT} from "../../src/products.js";
import type {Opportunity} from "../../src/types.js";
import {ARB, makeConfig, RECEIVER} from "./helpers.js";

const SWAP = {
  target: RECEIVER,
  approveTarget: RECEIVER,
  swapCalldata: "0x",
  minAmountOut: 1n,
} as const;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

function opp(over: Partial<Opportunity> = {}): Opportunity {
  return {
    direction: "buyAndRedeem",
    amountIn: 1_000_000_000n,
    amountOut: 1_010_000_000n,
    grossProfit: 10_000_000n,
    grossSpreadBps: 100,
    netProfit: 9_000_000n,
    profitable: true,
    plan: {venue: "curve", amountOut: 960_000n, build: vi.fn().mockResolvedValue(SWAP)},
    ...over,
  };
}

function harness(opts: {fresh?: Opportunity | null; canExecute?: boolean} = {}) {
  const tx = {simulate: vi.fn(), send: vi.fn()};
  const arb = {address: ARB, execute: vi.fn().mockReturnValue(tx)};
  const executor = {run: vi.fn().mockResolvedValue({status: "simulated"})};
  const monitor = {
    canExecute: vi.fn().mockResolvedValue(opts.canExecute ?? true),
    evaluate: vi.fn().mockResolvedValue(opts.fresh === undefined ? opp() : opts.fresh),
  };
  const jobs = new Jobs(
    makeConfig({slippageBps: 50}),
    SVUSD_PRODUCT,
    arb as unknown as Arbitrage,
    executor as unknown as Executor,
    monitor as unknown as Monitor,
  );
  return {jobs, arb, executor, monitor};
}

describe("Jobs.execute", () => {
  it("quotes the best candidate again and sends it with discounted floors", async () => {
    const fresh = opp({direction: "mintAndSell"});
    const {jobs, arb, executor, monitor} = harness({fresh});
    await jobs.execute([fresh], 30, 5n);

    expect(monitor.evaluate).toHaveBeenCalledWith("mintAndSell", 1_000_000_000n, 30, 5n);
    expect(fresh.plan.build).toHaveBeenCalledWith(955_200n, ARB); // 960_000 - 50 bps
    expect(arb.execute).toHaveBeenCalledWith(
      "mintAndSell",
      SVUSD_PRODUCT.underlying.address,
      1_000_000_000n,
      SWAP,
      9_950_000n, // 10_000_000 - 50 bps
    );
    expect(executor.run).toHaveBeenCalledWith(
      expect.objectContaining({label: "mintAndSell 1000 USDC via curve"}),
    );
  });

  it("takes the first profitable candidate", async () => {
    const {jobs, monitor} = harness();
    await jobs.execute([opp({amountIn: 1n, profitable: false}), opp({amountIn: 2n})], 30, 0n);
    expect(monitor.evaluate).toHaveBeenCalledWith("buyAndRedeem", 2n, 30, 0n);
  });

  it("does nothing when no candidate is profitable", async () => {
    const {jobs, executor, monitor} = harness();
    await jobs.execute([opp({profitable: false})], 30, 0n);
    expect(monitor.canExecute).not.toHaveBeenCalled();
    expect(executor.run).not.toHaveBeenCalled();
  });

  it("does nothing when the contract is not whitelisted", async () => {
    const {jobs, executor, monitor} = harness({canExecute: false});
    await jobs.execute([opp()], 30, 0n);
    expect(monitor.canExecute).toHaveBeenCalledWith("buyAndRedeem", ARB);
    expect(executor.run).not.toHaveBeenCalled();
  });

  it.each([
    ["is no longer profitable", opp({profitable: false})],
    ["has no route", null],
  ])("bails when the fresh quote %s", async (_, fresh) => {
    const {jobs, executor} = harness({fresh});
    await jobs.execute([opp()], 30, 0n);
    expect(executor.run).not.toHaveBeenCalled();
  });

  it("never sets the profit floor below the gas cost", async () => {
    // given
    const {jobs, arb} = harness({fresh: opp({grossProfit: 10_000_000n})});

    // when
    await jobs.execute([opp()], 30, 9_990_000n);

    // then
    expect(arb.execute.mock.lastCall?.[4]).toBe(9_990_000n);
  });

  it("tries the next candidate after a revert in simulation", async () => {
    // given
    const {jobs, executor, monitor} = harness();
    executor.run.mockResolvedValueOnce({status: "revert"});

    // when
    await jobs.execute([opp({amountIn: 2n}), opp({amountIn: 1n})], 30, 0n);

    // then
    expect(monitor.evaluate.mock.calls.map((c) => c[1])).toEqual([2n, 1n]);
    expect(executor.run).toHaveBeenCalledTimes(2);
  });

  it("tries at most 3 sizes per direction", async () => {
    // given
    const {jobs, executor, monitor} = harness();
    executor.run.mockResolvedValue({status: "revert"});
    const buys = [40n, 19n, 9n, 4n, 2n].map((amountIn) => opp({amountIn}));
    const sell = opp({direction: "mintAndSell", amountIn: 6n});

    // when
    await jobs.execute([...buys, sell], 30, 0n);

    // then
    expect(monitor.evaluate.mock.calls.map((c) => c[1])).toEqual([40n, 19n, 9n, 6n]);
  });

  it("after a revert, only retries sizes at most half the one that failed", async () => {
    // given: the refined sizes cluster around the peak
    const {jobs, executor, monitor} = harness();
    executor.run.mockResolvedValueOnce({status: "revert"});
    const sizes = [35_000n, 34_000n, 30_000n, 10_000n];

    // when
    await jobs.execute(
      sizes.map((amountIn) => opp({amountIn})),
      30,
      0n,
    );

    // then
    expect(monitor.evaluate.mock.calls.map((c) => c[1])).toEqual([35_000n, 10_000n]);
  });

  it("tries the other direction when one is not whitelisted", async () => {
    // given
    const {jobs, executor, monitor} = harness();
    monitor.canExecute.mockResolvedValueOnce(false);

    // when
    await jobs.execute([opp(), opp({direction: "mintAndSell"})], 30, 0n);

    // then
    expect(executor.run).toHaveBeenCalledWith(
      expect.objectContaining({label: expect.stringContaining("mintAndSell")}),
    );
  });

  it("tries the next candidate when the fresh quote is not profitable", async () => {
    // given
    const {jobs, executor, monitor} = harness();
    monitor.evaluate.mockResolvedValueOnce(opp({profitable: false}));

    // when
    await jobs.execute([opp(), opp()], 30, 0n);

    // then
    expect(executor.run).toHaveBeenCalledTimes(1);
  });

  it("tries the next candidate when the swap build fails", async () => {
    // given
    const {jobs, executor, monitor} = harness();
    const build = vi.fn().mockRejectedValue(new Error("down"));
    monitor.evaluate.mockResolvedValueOnce(opp({plan: {venue: "lifi", amountOut: 1n, build}}));

    // when
    await jobs.execute([opp(), opp()], 30, 0n);

    // then
    expect(executor.run).toHaveBeenCalledTimes(1);
  });

  it.each([
    {status: "sent", hash: "0x1"},
    {status: "revert", hash: "0x1"},
    {status: "simulated", hash: undefined},
    {status: "skipped-paused", hash: undefined},
    {status: "skipped-gas-cap", hash: undefined},
  ])("stops after the outcome $status (hash $hash)", async (outcome) => {
    // given
    const {jobs, executor} = harness();
    executor.run.mockResolvedValue(outcome);

    // when
    await jobs.execute([opp(), opp()], 30, 0n);

    // then
    expect(executor.run).toHaveBeenCalledTimes(1);
  });

  it("stops when the executor throws, because a trade may be pending", async () => {
    // given
    const {jobs, executor} = harness();
    executor.run.mockRejectedValue(new Error("receipt timeout"));

    // when
    const result = jobs.execute([opp(), opp()], 30, 0n);

    // then
    await expect(result).rejects.toThrow("receipt timeout");
    expect(executor.run).toHaveBeenCalledTimes(1);
  });
});
