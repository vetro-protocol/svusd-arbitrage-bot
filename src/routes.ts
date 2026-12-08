import type {Address} from "viem";
import {CRVUSD_ADDRESS, SVUSD_ADDRESS, USDC_ADDRESS} from "./constants.js";

export interface CurveHop {
  pool: Address;
  /** Pool index of the input coin. */
  i: number;
  /** Pool index of the output coin. */
  j: number;
  tokenOut: Address;
  // Curve router `_swap_params` fields
  swapType: number;
  poolType: number;
  nCoins: number;
}

/** A DEX swap, with its native Curve path. */
export interface SwapRoute {
  tokenIn: Address;
  tokenOut: Address;
  hops: CurveHop[];
}

const USDC_CRVUSD_POOL: Address = "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E";
/** The only sVUSD venue. */
const CRVUSD_SVUSD_POOL: Address = "0x659B7B5Dd7936BF2f2d198A87C1583049D1D91d3";
const PLAIN_POOL = {swapType: 1, poolType: 1, nCoins: 2};

export const BUY_ROUTE: SwapRoute = {
  tokenIn: USDC_ADDRESS,
  tokenOut: SVUSD_ADDRESS,
  hops: [
    {pool: USDC_CRVUSD_POOL, i: 0, j: 1, tokenOut: CRVUSD_ADDRESS, ...PLAIN_POOL},
    {pool: CRVUSD_SVUSD_POOL, i: 0, j: 1, tokenOut: SVUSD_ADDRESS, ...PLAIN_POOL},
  ],
};

export const SELL_ROUTE: SwapRoute = {
  tokenIn: SVUSD_ADDRESS,
  tokenOut: USDC_ADDRESS,
  hops: [
    {pool: CRVUSD_SVUSD_POOL, i: 1, j: 0, tokenOut: CRVUSD_ADDRESS, ...PLAIN_POOL},
    {pool: USDC_CRVUSD_POOL, i: 1, j: 0, tokenOut: USDC_ADDRESS, ...PLAIN_POOL},
  ],
};
