import {formatUnits} from "viem";
import type {Arbitrage} from "./arbitrage.js";
import type {Config} from "./config.js";
import type {Jobs} from "./jobs.js";
import type {Monitor} from "./monitor.js";
import type {Product} from "./products.js";
import {errorText} from "./redact.js";
import type {Health} from "./server.js";
import type {StakingVault} from "./stakingVault.js";
import {DIRECTIONS, type Opportunity} from "./types.js";

const ONE_SHARE = 10n ** 18n;

export interface TickDeps {
  cfg: Config;
  product: Product;
  vault: StakingVault;
  monitor: Monitor;
  health: Health;
  /** The contract, read for its live floor and tip; absent when no contract is configured. */
  arb?: Arbitrage;
  /** The keeper job; absent in monitor-only mode. */
  jobs?: Jobs;
}

const ts = () => new Date().toISOString().slice(11, 19);

export function formatOpportunity(o: Opportunity, product: Product): string {
  const units = (raw: bigint) => formatUnits(raw, product.underlying.decimals);
  const flag = o.profitable ? "✅ PROFITABLE" : "  below-gate ";
  const tag = o.refined ? " (refined)" : "";
  return (
    `${flag} ${o.direction.padEnd(12)}${tag} ${units(o.amountIn)}→${units(o.amountOut)} ${product.underlying.symbol} ` +
    `| profit ${units(o.grossProfit)} gross (${o.grossSpreadBps.toFixed(1)} bps) ` +
    `- ${units(o.tip)} tip → ${units(o.netProfit)} after gas`
  );
}

/**
 * One poll: price gas, read the live floor and tip, scan, and let the job execute the best trade.
 * Never throws: an error is logged and recorded in `health`, and the loop goes on.
 */
export async function runTick({cfg, product, vault, monitor, health, arb, jobs}: TickDeps) {
  const units = (raw: bigint) => formatUnits(raw, product.underlying.decimals);
  try {
    const fairValue = await vault.previewRedeem(ONE_SHARE);
    console.log(
      `[${ts()}] ${product.name} fair value=${Number(formatUnits(fairValue, 18)).toFixed(4)}`,
    );

    const gasCost = await monitor.currentGasCost();
    if (gasCost === null) {
      console.log(`  ${product.name} gas: unpriceable this tick, not trading`);
      return;
    }
    console.log(`  gas: ~${units(gasCost)} ${product.underlying.symbol}/trade (live)`);

    const [minProfitBps, tipBps] = arb
      ? (await Promise.all([arb.minProfitBps(), arb.tipBps()])).map(Number)
      : [cfg.minProfitBps, cfg.tipBps];
    const opps = await monitor.scan(minProfitBps, gasCost, tipBps);
    if (!opps.length) console.log("  no quotable opportunities this tick");
    // Every probe, plus only the best refined size of each direction (opps is best first).
    const bestRefined = DIRECTIONS.map((d) => opps.find((o) => o.refined && o.direction === d));
    for (const o of opps)
      if (!o.refined || bestRefined.includes(o)) console.log(`  ${formatOpportunity(o, product)}`);

    await jobs?.execute(opps, minProfitBps, gasCost, tipBps);
  } catch (e) {
    const msg = `${product.name}: ${errorText(e)}`;
    console.error(`[${ts()}] tick error:`, msg);
    health.recordError(msg);
  }
}

/**
 * One round: every product's tick, strictly one after another. All products share the keeper EOA, so
 * a live trade must be mined (or time out) before the next product may send: one nonce stream.
 * `runTick` never throws, so one product's failure never skips the others.
 */
export async function runRound(
  ticks: TickDeps[],
  tick: (deps: TickDeps) => Promise<void> = runTick,
) {
  for (const deps of ticks) await tick(deps);
}
