import type {Address, PublicClient} from "viem";
import {vi} from "vitest";
import type {Config} from "../../src/config.js";
import {type Product, SVUSD_PRODUCT} from "../../src/products.js";

// Explicit valid 20-byte addresses (kept simple so intent reads at the call site).
export const ARB = "0x000000000000000000000000000000000000dEaD" as Address;
export const KEEPER = "0x0000000000000000000000000000000000000001" as Address;
export const BENEFICIARY = "0x0000000000000000000000000000000000000002" as Address;
export const RECEIVER = "0x000000000000000000000000000000000000bEEF" as Address;

/** A BTC-like product: same shape as sVUSD, but with 8 decimals. */
export const BTC_PRODUCT: Product = {
  ...SVUSD_PRODUCT,
  name: "svetBTC",
  underlying: {
    address: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
    symbol: "WBTC",
    decimals: 8,
  },
};

/** A complete, valid Config in safe dry-run defaults; override only what a test cares about. */
export function makeConfig(over: Partial<Config> = {}): Config {
  return {
    rpcUrl: "http://localhost:8545",
    txMode: "dry-run",
    paused: false,
    privateKey: undefined,
    arbitrageAddress: undefined,
    slippageBps: 50,
    minProfitBps: 0,
    tipBps: 0,
    gasUnits: 1_000_000,
    maxGasPriceGwei: 40,
    priorityFeeGwei: 0,
    baseFeeHeadroomBps: 2_500,
    pollIntervalMs: 15_000,
    enableAggregators: false,
    oneinchApiKey: undefined,
    lifiApiKey: undefined,
    port: 10_000,
    healthStaleMs: 120_000,
    ...over,
  };
}

/**
 * A viem PublicClient stubbed to only the methods the code under test calls. Each is a
 * `vi.fn()` the test configures with `mockResolvedValue` / `mockRejectedValue`; unlisted
 * methods stay undefined so an unexpected call fails loudly rather than silently passing.
 */
export function fakePublicClient(
  over: Partial<Record<keyof PublicClient, unknown>> = {},
): PublicClient {
  return {
    readContract: vi.fn(),
    simulateContract: vi.fn(),
    getBlock: vi.fn(),
    waitForTransactionReceipt: vi.fn(),
    writeContract: vi.fn(),
    ...over,
  } as unknown as PublicClient;
}
