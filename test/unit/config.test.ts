// loadConfig: zod parsing/validation. Bps knobs are bounded, and live mode requires a key and an address.

import {zeroAddress} from "viem";
import {afterEach, describe, expect, it, vi} from "vitest";
import {loadConfig} from "../../src/config.js";

// Every knob loadConfig reads; neutralized to "" so ambient shell env can't skew a defaults test.
const KNOBS = [
  "PRIVATE_KEY",
  "ARBITRAGE_ADDRESS",
  "ARBITRAGE_ADDRESS_SVUSD",
  "ARBITRAGE_ADDRESS_SVETBTC",
  "PRODUCTS",
  "MIN_PROFIT_BPS",
  "TIP_BPS",
  "PRIORITY_FEE_GWEI",
  "BASE_FEE_HEADROOM_BPS",
  "GAS_UNITS",
  "MAX_GAS_PRICE_GWEI",
  "POLL_INTERVAL_MS",
  "PORT",
  "HEALTH_STALE_MS",
  "TX_MODE",
  "PAUSED",
  "SLIPPAGE_BPS",
  "ENABLE_AGGREGATORS",
  "ONEINCH_API_KEY",
  "LIFI_API_KEY",
];

const KEY = `0x${"11".repeat(32)}`;
const ARB = "0x000000000000000000000000000000000000dEaD";

function loadWith(env: Record<string, string>) {
  vi.unstubAllEnvs();
  for (const k of KNOBS) vi.stubEnv(k, "");
  vi.stubEnv("ETHEREUM_RPC_URL", "http://localhost:8545");
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return loadConfig();
}

afterEach(() => vi.unstubAllEnvs());

describe("loadConfig defaults", () => {
  it("applies safe dry-run defaults with only the RPC set", () => {
    const c = loadWith({});
    expect(c.txMode).toBe("dry-run");
    expect(c.paused).toBe(false);
    expect(c.minProfitBps).toBe(0);
    expect(c.maxGasPriceGwei).toBe(40);
    expect(c.slippageBps).toBe(50);
    expect(c.port).toBe(10_000);
    expect(c.gasUnits).toBe(1_500_000);
    expect(c.enableAggregators).toBe(false);
    expect(c.tipBps).toBe(2000);
    expect(c.priorityFeeGwei).toBe(0);
    expect(c.baseFeeHeadroomBps).toBe(2500);
  });
});

describe("loadConfig fees and tip", () => {
  it("accepts a fractional priority fee", () => {
    expect(loadWith({PRIORITY_FEE_GWEI: "0.05"}).priorityFeeGwei).toBe(0.05);
  });

  it.each([
    ["PRIORITY_FEE_GWEI", "-1"],
    ["PRIORITY_FEE_GWEI", "11"],
    ["TIP_BPS", "10001"],
    ["BASE_FEE_HEADROOM_BPS", "10001"],
  ])("rejects %s=%s", (key, value) => {
    expect(() => loadWith({[key]: value})).toThrow(key);
  });
});

describe("loadConfig health window", () => {
  it("defaults to more than the receipt timeout", () => {
    // Two products, each of which may wait out the 180 s receipt timeout in one round.
    expect(loadWith({}).healthStaleMs).toBe(420_000);
  });
});

describe("loadConfig bounded knobs", () => {
  it("caps slippage at 20% (2000 bps)", () => {
    expect(loadWith({SLIPPAGE_BPS: "2000"}).slippageBps).toBe(2000);
    expect(() => loadWith({SLIPPAGE_BPS: "2001"})).toThrow();
  });

  it("caps bps knobs at 10000", () => {
    expect(() => loadWith({MIN_PROFIT_BPS: "10001"})).toThrow();
  });
});

describe("loadConfig live-mode refinements", () => {
  it("leaves the addresses unset until the contracts are deployed", () => {
    expect(loadWith({PRIVATE_KEY: KEY}).arbitrageAddresses).toEqual({});
  });

  it("rejects TX_MODE=live without a private key", () => {
    expect(() => loadWith({TX_MODE: "live", ARBITRAGE_ADDRESS_SVUSD: ARB})).toThrow();
  });

  it("rejects TX_MODE=live without an address", () => {
    expect(() => loadWith({TX_MODE: "live", PRIVATE_KEY: KEY})).toThrow();
  });

  it("rejects TX_MODE=live with a zero-address override", () => {
    expect(() =>
      loadWith({TX_MODE: "live", PRIVATE_KEY: KEY, ARBITRAGE_ADDRESS_SVUSD: zeroAddress}),
    ).toThrow();
  });

  it("rejects TX_MODE=live when the only address is for a product not in PRODUCTS", () => {
    expect(() =>
      loadWith({
        TX_MODE: "live",
        PRIVATE_KEY: KEY,
        PRODUCTS: "svusd",
        ARBITRAGE_ADDRESS_SVETBTC: ARB,
      }),
    ).toThrow("TX_MODE");
  });

  it("rejects a malformed private key", () => {
    expect(() => loadWith({PRIVATE_KEY: "0xnothex", ARBITRAGE_ADDRESS_SVUSD: ARB})).toThrow();
  });

  it("lets ARBITRAGE_ADDRESS_<ID> override the constants default, per product", () => {
    const c = loadWith({TX_MODE: "live", PRIVATE_KEY: KEY, ARBITRAGE_ADDRESS_SVETBTC: ARB});
    expect(c.txMode).toBe("live");
    expect(c.privateKey).toBe(KEY);
    expect(c.arbitrageAddresses).toEqual({svetbtc: ARB});
  });

  it("refuses the legacy single ARBITRAGE_ADDRESS", () => {
    expect(() => loadWith({ARBITRAGE_ADDRESS: ARB})).toThrow("ARBITRAGE_ADDRESS_SVUSD");
  });
});

describe("loadConfig PRODUCTS", () => {
  it("runs every product by default", () => {
    expect(loadWith({}).products).toEqual(["svusd", "svetbtc"]);
  });

  it("keeps the given order, trims, lowercases and drops duplicates", () => {
    expect(loadWith({PRODUCTS: " svetBTC ,svusd,svusd"}).products).toEqual(["svetbtc", "svusd"]);
  });

  it("drops the addresses of products it does not run", () => {
    const c = loadWith({PRODUCTS: "svetbtc", ARBITRAGE_ADDRESS_SVUSD: ARB});
    expect(c.arbitrageAddresses).toEqual({});
  });

  it.each(["svbtc", ",", "svusd,nope"])("rejects PRODUCTS=%s", (v) => {
    expect(() => loadWith({PRODUCTS: v})).toThrow("PRODUCTS");
  });
});

describe("loadConfig PAUSED kill switch", () => {
  it("arms only on true/1; anything else leaves the bot running", () => {
    expect(loadWith({PAUSED: "true"}).paused).toBe(true);
    expect(loadWith({PAUSED: "1"}).paused).toBe(true);
    expect(loadWith({PAUSED: "false"}).paused).toBe(false);
    expect(loadWith({PAUSED: "0"}).paused).toBe(false);
    expect(loadWith({PAUSED: "yes"}).paused).toBe(false);
    expect(loadWith({}).paused).toBe(false); // unset defaults to running
  });
});

describe("loadConfig integer bounds", () => {
  it("rejects non-positive integer knobs (a 0 poll interval or bad gas cap)", () => {
    expect(() => loadWith({MAX_GAS_PRICE_GWEI: "0"})).toThrow();
    expect(() => loadWith({MAX_GAS_PRICE_GWEI: "-5"})).toThrow();
    expect(() => loadWith({POLL_INTERVAL_MS: "0"})).toThrow();
    expect(() => loadWith({PORT: "-1"})).toThrow();
  });

  it("accepts positive overrides", () => {
    const c = loadWith({MAX_GAS_PRICE_GWEI: "80", POLL_INTERVAL_MS: "5000", PORT: "3000"});
    expect(c.maxGasPriceGwei).toBe(80);
    expect(c.pollIntervalMs).toBe(5_000);
    expect(c.port).toBe(3_000);
  });
});
