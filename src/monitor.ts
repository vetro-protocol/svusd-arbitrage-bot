import {type Address, formatUnits, type PublicClient, parseAbi} from "viem";
import type {Config} from "./config.js";
import {ETH_USD_FEED, PROBE_AMOUNTS, USDC_ADDRESS, USDC_DECIMALS} from "./constants.js";
import {perGasWei} from "./gas.js";
import type {Gateway} from "./gateway.js";
import {errorText} from "./redact.js";
import type {SwapRouter} from "./router.js";
import {BUY_ROUTE} from "./routes.js";
import type {StakingVault} from "./stakingVault.js";
import type {Opportunity} from "./types.js";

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

/** The economic core: simulates each trade size through real on-chain quotes. */
export class Monitor {
  constructor(
    private config: Config,
    private router: SwapRouter,
    private vault: StakingVault,
    private gateway: Gateway,
    private publicClient: PublicClient,
  ) {}

  /** True if both redemptions are instant for `account`, so that the trade can be atomic. */
  async canExecute(account: Address): Promise<boolean> {
    const [vaultOk, gatewayOk] = await Promise.all([
      this.vault.canInstantRedeem(account),
      this.gateway.canInstantRedeem(account),
    ]);
    return vaultOk && gatewayOk;
  }

  /**
   * Live gas cost of a trade in USDC base units: `gasPrice * gasUnits * ETH price`. Returns
   * null when it can't be priced safely, which pauses trades. No guessed static fallback.
   */
  async currentGasCost(): Promise<bigint | null> {
    try {
      const [gasPriceWei, round] = await Promise.all([
        perGasWei(this.publicClient),
        this.publicClient.readContract({
          address: ETH_USD_FEED,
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
      const scale = 10n ** BigInt(ETH_DECIMALS + PRICE_FEED_DECIMALS - USDC_DECIMALS);
      return ceilDiv(gasCostWei * ethPrice, scale);
    } catch (e) {
      console.warn(`  gas/ETH price read failed, pausing trades: ${errorText(e)}`);
      return null;
    }
  }

  /** Simulate one size. Returns null when there is no quote. */
  async evaluate(
    amountIn: bigint,
    minProfitBps: number,
    gasCost: bigint,
  ): Promise<Opportunity | null> {
    const plan = await this.router.bestSwap(BUY_ROUTE, amountIn);
    if (!plan) return null;
    const vusd = await this.vault.previewRedeem(plan.amountOut);
    const amountOut = await this.gateway.previewRedeem(USDC_ADDRESS, vusd);

    const grossProfit = amountOut - amountIn;
    const netProfit = grossProfit - gasCost;
    // Mirror the contract's floor exactly, so that we never flag a trade it would reject.
    const contractFloor = ceilDiv(amountIn * BigInt(minProfitBps), 10_000n);

    return {
      amountIn,
      amountOut,
      grossProfit,
      grossSpreadBps: Number((grossProfit * 1_000_000n) / amountIn) / 100,
      netProfit,
      profitable: grossProfit >= contractFloor && netProfit > 0n,
      plan,
    };
  }

  /** Evaluate every probe size. Highest net profit first. */
  async scan(minProfitBps: number, gasCost: bigint): Promise<Opportunity[]> {
    const results = await Promise.all(
      PROBE_AMOUNTS.map((amountIn) =>
        this.evaluate(amountIn, minProfitBps, gasCost).catch((e) => {
          const size = formatUnits(amountIn, USDC_DECIMALS);
          console.warn(`  probe ${size}: quote failed: ${errorText(e)}`);
          return null;
        }),
      ),
    );
    return results
      .filter((o): o is Opportunity => o !== null)
      .sort((a, b) => Number(b.netProfit - a.netProfit));
  }
}
