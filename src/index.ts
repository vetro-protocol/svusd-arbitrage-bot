import "dotenv/config";
import {
  type Account,
  type Address,
  createPublicClient,
  createWalletClient,
  formatUnits,
  http,
  isAddressEqual,
  type PublicClient,
  type WalletClient,
} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {mainnet} from "viem/chains";
import {type AggregatorAdapter, LiFiAdapter, OneInchAdapter} from "./aggregators.js";
import {Arbitrage} from "./arbitrage.js";
import {type Config, loadConfig} from "./config.js";
import {FLASHBOTS_PROTECT_RPC} from "./constants.js";
import {CurveQuoter} from "./curve.js";
import {Executor} from "./executor.js";
import {Gateway} from "./gateway.js";
import {Jobs} from "./jobs.js";
import {Monitor} from "./monitor.js";
import {PRODUCTS, type Product} from "./products.js";
import {errorText, registerSecrets} from "./redact.js";
import {SwapRouter} from "./router.js";
import {Health, startHealthServer} from "./server.js";
import {StakingVault} from "./stakingVault.js";
import {runRound, type TickDeps} from "./tick.js";
import {privateSendTransport} from "./transport.js";

/** Everything one product's tick needs, except the shared config and health. */
type ProductContext = Omit<TickDeps, "cfg" | "health">;

/** Human-readable amount of a product's underlying. */
const unitsOf = (product: Product) => (raw: bigint) =>
  formatUnits(raw, product.underlying.decimals);

/** The keeper key is stored without a 0x prefix (see .env.example); viem needs it. */
function normalizeKey(key: string): `0x${string}` {
  return (key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`;
}

/** Aggregator adapters to quote alongside native Curve; empty unless ENABLE_AGGREGATORS. */
function buildAggregators(cfg: Config): AggregatorAdapter[] {
  if (!cfg.enableAggregators) return [];
  const adapters: AggregatorAdapter[] = [new LiFiAdapter(cfg.lifiApiKey)];
  if (cfg.oneinchApiKey) adapters.push(new OneInchAdapter(cfg.oneinchApiKey));
  return adapters;
}

/**
 * One product's readers, monitor and, when its contract is configured, the contract and keeper job.
 * The executor is shared: every product signs from the same keeper EOA.
 */
async function buildProductContext(
  cfg: Config,
  product: Product,
  publicClient: PublicClient,
  router: SwapRouter,
  walletClient: WalletClient | undefined,
  account: Account | undefined,
  executor: Executor | undefined,
): Promise<ProductContext> {
  const vault = new StakingVault(product.stakingVault, publicClient);
  const gateway = new Gateway(product.gateway, publicClient);
  const monitor = new Monitor(cfg, product, router, vault, gateway, publicClient);

  // A contract (read-only) whenever one is configured, so the bot reads the live on-chain
  // floor as the source of truth even in dry-run. Jobs need a signer on top of that.
  const address = cfg.arbitrageAddresses[product.id];
  if (!address) return {product, vault, monitor};

  const arb = new Arbitrage(address as Address, publicClient, walletClient, account);
  // A contract built for another vault looks healthy (keeper, floor) but can never trade:
  // refuse to start, in monitor-only mode too. Catches a stale or swapped address override.
  const arbVault = await arb.stakingVault();
  if (!isAddressEqual(arbVault, product.stakingVault))
    throw new Error(
      `ARBITRAGE_ADDRESS_${product.id.toUpperCase()} ${address} is built for staking vault ${arbVault}, ` +
        `not ${product.name} (${product.stakingVault}); fix the override or src/constants.ts`,
    );

  if (!account || !executor) return {product, vault, monitor, arb};

  const jobs = new Jobs(cfg, product, arb, executor, monitor);
  const isKeeper = await arb.isKeeper(account.address);
  console.log(
    `  ${product.name} executor: ${account.address} keeper=${isKeeper} arb=${address} broadcast=flashbots-protect`,
  );
  if (!isKeeper)
    console.warn(
      `  ⚠ signer is NOT an enrolled keeper of the ${product.name} contract; its trades will revert in simulation`,
    );
  return {product, vault, monitor, arb, jobs};
}

async function describeGate(
  cfg: Config,
  {arb}: ProductContext,
): Promise<{floor: string; tip: string}> {
  // The gate ignores the env floor whenever a contract is wired.
  if (!arb)
    return {
      floor: `${cfg.minProfitBps} bps (env; no contract set)`,
      tip: `${cfg.tipBps} bps of profit (env; no contract set)`,
    };
  try {
    return {
      floor: `${Number(await arb.minProfitBps())} bps (on-chain)`,
      tip: `${Number(await arb.tipBps())} bps of profit (on-chain)`,
    };
  } catch {
    const unknown = "unknown (on-chain read failed; no scan until it works)";
    return {floor: unknown, tip: unknown};
  }
}

function modeOf(cfg: Config, ctx: ProductContext): string {
  return ctx.jobs
    ? `${cfg.txMode.toUpperCase()}${cfg.paused ? " (PAUSED)" : ""}`
    : "DRY-RUN (monitor-only)";
}

async function banner(cfg: Config, contexts: ProductContext[]) {
  console.log("──────────────────────────────────────────────────────────────");
  console.log("  Vetro Arbitrage Bot");
  console.log(
    `  Fees:        priority ${cfg.priorityFeeGwei} gwei, max = base fee + ${cfg.baseFeeHeadroomBps} bps`,
  );
  console.log(`  Slippage:    ${cfg.slippageBps} bps`);
  console.log("  Broadcast:   Flashbots Protect (private)");
  const venues = ["curve", ...buildAggregators(cfg).map((a) => a.name)];
  console.log(`  Venues:      ${venues.join(", ")}`);
  for (const ctx of contexts) {
    const {product} = ctx;
    const units = unitsOf(product);
    const {floor, tip} = await describeGate(cfg, ctx);
    console.log("  ············································");
    console.log(`  Product:     ${product.name} ↔ ${product.underlying.symbol}`);
    console.log(`  Mode:        ${modeOf(cfg, ctx)}`);
    console.log(`  Floor:       ${floor}`);
    console.log(`  Builder tip: ${tip}`);
    console.log(
      `  Probe sizes: ${product.probeAmounts.map(units).join(", ")} ${product.underlying.symbol}`,
    );
    console.log(
      `  Max size:    ${units(product.maxSize)} ${product.underlying.symbol} (zoom on best)`,
    );
  }
  console.log("──────────────────────────────────────────────────────────────");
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
  const router = new SwapRouter(
    new CurveQuoter(publicClient),
    buildAggregators(cfg),
    cfg.slippageBps,
  );

  // One keeper EOA and one executor for every product: one nonce stream, kept serial by runRound.
  const account = cfg.privateKey ? privateKeyToAccount(normalizeKey(cfg.privateKey)) : undefined;
  const walletClient = account
    ? createWalletClient({
        account,
        chain: mainnet,
        // Broadcasts go only to Flashbots Protect; never the public mempool.
        transport: privateSendTransport(http(cfg.rpcUrl), http(FLASHBOTS_PROTECT_RPC)),
      })
    : undefined;
  const executor = account ? new Executor(cfg, publicClient, account) : undefined;

  const products = cfg.products.map((id) => {
    const product = PRODUCTS.find((p) => p.id === id);
    if (!product) throw new Error(`unknown product ${id}`);
    return product;
  });
  const contexts: ProductContext[] = [];
  for (const product of products)
    contexts.push(
      await buildProductContext(
        cfg,
        product,
        publicClient,
        router,
        walletClient,
        account,
        executor,
      ),
    );

  await banner(cfg, contexts);

  const mode = contexts.map((c) => `${c.product.name}: ${modeOf(cfg, c)}`).join(", ");
  const health = new Health(
    mode,
    cfg.txMode,
    cfg.paused,
    cfg.healthStaleMs,
    contexts.map((c) => c.product.name),
  );
  startHealthServer(health, cfg.port);

  const ticks: TickDeps[] = contexts.map((ctx) => ({...ctx, cfg, health}));

  // Serialize rounds: schedule the next only after the current resolves, so a slow tick (a live tx
  // blocks until mined) can never overlap and broadcast a duplicate trade. Within a round, products
  // tick one after another. tickStart/tickEnd stamp liveness for /status.
  const loop = async () => {
    health.tickStart();
    await runRound(ticks);
    health.tickEnd();
    setTimeout(loop, cfg.pollIntervalMs);
  };
  await loop();
}

main().catch((e) => {
  console.error("fatal:", errorText(e));
  process.exit(1);
});
