import {formatUnits} from "viem";
import type {Arbitrage} from "./arbitrage.js";
import type {Config} from "./config.js";
import type {Executor} from "./executor.js";
import type {Monitor} from "./monitor.js";
import type {Product} from "./products.js";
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

  /** Execute the best profitable opportunity, at most one per tick. */
  async execute(opps: Opportunity[], minProfitBps: number, gasCost: bigint): Promise<void> {
    const candidate = opps.find((o) => o.profitable);
    if (!candidate) return;
    if (!(await this.monitor.canExecute(candidate.direction, this.arb.address))) {
      console.log("  contract is not whitelisted on the vault and the Gateway; not executing");
      return;
    }

    // The tick's quote may be stale: quote again, and bail unless it STILL clears the full gate.
    const fresh = await this.monitor.evaluate(
      candidate.direction,
      candidate.amountIn,
      minProfitBps,
      gasCost,
    );
    if (!fresh?.profitable) return;

    // Both floors are a tight discount of the fresh quote, so a sandwich can only push the fill
    // down to our tolerance. The contract enforces max(minProfit, minProfitBps).
    const tolerance = BigInt(10_000 - this.config.slippageBps);
    const minAmountOut = (fresh.plan.amountOut * tolerance) / 10_000n;
    const minProfit = (fresh.grossProfit * tolerance) / 10_000n;

    const {address, symbol, decimals} = this.product.underlying;
    const swap = await fresh.plan.build(minAmountOut, this.arb.address);
    const tx = this.arb.execute(fresh.direction, address, fresh.amountIn, swap, minProfit);
    await this.executor.run({
      label: `${fresh.direction} ${formatUnits(fresh.amountIn, decimals)} ${symbol} via ${fresh.plan.venue}`,
      simulate: tx.simulate,
      send: tx.send,
    });
  }
}
