import type {SwapPlan} from "./router.js";

/**
 * Named after the contract functions. Buy and redeem when sVUSD trades below its value;
 * mint and sell when it trades above.
 */
export const DIRECTIONS = ["buyAndRedeem", "mintAndSell"] as const;
export type Direction = (typeof DIRECTIONS)[number];

/** One simulated atomic trade. All amounts are USDC base units. */
export interface Opportunity {
  direction: Direction;
  /** Flash loan size. */
  amountIn: bigint;
  /** USDC at the end of the trade, with price impact and fees included. */
  amountOut: bigint;
  grossProfit: bigint;
  /** Gross profit in bps of size (display only). */
  grossSpreadBps: number;
  /** Profit after gas. */
  netProfit: bigint;
  /** True when the contract would accept the trade and it pays for its gas. */
  profitable: boolean;
  /** The winning venue, to build the exact swap. */
  plan: SwapPlan;
}
