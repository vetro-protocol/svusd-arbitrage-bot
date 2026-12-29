import type {Address} from "viem";
import type {AggregatorAdapter} from "./aggregators.js";
import {CHAIN_ID} from "./constants.js";
import type {CurveQuoter} from "./curve.js";
import type {SwapRoute} from "./products.js";
import {buildCurveSwap, type Swap} from "./swapBuilder.js";

/**
 * Best-venue swap router. Quotes a route across native Curve (trusted, on-chain
 * exact) and every enabled aggregator in parallel, and returns the plan with the most
 * output. Native Curve is always present, so an aggregator being down or unrouted
 * just drops that source; there is no single point of failure.
 */
export interface SwapPlan {
  venue: string;
  amountOut: bigint;
  /** Build the on-chain swap for this venue; `minAmountOut` is the contract-enforced floor. */
  build(minAmountOut: bigint, receiver: Address): Promise<Swap>;
}

export class SwapRouter {
  constructor(
    private curve: CurveQuoter,
    private aggregators: AggregatorAdapter[],
    private slippageBps: number,
  ) {}

  async bestSwap(route: SwapRoute, amountIn: bigint): Promise<SwapPlan | null> {
    const plans = await Promise.all([
      this.curvePlan(route, amountIn),
      ...this.aggregators.map((a) => this.aggregatorPlan(a, route, amountIn)),
    ]);
    const valid = plans.filter((p): p is SwapPlan => p !== null && p.amountOut > 0n);
    if (valid.length === 0) return null;
    return valid.reduce((a, b) => (b.amountOut > a.amountOut ? b : a));
  }

  private async curvePlan(route: SwapRoute, amountIn: bigint): Promise<SwapPlan | null> {
    try {
      const amountOut = await this.curve.quote(route.hops, amountIn);
      if (amountOut <= 0n) return null;
      return {
        venue: "curve",
        amountOut,
        build: (minAmountOut, receiver) =>
          Promise.resolve(
            buildCurveSwap({
              route,
              amountIn,
              minAmountOut,
              receiver,
            }),
          ),
      };
    } catch {
      return null;
    }
  }

  private async aggregatorPlan(
    adapter: AggregatorAdapter,
    route: SwapRoute,
    amountIn: bigint,
  ): Promise<SwapPlan | null> {
    try {
      const amountOut = await adapter.getQuote({
        srcToken: route.tokenIn,
        destToken: route.tokenOut,
        amount: amountIn,
        chainId: CHAIN_ID,
      });
      if (amountOut === null || amountOut <= 0n) return null;
      return {
        venue: adapter.name,
        amountOut,
        build: async (minAmountOut, receiver) => {
          const swap = await adapter.buildSwap({
            srcToken: route.tokenIn,
            destToken: route.tokenOut,
            amount: amountIn,
            chainId: CHAIN_ID,
            receiver,
            slippageBps: this.slippageBps,
          });
          // The bot's fresh-quote floor is authoritative; the contract enforces this minAmountOut.
          return {...swap, minAmountOut};
        },
      };
    } catch {
      return null;
    }
  }
}
