import {formatUnits} from "viem";
import type {Arbitrage} from "./arbitrage.js";
import type {Config} from "./config.js";
import type {Executor, TxPlan} from "./executor.js";
import type {Monitor} from "./monitor.js";
import type {Product} from "./products.js";
import {errorText} from "./redact.js";
import type {Opportunity} from "./types.js";

/** The keeper job. Stateless: it acts on this tick's quotes, and the executor owns the safety gates. */
export class Jobs {
  constructor(
    private config: Config,
    private product: Product,
    private arb: Arbitrage,
    private executor: Executor,
    private monitor: Monitor,
  ) {}

  /** Execute at most one opportunity per tick: the best one that does not fail before broadcast. */
  async execute(opps: Opportunity[], minProfitBps: number, gasCost: bigint): Promise<void> {
    for (const candidate of opps.filter((o) => o.profitable)) {
      const plan = await this.prepare(candidate, minProfitBps, gasCost).catch((e) => {
        console.warn(`  could not prepare ${candidate.direction}: ${errorText(e)}`);
        return null;
      });
      if (!plan) continue;

      const {status, hash} = await this.executor.run(plan);
      const failedBeforeBroadcast = status === "revert" && !hash;
      if (!failedBeforeBroadcast) return;
    }
  }

  private async prepare(
    {direction, amountIn}: Opportunity,
    minProfitBps: number,
    gasCost: bigint,
  ): Promise<TxPlan | null> {
    if (!(await this.monitor.canExecute(direction, this.arb.address))) {
      console.log(`  contract is not whitelisted on the vault and the Gateway; no ${direction}`);
      return null;
    }

    // The tick's quote may be stale: quote again, and bail unless it STILL clears the full gate.
    const fresh = await this.monitor.evaluate(direction, amountIn, minProfitBps, gasCost);
    if (!fresh?.profitable) return null;

    // Both floors are a tight discount of the fresh quote, so a sandwich can only push the fill
    // down to our tolerance. The contract enforces max(minProfit, minProfitBps).
    const tolerance = BigInt(10_000 - this.config.slippageBps);
    const minAmountOut = (fresh.plan.amountOut * tolerance) / 10_000n;
    const discountedProfit = (fresh.grossProfit * tolerance) / 10_000n;
    const minProfit = discountedProfit > gasCost ? discountedProfit : gasCost;

    const {address, symbol, decimals} = this.product.underlying;
    const swap = await fresh.plan.build(minAmountOut, this.arb.address);
    const tx = this.arb.execute(direction, address, amountIn, swap, minProfit);
    return {
      label: `${direction} ${formatUnits(amountIn, decimals)} ${symbol} via ${fresh.plan.venue}`,
      simulate: tx.simulate,
      send: tx.send,
    };
  }
}
