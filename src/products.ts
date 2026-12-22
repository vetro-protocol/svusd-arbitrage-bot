import {type Address, parseUnits} from "viem";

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

/** Key of a product, for its env vars (`ARBITRAGE_ADDRESS_<ID>`), constants and the `PRODUCTS` list. */
export type ProductId = "svusd" | "svetbtc";

/** All that is specific to one staked token; the rest of the bot is generic. */
export interface Product {
  id: ProductId;
  name: string;
  stakingVault: Address;
  gateway: Address;
  /** The token that the bot flash-loans and takes profit in. */
  underlying: {address: Address; symbol: string; decimals: number};
  /** Curve route from the underlying to the staked token. */
  buyHops: CurveHop[];
  /** Wrapped ether, which the contract swaps the profit to before it tips the builder. */
  weth: Address;
  /** Curve route from the underlying to WETH, for the profit swap. Aggregators may beat it. */
  profitHops: CurveHop[];
  /** Chainlink price of ETH in the underlying's unit of account (8 decimals), to price gas. */
  ethPriceFeed: Address;
  /**
   * Flash loan sizes that the bot simulates each poll (underlying base units): a coarse, geometric
   * ladder that brackets the most profitable size, which the monitor then zooms in on.
   */
  probeAmounts: bigint[];
  /** Largest flash loan the search may try (underlying base units). */
  maxSize: bigint;
}

const USDC = {
  address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  symbol: "USDC",
  decimals: 6,
} as const;
const WBTC = {
  address: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
  symbol: "WBTC",
  decimals: 8,
} as const;
const CRVUSD: Address = "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E";
const SVUSD: Address = "0x476310E34D2810f7d79C43A74E4D79405bd7a925";
const SVETBTC: Address = "0x0cB9D84d4bcEc8d3D5B2d99a6F07f4605325987e";
const WETH: Address = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";

/** tricryptoUSDC: USDC/WBTC/WETH, the profit swap pool of both products. */
const TRICRYPTO_USDC: Address = "0x7F86Bf177Dd4F3494b841a37e810A34dD56c829B";

/** Underlying -> staked token. */
export function buyRoute({underlying, stakingVault, buyHops}: Product): SwapRoute {
  return {tokenIn: underlying.address, tokenOut: stakingVault, hops: buyHops};
}

/** Underlying -> WETH: the profit swap. */
export function profitRoute({underlying, weth, profitHops}: Product): SwapRoute {
  return {tokenIn: underlying.address, tokenOut: weth, hops: profitHops};
}

/** Staked token -> underlying: the buy route in reverse. */
export function sellRoute(product: Product): SwapRoute {
  const {tokenIn, tokenOut, hops} = buyRoute(product);
  const tokensIn = [tokenIn, ...hops.map((h) => h.tokenOut)];
  const reversed = hops.map((h, n) => ({...h, i: h.j, j: h.i, tokenOut: tokensIn[n]})).reverse();
  return {tokenIn: tokenOut, tokenOut: tokenIn, hops: reversed};
}

export const SVUSD_PRODUCT: Product = {
  id: "svusd",
  name: "sVUSD",
  stakingVault: SVUSD,
  gateway: "0xDaD503f8B9d42bb7af3AfC588358D30163e4416F",
  underlying: USDC,
  buyHops: [
    {
      pool: "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E", // USDC/crvUSD
      i: 0,
      j: 1,
      tokenOut: CRVUSD,
      swapType: 1,
      poolType: 1,
      nCoins: 2,
    },
    {
      pool: "0x659B7B5Dd7936BF2f2d198A87C1583049D1D91d3", // crvUSD/sVUSD, the only sVUSD venue
      i: 0,
      j: 1,
      tokenOut: SVUSD,
      swapType: 1,
      poolType: 1,
      nCoins: 2,
    },
  ],
  weth: WETH,
  profitHops: [
    {
      pool: TRICRYPTO_USDC,
      i: 0,
      j: 2,
      tokenOut: WETH,
      swapType: 1,
      poolType: 30, // tricrypto-ng
      nCoins: 3,
    },
  ],
  ethPriceFeed: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", // ETH/USD
  probeAmounts: ["1000", "2500", "5000", "10000", "25000", "50000", "100000", "250000"].map((x) =>
    parseUnits(x, USDC.decimals),
  ),
  maxSize: parseUnits("1000000", USDC.decimals),
};

export const SVETBTC_PRODUCT: Product = {
  id: "svetbtc",
  name: "svetBTC",
  stakingVault: SVETBTC,
  gateway: "0xCBA2Ffa0AC52d7871a4221a871793Eb788013faB",
  underlying: WBTC,
  buyHops: [
    {
      pool: "0x90343fc2e9449e9Cd001Be955fad9727c815ec6D", // WBTC/svetBTC, the only svetBTC venue
      i: 0,
      j: 1,
      tokenOut: SVETBTC,
      swapType: 1,
      poolType: 1,
      nCoins: 2,
    },
  ],
  weth: WETH,
  profitHops: [
    {
      pool: TRICRYPTO_USDC,
      i: 1,
      j: 2,
      tokenOut: WETH,
      swapType: 1,
      poolType: 30, // tricrypto-ng
      nCoins: 3,
    },
  ],
  ethPriceFeed: "0xAc559F25B1619171CbC396a50854A3240b6A4e99", // ETH/BTC, 8 decimals
  // The pool holds only ~0.02 BTC a side today: keep the ladder small.
  probeAmounts: ["0.0005", "0.001", "0.0025", "0.005", "0.01", "0.02"].map((x) =>
    parseUnits(x, WBTC.decimals),
  ),
  maxSize: parseUnits("0.05", WBTC.decimals),
};

/** Every product the bot knows; `PRODUCTS` selects which of them run. */
export const PRODUCTS: readonly Product[] = [SVUSD_PRODUCT, SVETBTC_PRODUCT];
export const PRODUCT_IDS = PRODUCTS.map((p) => p.id);
