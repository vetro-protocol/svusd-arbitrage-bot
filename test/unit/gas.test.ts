// txFees: the keeper pays the base fee plus an optional priority fee; the max fee adds headroom over the base fee.

import {describe, expect, it, vi} from "vitest";
import {txFees} from "../../src/gas.js";
import {fakePublicClient} from "./helpers.js";

const GWEI = 10n ** 9n;

function feesWith(
  baseFeePerGas: bigint | null,
  priorityFeeGwei: number,
  baseFeeHeadroomBps = 2_500,
) {
  const client = fakePublicClient({getBlock: vi.fn().mockResolvedValue({baseFeePerGas})});
  return txFees(client, {priorityFeeGwei, baseFeeHeadroomBps});
}

describe("txFees", () => {
  it("parses a tiny priority fee that stringifies in exponent form", async () => {
    expect((await feesWith(10n * GWEI, 1e-7)).maxPriorityFeePerGas).toBe(100n);
  });

  it("parses a fractional priority fee exactly", async () => {
    expect((await feesWith(10n * GWEI, 0.05)).maxPriorityFeePerGas).toBe(50_000_000n);
  });

  it("sets the max fee to base fee plus headroom plus priority fee", async () => {
    // 10 gwei + 25% + 1 gwei
    expect(await feesWith(10n * GWEI, 1)).toEqual({
      baseFee: 10n * GWEI,
      maxFeePerGas: 13_500_000_000n,
      maxPriorityFeePerGas: GWEI,
    });
  });

  it("throws when the block has no base fee", async () => {
    await expect(feesWith(null, 0)).rejects.toThrow("no base fee");
  });
});
