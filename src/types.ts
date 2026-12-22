import type {SwapPlan} from "./router.js";

/**
 * Named after the contract functions. Buy and redeem when the staked token trades below its value;
 * mint and sell when it trades above.
 */
export const DIRECTIONS = ["buyAndRedeem", "mintAndSell"] as const;
export type Direction = (typeof DIRECTIONS)[number];

/** One simulated atomic trade. All amounts are underlying base units. */
export interface Opportunity {
  direction: Direction;
  /** Flash loan size. */
  amountIn: bigint;
  /** Underlying at the end of the trade, with price impact and fees included. */
  amountOut: bigint;
  grossProfit: bigint;
  /** Gross profit in bps of size (display only). */
  grossSpreadBps: number;
  /** The builder's tip: `tipBps` of the gross profit, paid by the contract in ETH. */
  tip: bigint;
  /** Profit after the tip and gas. */
  netProfit: bigint;
  /** True when the contract would accept the trade and it pays for its gas. */
  profitable: boolean;
  /** The winning venue, to build the exact swap. */
  plan: SwapPlan;
  /** True for a size found by zooming in on the best probe, not a fixed probe size. */
  refined?: boolean;
}
