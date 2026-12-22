import {
  type Address,
  type ContractFunctionArgs,
  encodeFunctionData,
  type Hex,
  parseAbi,
  zeroAddress,
} from "viem";
import {CURVE_ROUTER} from "./constants.js";
import type {SwapRoute} from "./products.js";

// The contract approves `approveTarget` and calls `target` with opaque bytes, so both
// point at the Curve router and `_receiver` is the arbitrage contract, where it measures
// the output.
export const ROUTER_ABI = parseAbi([
  "function exchange(address[11] _route, uint256[5][5] _swap_params, uint256 _amount, uint256 _min_dy, address[5] _pools, address _receiver) payable returns (uint256)",
]);

type ExchangeArgs = ContractFunctionArgs<typeof ROUTER_ABI, "payable", "exchange">;

const MAX_HOPS = 5;

/** Matches the contract's `SwapParams` (target, approveTarget, calldata, minOut). */
export interface Swap {
  target: Address;
  approveTarget: Address;
  swapCalldata: Hex;
  minAmountOut: bigint;
}

function pad<T>(items: T[], length: number, filler: T): T[] {
  return [...items, ...Array<T>(length - items.length).fill(filler)];
}

/** Encode a Curve router swap of `amountIn` through `route`. */
export function buildCurveSwap(args: {
  route: SwapRoute;
  amountIn: bigint;
  minAmountOut: bigint;
  receiver: Address;
}): Swap {
  const {amountIn, minAmountOut, receiver} = args;
  const {tokenIn, hops} = args.route;
  if (amountIn <= 0n || minAmountOut <= 0n) throw new Error("buildCurveSwap: amounts must be > 0");

  // The router takes fixed-length arrays: [tokenIn, pool, token, pool, token, …], zero-padded.
  const path = pad(
    [tokenIn, ...hops.flatMap((h) => [h.pool, h.tokenOut])],
    2 * MAX_HOPS + 1,
    zeroAddress,
  );
  const swapParams = pad(
    hops.map((h) => [h.i, h.j, h.swapType, h.poolType, h.nCoins].map(BigInt)),
    MAX_HOPS,
    Array<bigint>(5).fill(0n),
  );
  const pools = pad(
    hops.map((h) => h.pool),
    MAX_HOPS,
    zeroAddress,
  );

  const swapCalldata = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: "exchange",
    // The padding gives the exact lengths, which the array types cannot express
    args: [path, swapParams, amountIn, minAmountOut, pools, receiver] as unknown as ExchangeArgs,
  });
  return {target: CURVE_ROUTER, approveTarget: CURVE_ROUTER, swapCalldata, minAmountOut};
}
