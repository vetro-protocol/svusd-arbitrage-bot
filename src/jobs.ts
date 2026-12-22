import {formatUnits} from "viem";
import type {Arbitrage} from "./arbitrage.js";
import type {Config} from "./config.js";
import type {Executor, TxPlan} from "./executor.js";
import {ceilDiv, type Monitor} from "./monitor.js";
import type {Product} from "./products.js";
import {errorText} from "./redact.js";
import type {Direction, Opportunity} from "./types.js";

/** Most sizes tried per direction and tick before giving up until the next tick. */
const MAX_ATTEMPTS_PER_DIRECTION = 3;

/** The keeper job. Stateless: it acts on this tick's quotes, and the executor owns the safety gates. */
export class Jobs {
  constructor(
    private config: Config,
    private product: Product,
    private arb: Arbitrage,
    private executor: Executor,
    private monitor: Monitor,
  ) {}

  /**
   * Execute at most one opportunity per tick: the best one that does not fail before broadcast.
   * Tries at most MAX_ATTEMPTS_PER_DIRECTION sizes per direction: the size search leaves many
   * near-identical sizes, and each attempt pays for fresh quotes and an aggregator swap build.
   *
   * After a revert in simulation, a direction only retries sizes at most half the one that failed:
   * a size past an on-chain limit the quotes do not see fails the same way at every size near it.
   */
  async execute(
    opps: Opportunity[],
    minProfitBps: number,
    gasCost: bigint,
    tipBps: number,
  ): Promise<void> {
    const attempts = new Map<Direction, number>();
    const maxSize = new Map<Direction, bigint>();
    for (const candidate of opps.filter((o) => o.profitable)) {
      const {direction, amountIn} = candidate;
      const tried = attempts.get(direction) ?? 0;
      if (tried >= MAX_ATTEMPTS_PER_DIRECTION) continue;
      if (amountIn > (maxSize.get(direction) ?? amountIn)) continue;
      attempts.set(direction, tried + 1);

      const plan = await this.prepare(candidate, minProfitBps, gasCost, tipBps).catch((e) => {
        console.warn(`  could not prepare ${candidate.direction}: ${errorText(e)}`);
        return null;
      });
      if (!plan) continue;

      const {status, hash} = await this.executor.run(plan);
      const failedBeforeBroadcast = status === "revert" && !hash;
      if (!failedBeforeBroadcast) return;
      maxSize.set(direction, amountIn / 2n);
    }
  }

  private async prepare(
    {direction, amountIn}: Opportunity,
    minProfitBps: number,
    gasCost: bigint,
    tipBps: number,
  ): Promise<TxPlan | null> {
    if (!(await this.monitor.canExecute(direction, this.arb.address))) {
      console.log(`  contract is not whitelisted on the vault and the Gateway; no ${direction}`);
      return null;
    }

    // The tick's quote may be stale: quote again, and bail unless it STILL clears the full gate.
    const fresh = await this.monitor.evaluate(direction, amountIn, minProfitBps, gasCost, tipBps);
    if (!fresh?.profitable) return null;
    const kept = 10_000n - BigInt(tipBps);
    if (kept <= 0n) return null;

    // Both floors are a tight discount of the fresh quote, so a sandwich can only push the fill
    // down to our tolerance. The contract enforces max(minProfit, minProfitBps). After the tip, the
    // beneficiary's share must still pay for the gas.
    const tolerance = BigInt(10_000 - this.config.slippageBps);
    const minAmountOut = (fresh.plan.amountOut * tolerance) / 10_000n;
    const discountedProfit = (fresh.grossProfit * tolerance) / 10_000n;
    const gasFloor = ceilDiv(gasCost * 10_000n, kept);
    const minProfit = discountedProfit > gasFloor ? discountedProfit : gasFloor;

    // The profit swap is built for `minProfit`, which the contract guarantees is no more than the
    // realized profit; the rest of the profit goes to the beneficiary unswapped.
    const profitPlan = await this.monitor.quoteProfitSwap(minProfit);
    if (!profitPlan) {
      console.log(`  no route to swap the profit to WETH; no ${direction}`);
      return null;
    }

    const {address, symbol, decimals} = this.product.underlying;
    const [swap, profitSwap] = await Promise.all([
      fresh.plan.build(minAmountOut, this.arb.address),
      profitPlan.build((profitPlan.amountOut * tolerance) / 10_000n, this.arb.address),
    ]);
    const tx = this.arb.execute(
      direction,
      this.product.stakingVault,
      address,
      amountIn,
      swap,
      minProfit,
      profitSwap,
    );
    return {
      label:
        `${direction} ${formatUnits(amountIn, decimals)} ${symbol} via ${fresh.plan.venue}, ` +
        `profit to WETH via ${profitPlan.venue}`,
      simulate: tx.simulate,
      send: tx.send,
    };
  }
}
