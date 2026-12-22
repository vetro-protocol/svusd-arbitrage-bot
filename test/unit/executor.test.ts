// Executor.run: the choke point every state-changing call passes through. Order is PAUSED ->
// gas cap -> simulate -> (live) broadcast, and a mined revert is still a revert.

import type {Account} from "viem";
import {beforeEach, describe, expect, it, vi} from "vitest";
import type {Config} from "../../src/config.js";
import {Executor, type TxPlan} from "../../src/executor.js";
import {fakePublicClient, KEEPER, makeConfig} from "./helpers.js";

const GWEI = 10n ** 9n;

function txPlan(over: Partial<TxPlan> = {}): TxPlan {
  return {
    label: "arb",
    simulate: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue("0xhash"),
    ...over,
  };
}

const baseFee = (fee: bigint) => ({getBlock: vi.fn().mockResolvedValue({baseFeePerGas: fee})});

/** Executor with a low (1 gwei) base fee so the gas cap passes unless a test raises it. */
function execWith(config: Partial<Config>, account?: Account, clientOver = {}) {
  const client = fakePublicClient({
    ...baseFee(1n * GWEI),
    waitForTransactionReceipt: vi.fn().mockResolvedValue({status: "success", blockNumber: 123n}),
    ...clientOver,
  });
  return {exec: new Executor(makeConfig(config), client, account), client};
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("Executor.run gates", () => {
  it("PAUSED short-circuits before any chain read", async () => {
    const {exec, client} = execWith({paused: true});
    const plan = txPlan();
    expect(await exec.run(plan)).toEqual({status: "skipped-paused"});
    expect(plan.simulate).not.toHaveBeenCalled();
    expect(client.getBlock).not.toHaveBeenCalled();
  });

  it("skips when the max fee is over the cap, without simulating or sending", async () => {
    const {exec} = execWith({maxGasPriceGwei: 40}, undefined, baseFee(50n * GWEI));
    const plan = txPlan();
    expect((await exec.run(plan)).status).toBe("skipped-gas-cap");
    expect(plan.simulate).not.toHaveBeenCalled();
    expect(plan.send).not.toHaveBeenCalled();
  });

  it("passes the gas cap at exact equality", async () => {
    // 32 gwei base fee + 25% headroom is exactly 40 gwei
    const {exec} = execWith({maxGasPriceGwei: 40}, undefined, baseFee(32n * GWEI));
    const out = await exec.run(txPlan());
    expect(out.status).toBe("simulated"); // strict >, so equal is allowed through
  });

  it("counts the priority fee against the cap", async () => {
    const {exec} = execWith(
      {maxGasPriceGwei: 40, priorityFeeGwei: 1},
      undefined,
      baseFee(32n * GWEI),
    );
    expect((await exec.run(txPlan())).status).toBe("skipped-gas-cap");
  });

  it("simulates and sends with zero priority fee and a max fee of base fee plus headroom", async () => {
    const {exec} = execWith({txMode: "live"}, {address: KEEPER} as Account, baseFee(10n * GWEI));
    const plan = txPlan();
    await exec.run(plan);
    const fees = {baseFee: 10n * GWEI, maxFeePerGas: 12_500_000_000n, maxPriorityFeePerGas: 0n};
    expect(plan.simulate).toHaveBeenCalledWith(fees);
    expect(plan.send).toHaveBeenCalledWith(fees);
  });

  it("never broadcasts a call that reverts in simulation", async () => {
    const {exec} = execWith({txMode: "live"}, {address: KEEPER} as Account);
    const plan = txPlan({
      simulate: vi.fn().mockRejectedValue(new Error("revert: InsufficientProfit\ntrace...")),
    });
    const out = await exec.run(plan);
    expect(out.status).toBe("revert");
    expect(out.detail).toBe("revert: InsufficientProfit"); // first line only
    expect(plan.send).not.toHaveBeenCalled();
  });

  it("simulates only (no broadcast) in dry-run", async () => {
    const {exec} = execWith({txMode: "dry-run"});
    const plan = txPlan();
    expect((await exec.run(plan)).status).toBe("simulated");
    expect(plan.send).not.toHaveBeenCalled();
  });

  it("simulates only when live but no account is configured", async () => {
    const {exec} = execWith({txMode: "live"}, undefined);
    const plan = txPlan();
    expect((await exec.run(plan)).status).toBe("simulated");
    expect(plan.send).not.toHaveBeenCalled();
  });

  it("broadcasts and reports sent when live with an account and the tx succeeds", async () => {
    const {exec} = execWith({txMode: "live"}, {address: KEEPER} as Account);
    const plan = txPlan();
    const out = await exec.run(plan);
    expect(plan.send).toHaveBeenCalled();
    expect(out).toEqual({status: "sent", hash: "0xhash"});
  });

  it("reports revert when the tx mines with a failed status", async () => {
    const {exec} = execWith({txMode: "live"}, {address: KEEPER} as Account, {
      waitForTransactionReceipt: vi.fn().mockResolvedValue({status: "reverted", blockNumber: 999n}),
    });
    const out = await exec.run(txPlan());
    expect(out.status).toBe("revert");
    expect(out.hash).toBe("0xhash");
    expect(out.detail).toContain("999");
  });
});
