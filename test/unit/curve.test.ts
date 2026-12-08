// CurveQuoter: get_dy(i,j,dx) so quotes include price impact. It tries the int128-index ABI first
// and falls back to the uint256-index ABI (NG pools), and chains the hops.

import type {PublicClient} from "viem";
import {describe, expect, it, vi} from "vitest";
import {CurveQuoter} from "../../src/curve.js";
import {SVUSD_PRODUCT} from "../../src/products.js";

const HOPS = SVUSD_PRODUCT.buyHops;

function quoterWith(readContract: ReturnType<typeof vi.fn>) {
  return new CurveQuoter({readContract} as unknown as PublicClient);
}

describe("CurveQuoter", () => {
  it("chains the hops", async () => {
    const readContract = vi.fn().mockResolvedValueOnce(500n).mockResolvedValueOnce(480n);
    expect(await quoterWith(readContract).quote(HOPS, 1_000n)).toBe(480n);
    expect(readContract).toHaveBeenCalledTimes(2);
    expect(readContract.mock.calls[0][0]).toMatchObject({
      address: HOPS[0].pool,
      functionName: "get_dy",
      args: [0n, 1n, 1_000n],
    });
    expect(readContract.mock.calls[1][0]).toMatchObject({
      address: HOPS[1].pool,
      functionName: "get_dy",
      args: [0n, 1n, 500n],
    });
  });

  it("falls back to the uint256-index ABI when the int128 call reverts", async () => {
    const readContract = vi
      .fn()
      .mockRejectedValueOnce(new Error("no int128 get_dy"))
      .mockResolvedValueOnce(777n);
    expect(await quoterWith(readContract).quote([HOPS[0]], 1_000n)).toBe(777n);
    expect(readContract).toHaveBeenCalledTimes(2);
    expect(readContract.mock.calls[1][0].abi).not.toBe(readContract.mock.calls[0][0].abi);
  });

  it("propagates when both index ABIs revert", async () => {
    const readContract = vi.fn().mockRejectedValue(new Error("dead pool"));
    await expect(quoterWith(readContract).quote(HOPS, 1_000n)).rejects.toThrow("dead pool");
  });
});
