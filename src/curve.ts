import {type PublicClient, parseAbi} from "viem";
import type {CurveHop} from "./products.js";

const POOL_ABI = parseAbi([
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
]);
// Some Curve NG pools use uint256 indices; we try int128 first, then uint256.
const POOL_ABI_UINT = parseAbi([
  "function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)",
]);

/**
 * Curve plain-pool quoter. Uses each pool's `get_dy(i, j, dx)` so the returned amounts INCLUDE
 * price impact, which on a thin pool decides whether an arb clears.
 */
export class CurveQuoter {
  constructor(private client: PublicClient) {}

  /** Output of `amountIn` swapped through every hop in order. */
  async quote(hops: CurveHop[], amountIn: bigint): Promise<bigint> {
    let amount = amountIn;
    for (const hop of hops) amount = await this.getDy(hop, amount);
    return amount;
  }

  private async getDy({pool, i, j}: CurveHop, dx: bigint): Promise<bigint> {
    const call = {
      address: pool,
      functionName: "get_dy",
      args: [BigInt(i), BigInt(j), dx],
    } as const;
    try {
      return await this.client.readContract({...call, abi: POOL_ABI});
    } catch {
      return await this.client.readContract({...call, abi: POOL_ABI_UINT});
    }
  }
}
