import "dotenv/config";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  formatUnits,
  http,
  isAddressEqual,
} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {mainnet} from "viem/chains";
import {type AggregatorAdapter, LiFiAdapter, OneInchAdapter} from "./aggregators.js";
import {Arbitrage} from "./arbitrage.js";
import {loadConfig} from "./config.js";
import {FLASHBOTS_PROTECT_RPC} from "./constants.js";
import {CurveQuoter} from "./curve.js";
import {Executor} from "./executor.js";
import {Gateway} from "./gateway.js";
import {Jobs} from "./jobs.js";
import {Monitor} from "./monitor.js";
import {SVUSD_PRODUCT} from "./products.js";
import {errorText, registerSecrets} from "./redact.js";
import {SwapRouter} from "./router.js";
import {Health, startHealthServer} from "./server.js";
import {StakingVault} from "./stakingVault.js";
import {privateSendTransport} from "./transport.js";
import {DIRECTIONS, type Opportunity} from "./types.js";

const product = SVUSD_PRODUCT;
const ONE_SHARE = 10n ** 18n;

const ts = () => new Date().toISOString().slice(11, 19);

/** Human-readable underlying amount. */
const units = (raw: bigint) => formatUnits(raw, product.underlying.decimals);

function banner(mode: string, cfg: ReturnType<typeof loadConfig>, floor: string, tip: string) {
  console.log("──────────────────────────────────────────────────────────────");
  console.log("  Vetro Arbitrage Bot");
  console.log(`  Product:     ${product.name} ↔ ${product.underlying.symbol}`);
  console.log(`  Mode:        ${mode}`);
  console.log(`  Floor:       ${floor}`);
  console.log(`  Builder tip: ${tip}`);
  console.log(
    `  Fees:        priority ${cfg.priorityFeeGwei} gwei, max = base fee + ${cfg.baseFeeHeadroomBps} bps`,
  );
  console.log(`  Slippage:    ${cfg.slippageBps} bps`);
  console.log("  Broadcast:   Flashbots Protect (private)");
  const venues = ["curve", ...buildAggregators(cfg).map((a) => a.name)];
  console.log(`  Venues:      ${venues.join(", ")}`);
  console.log(
    `  Probe sizes: ${product.probeAmounts.map(units).join(", ")} ${product.underlying.symbol}`,
  );
  console.log(
    `  Max size:    ${units(product.maxSize)} ${product.underlying.symbol} (zoom on best)`,
  );
  console.log("──────────────────────────────────────────────────────────────");
}

function fmt(o: Opportunity): string {
  const flag = o.profitable ? "✅ PROFITABLE" : "  below-gate ";
  const tag = o.refined ? " (refined)" : "";
  return (
    `${flag} ${o.direction.padEnd(12)}${tag} ${units(o.amountIn)}→${units(o.amountOut)} ${product.underlying.symbol} ` +
    `| profit ${units(o.grossProfit)} gross (${o.grossSpreadBps.toFixed(1)} bps) ` +
    `- ${units(o.tip)} tip → ${units(o.netProfit)} after gas`
  );
}

/** The keeper key is stored without a 0x prefix (see .env.example); viem needs it. */
function normalizeKey(key: string): `0x${string}` {
  return (key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`;
}

/** Aggregator adapters to quote alongside native Curve; empty unless ENABLE_AGGREGATORS. */
function buildAggregators(cfg: ReturnType<typeof loadConfig>): AggregatorAdapter[] {
  if (!cfg.enableAggregators) return [];
  const adapters: AggregatorAdapter[] = [new LiFiAdapter(cfg.lifiApiKey)];
  if (cfg.oneinchApiKey) adapters.push(new OneInchAdapter(cfg.oneinchApiKey));
  return adapters;
}

async function main() {
  const cfg = loadConfig();
  // Before any client exists: transport errors quote the endpoint, credential and all.
  registerSecrets(cfg.rpcUrl);
  const publicClient = createPublicClient({
    chain: mainnet,
    transport: http(cfg.rpcUrl),
    batch: {multicall: true},
  });
  const vault = new StakingVault(product.stakingVault, publicClient);
  const gateway = new Gateway(product.gateway, publicClient);
  const aggregators = buildAggregators(cfg);
  const router = new SwapRouter(new CurveQuoter(publicClient), aggregators, cfg.slippageBps);
  const monitor = new Monitor(cfg, product, router, vault, gateway, publicClient);

  // A contract (read-only) whenever one is configured, so the bot reads the live on-chain
  // floor as the source of truth even in dry-run. Jobs need a signer on top of that.
  let arb: Arbitrage | undefined;
  let jobs: Jobs | undefined;
  if (cfg.arbitrageAddress) {
    const account = cfg.privateKey ? privateKeyToAccount(normalizeKey(cfg.privateKey)) : undefined;
    const walletClient = account
      ? createWalletClient({
          account,
          chain: mainnet,
          // Broadcasts go only to Flashbots Protect; never the public mempool.
          transport: privateSendTransport(http(cfg.rpcUrl), http(FLASHBOTS_PROTECT_RPC)),
        })
      : undefined;
    arb = new Arbitrage(cfg.arbitrageAddress as Address, publicClient, walletClient, account);
    // A contract built for another vault looks healthy (keeper, floor) but can never trade:
    // refuse to start, in monitor-only mode too. Catches a stale ARBITRAGE_ADDRESS override.
    const arbVault = await arb.stakingVault();
    if (!isAddressEqual(arbVault, product.stakingVault))
      throw new Error(
        `ARBITRAGE_ADDRESS ${cfg.arbitrageAddress} is built for staking vault ${arbVault}, ` +
          `not ${product.name} (${product.stakingVault}); remove any stale ARBITRAGE_ADDRESS override`,
      );
    if (account) {
      const executor = new Executor(cfg, publicClient, account);
      jobs = new Jobs(cfg, product, arb, executor, monitor);
      const isKeeper = await arb.isKeeper(account.address);
      console.log(
        `  executor: ${account.address} keeper=${isKeeper} arb=${cfg.arbitrageAddress} broadcast=flashbots-protect`,
      );
      if (!isKeeper)
        console.warn("  ⚠ signer is NOT an enrolled keeper; trades will revert in simulation");
    }
  }

  const mode = jobs
    ? `${cfg.txMode.toUpperCase()}${cfg.paused ? " (PAUSED)" : ""}`
    : "DRY-RUN (monitor-only)";
  // The gate ignores the env floor whenever a contract is wired.
  let floor = `${cfg.minProfitBps} bps (env; no contract set)`;
  let tip = `${cfg.tipBps} bps of profit (env; no contract set)`;
  if (arb) {
    try {
      floor = `${Number(await arb.minProfitBps())} bps (on-chain)`;
      tip = `${Number(await arb.tipBps())} bps of profit (on-chain)`;
    } catch {
      floor = tip = "unknown (on-chain read failed; no scan until it works)";
    }
  }
  banner(mode, cfg, floor, tip);

  const health = new Health(mode, cfg.txMode, cfg.paused, cfg.healthStaleMs);
  startHealthServer(health, cfg.port);

  const tick = async (): Promise<void> => {
    try {
      const fairValue = await vault.previewRedeem(ONE_SHARE);
      console.log(
        `[${ts()}] ${product.name} fair value=${Number(formatUnits(fairValue, 18)).toFixed(4)}`,
      );

      const gasCost = await monitor.currentGasCost();
      if (gasCost === null) {
        console.log("  gas: unpriceable this tick, not trading");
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
      for (const o of opps) if (!o.refined || bestRefined.includes(o)) console.log(`  ${fmt(o)}`);

      await jobs?.execute(opps, minProfitBps, gasCost, tipBps);
    } catch (e) {
      const msg = errorText(e);
      console.error(`[${ts()}] tick error:`, msg);
      health.recordError(msg);
    }
  };

  // Serialize ticks: schedule the next only after the current resolves, so a slow tick (a live tx
  // blocks until mined) can never overlap and broadcast a duplicate trade. tickStart/tickEnd
  // stamp liveness for /status.
  const loop = async () => {
    health.tickStart();
    await tick();
    health.tickEnd();
    setTimeout(loop, cfg.pollIntervalMs);
  };
  await loop();
}

main().catch((e) => {
  console.error("fatal:", errorText(e));
  process.exit(1);
});
