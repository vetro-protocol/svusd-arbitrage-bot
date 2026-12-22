// Monitor: the profit gate, in base units so it stays bit-exact with the contract. Quotes are mocked.

import {afterEach, describe, expect, it, vi} from "vitest";
import type {Config} from "../../src/config.js";
import type {Gateway} from "../../src/gateway.js";
import {Monitor} from "../../src/monitor.js";
import {
  type Product,
  profitRoute,
  SVETBTC_PRODUCT,
  SVUSD_PRODUCT,
  sellRoute,
} from "../../src/products.js";
import type {SwapRouter} from "../../src/router.js";
import type {StakingVault} from "../../src/stakingVault.js";
import type {Opportunity} from "../../src/types.js";
import {ARB, fakePublicClient, makeConfig} from "./helpers.js";

const USDC = 10n ** 6n;
const GWEI = 10n ** 9n;

afterEach(() => vi.restoreAllMocks());

function monitorWith(
  opts: {
    hasRoute?: boolean;
    amountOut?: bigint;
    vaultInstant?: boolean;
    gatewayInstant?: boolean;
    config?: Partial<Config>;
    product?: Product;
    client?: ReturnType<typeof fakePublicClient>;
  } = {},
) {
  const plan = {venue: "curve", amountOut: 960n, build: vi.fn()};
  const router = {bestSwap: vi.fn().mockResolvedValue(opts.hasRoute === false ? null : plan)};
  const vault = {
    previewDeposit: vi.fn().mockResolvedValue(960_000_000n),
    previewRedeem: vi.fn().mockResolvedValue(1_000n),
    canInstantRedeem: vi.fn().mockResolvedValue(opts.vaultInstant ?? true),
  };
  const gateway = {
    previewDeposit: vi.fn().mockResolvedValue(1_000_000_000n),
    previewRedeem: vi.fn().mockResolvedValue(opts.amountOut ?? 0n),
    canInstantRedeem: vi.fn().mockResolvedValue(opts.gatewayInstant ?? true),
  };
  const monitor = new Monitor(
    makeConfig(opts.config),
    opts.product ?? SVUSD_PRODUCT,
    router as unknown as SwapRouter,
    vault as unknown as StakingVault,
    gateway as unknown as Gateway,
    opts.client ?? fakePublicClient(),
  );
  return {monitor, router, vault, gateway};
}

async function evaluate(amountOut: bigint, minProfitBps: number, gasCost: bigint, tipBps = 0) {
  const {monitor} = monitorWith({amountOut});
  return (await monitor.evaluate(
    "buyAndRedeem",
    1_000n * USDC,
    minProfitBps,
    gasCost,
    tipBps,
  )) as Opportunity;
}

describe("Monitor.canExecute", () => {
  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
  ])("vault=%s gateway=%s -> %s", async (vaultInstant, gatewayInstant, want) => {
    const {monitor} = monitorWith({vaultInstant, gatewayInstant});
    expect(await monitor.canExecute("buyAndRedeem", ARB)).toBe(want);
  });
});

describe("Monitor.canExecute mintAndSell", () => {
  it("needs no whitelist", async () => {
    const {monitor} = monitorWith({vaultInstant: false, gatewayInstant: false});
    expect(await monitor.canExecute("mintAndSell", ARB)).toBe(true);
  });
});

describe("Monitor.evaluate mintAndSell", () => {
  it("chains the Gateway, vault and swap quotes, and sells 0.1 bps fewer shares", async () => {
    const {monitor, router, vault, gateway} = monitorWith();
    const o = await monitor.evaluate("mintAndSell", 900n, 30, 1n, 0);

    expect(gateway.previewDeposit).toHaveBeenCalledWith(SVUSD_PRODUCT.underlying.address, 900n);
    expect(vault.previewDeposit).toHaveBeenCalledWith(1_000_000_000n);
    expect(router.bestSwap).toHaveBeenCalledWith(sellRoute(SVUSD_PRODUCT), 959_990_400n);
    expect(o).toMatchObject({direction: "mintAndSell", amountOut: 960n, grossProfit: 60n});
    expect(o?.netProfit).toBe(59n);
    expect(o?.profitable).toBe(true);
  });

  it("returns null when no venue quotes the size", async () => {
    const {monitor} = monitorWith({hasRoute: false});
    expect(await monitor.evaluate("mintAndSell", 900n, 30, 0n, 0)).toBeNull();
  });
});

describe("Monitor.evaluate", () => {
  it("returns null when no venue quotes the size", async () => {
    const {monitor} = monitorWith({hasRoute: false});
    expect(await monitor.evaluate("buyAndRedeem", 1_000n * USDC, 30, 0n, 0)).toBeNull();
  });

  it("chains the swap, vault and Gateway quotes", async () => {
    const {monitor, vault, gateway} = monitorWith({amountOut: 1_020n * USDC});
    await monitor.evaluate("buyAndRedeem", 1_000n * USDC, 30, 0n, 0);
    expect(vault.previewRedeem).toHaveBeenCalledWith(960n);
    expect(gateway.previewRedeem).toHaveBeenCalledWith(SVUSD_PRODUCT.underlying.address, 1_000n);
  });

  it("computes gross and net profit", async () => {
    const o = await evaluate(1_020n * USDC, 30, 1n * USDC);
    expect(o.grossProfit).toBe(20n * USDC);
    expect(o.grossSpreadBps).toBe(200);
    expect(o.netProfit).toBe(19n * USDC);
    expect(o.profitable).toBe(true);
  });

  it("accepts a gross profit exactly at the contract floor", async () => {
    expect((await evaluate(1_003n * USDC, 30, 0n)).profitable).toBe(true);
    expect((await evaluate(1_003n * USDC - 1n, 30, 0n)).profitable).toBe(false);
  });

  it("rounds the floor up, as the contract does", async () => {
    // 3333 * 7 bps = 2.3331, so the floor is 3
    const atFloor = monitorWith({amountOut: 3_336n}).monitor;
    expect((await atFloor.evaluate("buyAndRedeem", 3_333n, 7, 0n, 0))?.profitable).toBe(true);
    const belowFloor = monitorWith({amountOut: 3_335n}).monitor;
    expect((await belowFloor.evaluate("buyAndRedeem", 3_333n, 7, 0n, 0))?.profitable).toBe(false);
  });

  it("is not profitable unless it more than pays for gas", async () => {
    expect((await evaluate(1_010n * USDC, 30, 10n * USDC)).profitable).toBe(false);
    expect((await evaluate(1_010n * USDC, 30, 10n * USDC - 1n)).profitable).toBe(true);
  });

  it("takes the builder's tip out of the net profit", async () => {
    const o = await evaluate(1_020n * USDC, 30, 1n * USDC, 2_000);
    expect(o.tip).toBe(4n * USDC);
    expect(o.netProfit).toBe(15n * USDC);
    expect(o.profitable).toBe(true);
  });

  it("is not profitable when the tip and gas take the whole profit", async () => {
    expect((await evaluate(1_010n * USDC, 30, 5n * USDC, 5_000)).profitable).toBe(false);
    expect((await evaluate(1_010n * USDC, 30, 5n * USDC - 1n, 5_000)).profitable).toBe(true);
  });

  it("tips nothing on a loss", async () => {
    expect((await evaluate(990n * USDC, 0, 0n, 2_000)).tip).toBe(0n);
  });

  it("reports a loss", async () => {
    const o = await evaluate(990n * USDC, 0, 0n);
    expect(o.grossProfit).toBe(-10n * USDC);
    expect(o.profitable).toBe(false);
  });
});

describe("Monitor.currentGasCost", () => {
  const now = () => BigInt(Math.floor(Date.now() / 1000));

  function gasCost(opts: {
    gasPrice?: bigint;
    ethPrice?: bigint;
    updatedAt?: bigint;
    product?: Product;
  }) {
    const round = [1n, opts.ethPrice ?? 2_000n * 10n ** 8n, 0n, opts.updatedAt ?? now(), 1n];
    const client = fakePublicClient({
      getBlock: vi.fn().mockResolvedValue({baseFeePerGas: opts.gasPrice ?? GWEI}),
      readContract: vi.fn().mockResolvedValue(round),
    });
    const config = {gasUnits: 1_000_000};
    return monitorWith({client, config, product: opts.product}).monitor.currentGasCost();
  }

  it("prices gas in a 6-decimal underlying", async () => {
    // 1 gwei * 1M units = 0.001 ETH; at 2000 USD/ETH that is 2 USDC
    expect(await gasCost({})).toBe(2n * USDC);
  });

  it("prices gas in an 8-decimal underlying", async () => {
    // 0.001 ETH at 0.03 BTC/ETH is 0.00003 BTC
    expect(await gasCost({ethPrice: 3_000_000n, product: SVETBTC_PRODUCT})).toBe(3_000n);
  });

  it("prices the base fee, not the max fee", async () => {
    // 32 gwei is at the cap with headroom, and the keeper pays 32 gwei: 64 USDC
    expect(await gasCost({gasPrice: 32n * GWEI})).toBe(64n * USDC);
  });

  it("rounds up", async () => {
    expect(await gasCost({gasPrice: 1n})).toBe(1n);
  });

  it.each([
    ["the ETH price is not positive", {ethPrice: 0n}],
    ["the gas price is not positive", {gasPrice: 0n}],
    ["the ETH price is stale", {updatedAt: now() - 4n * 3600n}],
    // 33 gwei base fee + 25% headroom is a max fee above the 40 gwei cap
    ["the max fee is above the broadcast cap", {gasPrice: 33n * GWEI}],
  ])("returns null when %s", async (_, opts) => {
    expect(await gasCost(opts)).toBeNull();
  });

  it("returns null when a read throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = fakePublicClient({
      getBlock: vi.fn().mockRejectedValue(new Error("rpc down")),
    });
    expect(await monitorWith({client}).monitor.currentGasCost()).toBeNull();
  });
});

describe("Monitor.quoteProfitSwap", () => {
  it("quotes the underlying to WETH", async () => {
    const {monitor, router} = monitorWith();
    await monitor.quoteProfitSwap(5n * USDC);
    expect(router.bestSwap).toHaveBeenCalledWith(profitRoute(SVUSD_PRODUCT), 5n * USDC);
    expect(profitRoute(SVUSD_PRODUCT)).toMatchObject({
      tokenIn: SVUSD_PRODUCT.underlying.address,
      tokenOut: SVUSD_PRODUCT.weth,
    });
  });
});

describe("Monitor.scan", () => {
  it("probes both directions, drops failed probes and sorts by net profit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const product = {...SVUSD_PRODUCT, probeAmounts: [1n, 2n, 3n]};
    const {monitor} = monitorWith({product});
    vi.spyOn(monitor, "evaluate").mockImplementation(async (direction, amountIn) => {
      if (amountIn === 2n) return null;
      if (amountIn === 3n) throw new Error("quote failed");
      const netProfit = direction === "mintAndSell" ? 5n : 4n;
      return {direction, amountIn, netProfit, grossProfit: 0n} as Opportunity;
    });
    const out = await monitor.scan(30, 0n, 0);
    expect(out.map((o) => [o.direction, o.amountIn])).toEqual([
      ["mintAndSell", 1n],
      ["buyAndRedeem", 1n],
    ]);
  });
});

describe("Monitor.scan refinement", () => {
  // A concave toy curve peaking at 35k USDC with $87.5 of gross profit, as on 5 Dec.
  const PEAK = 35_000n * USDC;
  const PEAK_PROFIT = 87_500_000n;
  const toy = (x: bigint) => x / 200n - (x * x) / 14_000_000_000_000n;

  function scanWith(profit: (x: bigint) => bigint, product: Product = SVUSD_PRODUCT) {
    const {monitor} = monitorWith({product});
    const evaluate = vi
      .spyOn(monitor, "evaluate")
      .mockImplementation(async (direction, amountIn) => {
        // Only buyAndRedeem is in profit, as when the staked token trades below its value.
        const grossProfit = direction === "buyAndRedeem" ? profit(amountIn) : -amountIn / 100n;
        return {direction, amountIn, grossProfit, netProfit: grossProfit} as Opportunity;
      });
    return {opps: monitor.scan(30, 0n, 0), evaluate};
  }

  it("zooms in on the peak between the probes", async () => {
    const {opps, evaluate} = scanWith(toy);
    const [best] = await opps;
    expect(best.refined).toBe(true);
    expect(best.grossProfit * 1_000n).toBeGreaterThanOrEqual(PEAK_PROFIT * 999n);
    const off = best.amountIn > PEAK ? best.amountIn - PEAK : PEAK - best.amountIn;
    expect(off * 100n).toBeLessThan(PEAK);
    // 16 probes plus at most 3 rounds of 4, only in the profitable direction
    expect(evaluate.mock.calls.length).toBeLessThanOrEqual(16 + 12);
  });

  it("doubles past the top probe while profit still grows", async () => {
    const product = {...SVUSD_PRODUCT, probeAmounts: [1_000n, 2_000n, 5_000n].map((x) => x * USDC)};
    const [best] = await scanWith(toy, product).opps;
    expect(best.grossProfit * 100n).toBeGreaterThanOrEqual(PEAK_PROFIT * 99n);
  });

  it("never quotes above maxSize", async () => {
    const product = {...SVUSD_PRODUCT, maxSize: 300_000n * USDC};
    const {opps, evaluate} = scanWith((x) => x / 1_000n, product);
    const [best] = await opps;
    expect(best.amountIn).toBe(product.maxSize);
    const sizes = evaluate.mock.calls.map(([, amountIn]) => amountIn);
    expect(sizes.every((s) => s <= product.maxSize)).toBe(true);
  });

  it("does not refine when no probe pays for its gas", async () => {
    const {monitor} = monitorWith();
    const evaluate = vi
      .spyOn(monitor, "evaluate")
      .mockImplementation(async (direction, amountIn) => {
        // A few cents of gross profit at every size, against a $5 gas cost.
        return {
          direction,
          amountIn,
          grossProfit: 10_000n,
          netProfit: 10_000n - 5n * USDC,
        } as Opportunity;
      });
    const opps = await monitor.scan(30, 5n * USDC, 0);
    expect(opps.some((o) => o.refined)).toBe(false);
    expect(evaluate).toHaveBeenCalledTimes(2 * SVUSD_PRODUCT.probeAmounts.length);
  });

  it("does not refine when no size makes a gross profit", async () => {
    const {opps, evaluate} = scanWith((x) => -x / 100n);
    expect((await opps).some((o) => o.refined)).toBe(false);
    expect(evaluate).toHaveBeenCalledTimes(2 * SVUSD_PRODUCT.probeAmounts.length);
  });
});
