import {type Address, formatUnits, type PublicClient, parseAbi} from "viem";
import type {Config} from "./config.js";
import {perGasWei} from "./gas.js";
import type {Gateway} from "./gateway.js";
import {buyRoute, type Product, sellRoute} from "./products.js";
import {errorText} from "./redact.js";
import type {SwapPlan, SwapRouter} from "./router.js";
import type {StakingVault} from "./stakingVault.js";
import {DIRECTIONS, type Direction, type Opportunity} from "./types.js";

const PRICE_FEED_ABI = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
const PRICE_FEED_DECIMALS = 8;
const ETH_DECIMALS = 18;
/** Reject an ETH price older than this; well past the feed's ~1h heartbeat. */
const MAX_PRICE_AGE_S = 3 * 3600;

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

interface Quote {
  plan: SwapPlan;
  amountOut: bigint;
}

/**
 * Vault yield makes a deposit mint fewer shares than quoted a moment before, and the swap calldata
 * has a fixed amount. So sell 0.1 bps less than quoted, or the swap would ask for shares we lack.
 */
const UNSOLD_SHARE_DIVISOR = 100_000n;

/** The economic core: simulates each trade size, in both directions, through real on-chain quotes. */
export class Monitor {
  constructor(
    private config: Config,
    private product: Product,
    private router: SwapRouter,
    private vault: StakingVault,
    private gateway: Gateway,
    private publicClient: PublicClient,
  ) {}

  /** Minting is open to all, but redemptions are only instant for a whitelisted account. */
  async canExecute(direction: Direction, account: Address): Promise<boolean> {
    if (direction === "mintAndSell") return true;
    const [vaultOk, gatewayOk] = await Promise.all([
      this.vault.canInstantRedeem(account),
      this.gateway.canInstantRedeem(account),
    ]);
    return vaultOk && gatewayOk;
  }

  /**
   * Live gas cost of a trade in underlying base units: `gasPrice * gasUnits * ETH price`. Returns
   * null when it can't be priced safely, which pauses trades. No guessed static fallback.
   */
  async currentGasCost(): Promise<bigint | null> {
    try {
      const [gasPriceWei, round] = await Promise.all([
        perGasWei(this.publicClient),
        this.publicClient.readContract({
          address: this.product.ethPriceFeed,
          abi: PRICE_FEED_ABI,
          functionName: "latestRoundData",
        }),
      ]);
      const [, ethPrice, , updatedAt] = round;
      if (gasPriceWei <= 0n || ethPrice <= 0n) return null;
      // Mirror the executor's broadcast cap so the two never disagree on what's actionable.
      if (gasPriceWei > BigInt(this.config.maxGasPriceGwei) * 1_000_000_000n) return null;
      const ageS = Math.floor(Date.now() / 1000) - Number(updatedAt);
      if (ageS > MAX_PRICE_AGE_S) return null;

      const gasCostWei = gasPriceWei * BigInt(this.config.gasUnits);
      const scale =
        10n ** BigInt(ETH_DECIMALS + PRICE_FEED_DECIMALS - this.product.underlying.decimals);
      return ceilDiv(gasCostWei * ethPrice, scale);
    } catch (e) {
      console.warn(`  gas/ETH price read failed, pausing trades: ${errorText(e)}`);
      return null;
    }
  }

  /** Simulate one size. Returns null when there is no quote. */
  async evaluate(
    direction: Direction,
    amountIn: bigint,
    minProfitBps: number,
    gasCost: bigint,
  ): Promise<Opportunity | null> {
    const quote = await (direction === "buyAndRedeem"
      ? this.quoteBuyAndRedeem(amountIn)
      : this.quoteMintAndSell(amountIn));
    if (!quote) return null;
    const {plan, amountOut} = quote;

    const grossProfit = amountOut - amountIn;
    const netProfit = grossProfit - gasCost;
    // Mirror the contract's floor exactly, so that we never flag a trade it would reject.
    const contractFloor = ceilDiv(amountIn * BigInt(minProfitBps), 10_000n);

    return {
      direction,
      amountIn,
      amountOut,
      grossProfit,
      grossSpreadBps: Number((grossProfit * 1_000_000n) / amountIn) / 100,
      netProfit,
      profitable: grossProfit >= contractFloor && netProfit > 0n,
      plan,
    };
  }

  private async quoteBuyAndRedeem(amountIn: bigint): Promise<Quote | null> {
    const plan = await this.router.bestSwap(buyRoute(this.product), amountIn);
    if (!plan) return null;
    const pegged = await this.vault.previewRedeem(plan.amountOut);
    const amountOut = await this.gateway.previewRedeem(this.product.underlying.address, pegged);
    return {plan, amountOut};
  }

  private async quoteMintAndSell(amountIn: bigint): Promise<Quote | null> {
    const pegged = await this.gateway.previewDeposit(this.product.underlying.address, amountIn);
    const shares = await this.vault.previewDeposit(pegged);
    const sold = shares - ceilDiv(shares, UNSOLD_SHARE_DIVISOR);
    const plan = await this.router.bestSwap(sellRoute(this.product), sold);
    return plan && {plan, amountOut: plan.amountOut};
  }

  /** Evaluate every probe size in both directions. Highest net profit first. */
  async scan(minProfitBps: number, gasCost: bigint): Promise<Opportunity[]> {
    const probes = DIRECTIONS.flatMap((direction) =>
      this.product.probeAmounts.map((amountIn) => ({direction, amountIn})),
    );
    const results = await Promise.all(
      probes.map(({direction, amountIn}) =>
        this.evaluate(direction, amountIn, minProfitBps, gasCost).catch((e) => {
          const size = formatUnits(amountIn, this.product.underlying.decimals);
          console.warn(`  probe ${direction} ${size}: quote failed: ${errorText(e)}`);
          return null;
        }),
      ),
    );
    return results
      .filter((o): o is Opportunity => o !== null)
      .sort((a, b) => Number(b.netProfit - a.netProfit));
  }
}
