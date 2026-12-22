import {type Address, formatUnits, type PublicClient, parseAbi} from "viem";
import type {Config} from "./config.js";
import {txFees} from "./gas.js";
import type {Gateway} from "./gateway.js";
import {buyRoute, type Product, profitRoute, sellRoute} from "./products.js";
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

export function ceilDiv(a: bigint, b: bigint): bigint {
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
   * Live gas cost of a trade in underlying base units: `(baseFee + priorityFee) * gasUnits * ETH price`, what
   * the keeper actually pays (the builder's tip comes out of the profit). Returns null when it can't be priced
   * safely, which pauses trades. No guessed static fallback.
   */
  async currentGasCost(): Promise<bigint | null> {
    try {
      const [fees, round] = await Promise.all([
        txFees(this.publicClient, this.config),
        this.publicClient.readContract({
          address: this.product.ethPriceFeed,
          abi: PRICE_FEED_ABI,
          functionName: "latestRoundData",
        }),
      ]);
      const [, ethPrice, , updatedAt] = round;
      const gasPriceWei = fees.baseFee + fees.maxPriorityFeePerGas;
      if (gasPriceWei <= 0n || ethPrice <= 0n) return null;
      // Mirror the executor's broadcast cap so the two never disagree on what's actionable.
      if (fees.maxFeePerGas > BigInt(this.config.maxGasPriceGwei) * 1_000_000_000n) return null;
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
    tipBps: number,
  ): Promise<Opportunity | null> {
    const quote = await (direction === "buyAndRedeem"
      ? this.quoteBuyAndRedeem(amountIn)
      : this.quoteMintAndSell(amountIn));
    if (!quote) return null;
    const {plan, amountOut} = quote;

    const grossProfit = amountOut - amountIn;
    // The contract tips in WETH after the profit swap; its price impact on a profit-sized swap is ignored.
    const tip = grossProfit > 0n ? (grossProfit * BigInt(tipBps)) / 10_000n : 0n;
    const netProfit = grossProfit - tip - gasCost;
    // Mirror the contract's floor exactly, so that we never flag a trade it would reject.
    const contractFloor = ceilDiv(amountIn * BigInt(minProfitBps), 10_000n);

    return {
      direction,
      amountIn,
      amountOut,
      grossProfit,
      grossSpreadBps: Number((grossProfit * 1_000_000n) / amountIn) / 100,
      tip,
      netProfit,
      profitable: grossProfit >= contractFloor && netProfit > 0n,
      plan,
    };
  }

  /** Best venue to swap `amountIn` of the profit to WETH. */
  quoteProfitSwap(amountIn: bigint): Promise<SwapPlan | null> {
    return this.router.bestSwap(profitRoute(this.product), amountIn);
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

  /**
   * Evaluate every probe size in both directions, then zoom in on the most profitable size of each
   * direction where some probe pays for its tip and gas. Highest net profit first.
   */
  async scan(minProfitBps: number, gasCost: bigint, tipBps: number): Promise<Opportunity[]> {
    const evalAt: Evaluator = (direction, amountIn) =>
      this.evaluate(direction, amountIn, minProfitBps, gasCost, tipBps).catch((e) => {
        const size = formatUnits(amountIn, this.product.underlying.decimals);
        console.warn(`  probe ${direction} ${size}: quote failed: ${errorText(e)}`);
        return null;
      });

    const ladders = await Promise.all(
      DIRECTIONS.map((direction) =>
        Promise.all(
          this.product.probeAmounts.map(async (amountIn) => ({
            amountIn,
            opp: await evalAt(direction, amountIn),
          })),
        ),
      ),
    );
    const refined = await Promise.all(
      DIRECTIONS.map((direction, d) => this.refine(direction, ladders[d], evalAt)),
    );
    return [...ladders.flat().map((p) => p.opp), ...refined.flat()]
      .filter((o): o is Opportunity => o !== null)
      .sort((a, b) => Number(b.netProfit - a.netProfit));
  }

  /**
   * Profit rises with size, peaks, then falls as price impact grows. Bracket the peak by the
   * neighbours of the best probe (doubling past the top probe while profit still grows, up to
   * `maxSize`), then zoom in: each round quotes `ZOOM_POINTS` evenly spaced sizes in the bracket in
   * parallel, and the new bracket is the neighbours of the best size seen so far. Every quote goes
   * through the full router, aggregators included. Returns the opportunities it evaluated.
   *
   * Skipped unless some probe pays for its gas: a spread of a few cents would otherwise spend a
   * dozen aggregator quotes every tick on a trade that can never clear.
   */
  private async refine(
    direction: Direction,
    probes: Point[],
    evalAt: Evaluator,
  ): Promise<Opportunity[]> {
    if (!probes.some((p) => p.opp && p.opp.netProfit > 0n)) return [];
    const points = [...probes];
    const found: Opportunity[] = [];
    const quote = async (amountIn: bigint) => {
      const opp = await evalAt(direction, amountIn);
      points.push({amountIn, opp});
      if (opp) found.push({...opp, refined: true});
    };

    let bracket = peakBracket(points);
    if (!bracket) return [];

    // The best size is the largest one tried: profit may still grow above it.
    while (bracket.above === undefined && bracket.best < this.product.maxSize) {
      const next = bracket.best * 2n;
      await quote(next < this.product.maxSize ? next : this.product.maxSize);
      bracket = peakBracket(points) as Bracket;
    }

    for (let round = 0; round < ZOOM_ROUNDS; round++) {
      const {best, below, above = best} = bracket;
      const width = above - below;
      // Done once the bracket is within MIN_ZOOM_WIDTH_BPS of the best size.
      if (width * 10_000n <= best * MIN_ZOOM_WIDTH_BPS) break;
      const step = width / BigInt(ZOOM_POINTS + 1);
      const sizes = Array.from({length: ZOOM_POINTS}, (_, k) => below + step * BigInt(k + 1));
      await Promise.all(
        sizes.filter((s) => s > 0n && !points.some((p) => p.amountIn === s)).map(quote),
      );
      bracket = peakBracket(points) as Bracket;
    }
    return found;
  }
}

/** One quoted size; `opp` is null when no venue quoted it. */
interface Point {
  amountIn: bigint;
  opp: Opportunity | null;
}

type Evaluator = (direction: Direction, amountIn: bigint) => Promise<Opportunity | null>;

/** The best size so far and its neighbours: the peak lies between `below` and `above`. */
interface Bracket {
  best: bigint;
  below: bigint;
  /** Undefined when the best size is the largest one quoted. */
  above?: bigint;
}

/** Quotes per zoom round, sent in parallel. Each round shrinks the bracket to 2/(ZOOM_POINTS+1). */
const ZOOM_POINTS = 4;
/** Three rounds of four narrow the bracket to ~6% of its width: 12 extra quotes, 3 waits. */
const ZOOM_ROUNDS = 3;
/** Stop zooming once the bracket is this narrow, in bps of the best size. */
const MIN_ZOOM_WIDTH_BPS = 10n;

/** Bracket the size with the highest gross profit, or null when no size makes a gross profit. */
function peakBracket(points: Point[]): Bracket | null {
  let best: Opportunity | null = null;
  for (const {opp} of points) if (opp && (!best || opp.grossProfit > best.grossProfit)) best = opp;
  if (!best || best.grossProfit <= 0n) return null;
  const size = best.amountIn;
  const sizes = points.map((p) => p.amountIn);
  const below = sizes.filter((s) => s < size);
  const above = sizes.filter((s) => s > size);
  return {
    best: size,
    below: below.length ? below.reduce((a, b) => (b > a ? b : a)) : 0n,
    above: above.length ? above.reduce((a, b) => (b < a ? b : a)) : undefined,
  };
}
