// Stress scenarios for the live bot on an anvil mainnet fork: peg deviations, gas stress, adversarial
// moves and infrastructure faults, on the real pools, vault, Gateway and contract.
//
// Each scenario starts from the same snapshot and must leave the bot safe: every keeper tx succeeds
// (unless the scenario forces a revert), the beneficiary never loses, the contract ends empty, no
// trade exceeds maxSize, and no tick tries more than 3 sizes per direction. A table sums up the run.
//
// Run via `npm run stress` (scripts/fork.sh boots anvil and sets ANVIL_RPC). Needs ETHEREUM_RPC_URL.

import {
  type Address,
  decodeFunctionData,
  formatEther,
  formatGwei,
  http,
  parseAbi,
  parseEther,
  parseGwei,
  type PublicClient,
  type Transport,
} from "viem";
import {Arbitrage} from "../src/arbitrage.js";
import type {Config} from "../src/config.js";
import {CurveQuoter} from "../src/curve.js";
import {type ExecOutcome, Executor, type TxPlan} from "../src/executor.js";
import {Gateway} from "../src/gateway.js";
import {Jobs} from "../src/jobs.js";
import {Monitor} from "../src/monitor.js";
import {errorText} from "../src/redact.js";
import {SwapRouter} from "../src/router.js";
import {Health} from "../src/server.js";
import {StakingVault} from "../src/stakingVault.js";
import {runTick} from "../src/tick.js";
import {DIRECTIONS, type Direction, type Opportunity} from "../src/types.js";
import {
  BUILDER,
  check,
  contractIsEmpty,
  deploy,
  failures,
  keeper,
  keeperWallet,
  MIN_PROFIT_BPS,
  makeConfig,
  makePublicClient,
  ownerWallet,
  type Payout,
  payoutState,
  poolBalances,
  preparePush,
  product,
  publicClient,
  push,
  RPC,
  type Side,
  section,
  TIP_BPS,
  testClient,
  whitelist,
} from "./fork.mjs";

// ── tunables ─────────────────────────────────────────────────────────────────

/** A push this small should stay inside the profit floor. */
const SMALL_PUSH = parseEther("50");
/** A push that opens a clear, tradeable spread (the rehearsal's size). */
const MEDIUM_PUSH = parseEther("5000");
/** An extreme push: the sVUSD pool holds only ~10k in all, so this nearly drains one side. */
const EXTREME_PUSH = MEDIUM_PUSH * 4n;
const MAX_ATTEMPTS_PER_DIRECTION = 3;
const MIN_BPS = Number(MIN_PROFIT_BPS);
const TIP = Number(TIP_BPS);

const ARB_ABI = parseAbi([
  "struct SwapParams { address target; address approveTarget; bytes swapCalldata; uint256 minAmountOut; }",
  "function buyAndRedeem(address underlying, uint256 amount, SwapParams buy, uint256 minProfit, SwapParams profitSwap) returns (uint256 profit)",
  "function mintAndSell(address underlying, uint256 amount, SwapParams sell, uint256 minProfit, SwapParams profitSwap) returns (uint256 profit)",
]);

const directionOf = (side: Side): Direction => (side === "above" ? "mintAndSell" : "buyAndRedeem");
const opposite = (side: Side): Side => (side === "above" ? "below" : "above");

// ── bot wiring ───────────────────────────────────────────────────────────────

/** An Executor that records each outcome, to count the attempts of a tick. */
class RecordingExecutor extends Executor {
  runs: (ExecOutcome & {label: string})[] = [];
  override async run(plan: TxPlan): Promise<ExecOutcome> {
    const out = await super.run(plan);
    this.runs.push({label: plan.label, ...out});
    return out;
  }
}

function checkAttempts(runs: {label: string}[]) {
  for (const d of DIRECTIONS) {
    const n = runs.filter((r) => r.label.startsWith(d)).length;
    if (n > MAX_ATTEMPTS_PER_DIRECTION) check(`at most ${MAX_ATTEMPTS_PER_DIRECTION} ${d} attempts`, false, `${n}`);
  }
}

/** The whole live bot, wired as src/index.ts wires it, over `client`. */
function makeBot(arbAddress: Address, over: Partial<Config> = {}, client: PublicClient = publicClient) {
  const cfg = makeConfig({arbitrageAddresses: {[product.id]: arbAddress}, ...over});
  const vault = new StakingVault(product.stakingVault, client);
  const gateway = new Gateway(product.gateway, client);
  const router = new SwapRouter(new CurveQuoter(client), [], cfg.slippageBps);
  const monitor = new Monitor(cfg, product, router, vault, gateway, client);
  const arb = new Arbitrage(arbAddress, client, keeperWallet, keeper);
  const executor = new RecordingExecutor(cfg, client, keeper);
  const jobs = new Jobs(cfg, product, arb, executor, monitor);
  const health = new Health("STRESS", cfg.txMode, cfg.paused, 300_000);

  return {
    monitor,
    executor,
    health,
    async tick() {
      executor.runs = [];
      await runTick({cfg, product, vault, monitor, health, arb, jobs});
      checkAttempts(executor.runs);
    },
    /** The first half of a tick: price gas and scan. */
    async scan(): Promise<{gasCost: bigint | null; opps: Opportunity[]}> {
      const gasCost = await monitor.currentGasCost();
      return {gasCost, opps: gasCost === null ? [] : await monitor.scan(MIN_BPS, gasCost, TIP)};
    },
    /** The second half: execute a scan, perhaps after the chain moved. */
    async execute({gasCost, opps}: {gasCost: bigint | null; opps: Opportunity[]}) {
      executor.runs = [];
      await jobs.execute(opps, MIN_BPS, gasCost ?? 0n, TIP);
      checkAttempts(executor.runs);
    },
  };
}

// ── chain helpers ────────────────────────────────────────────────────────────

const keeperNonce = () => publicClient.getTransactionCount({address: keeper.address});

/** Make the latest block carry `baseFee`, which is what the bot prices gas from. */
async function setBaseFee(baseFee: bigint) {
  await testClient.setNextBlockBaseFeePerGas({baseFeePerGas: baseFee});
  await testClient.mine({blocks: 1});
}

async function latestBaseFee(): Promise<bigint> {
  return (await publicClient.getBlock()).baseFeePerGas ?? 0n;
}


interface KeeperTx {
  direction: Direction;
  amount: bigint;
  status: "success" | "reverted";
  gasUsed: bigint;
}

/** Every keeper tx mined after `fromBlock`. */
async function keeperTxs(fromBlock: bigint): Promise<KeeperTx[]> {
  const latest = await publicClient.getBlockNumber();
  const txs: KeeperTx[] = [];
  for (let n = fromBlock + 1n; n <= latest; n++) {
    const block = await publicClient.getBlock({blockNumber: n, includeTransactions: true});
    for (const tx of block.transactions) {
      if (tx.from.toLowerCase() !== keeper.address.toLowerCase()) continue;
      const {functionName, args} = decodeFunctionData({abi: ARB_ABI, data: tx.input});
      const receipt = await publicClient.getTransactionReceipt({hash: tx.hash});
      txs.push({direction: functionName, amount: args[1], status: receipt.status, gasUsed: receipt.gasUsed});
    }
  }
  return txs;
}

/** A seeded PRNG (mulberry32), so a flaky run replays exactly. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Reads that fail. Receipt polling is spared: a lost receipt only adds noise after a good broadcast. */
const FLAKY_METHODS = new Set(["eth_call", "eth_getBlockByNumber", "eth_estimateGas"]);

/** An http transport whose reads fail at `rate`, with no retry. Writes are left alone. */
function flakyTransport(rate: number, seed: number): {transport: Transport; faults: () => number} {
  const rand = rng(seed);
  let faults = 0;
  const inner = http(RPC);
  const transport: Transport = (opts) => {
    const t = inner(opts);
    const request = (async (args: {method: string}) => {
      if (FLAKY_METHODS.has(args.method) && rand() < rate) {
        faults++;
        throw new Error(`injected ${args.method} failure`);
      }
      return t.request(args as never);
    }) as typeof t.request;
    return {...t, request};
  };
  return {transport, faults: () => faults};
}

// ── scenarios ────────────────────────────────────────────────────────────────

interface Outcome {
  /** What the bot did, for the summary table. */
  actual: string;
  /** The scenario forces an on-chain revert of the keeper's trade. */
  allowReverted?: boolean;
}

interface Row {
  name: string;
  expected: string;
  actual: string;
  ok: boolean;
  profit: string;
  gas: string;
}
const rows: Row[] = [];

/** The invariants every scenario must keep, whatever the market did. */
async function assertSafe(arbAddress: Address, fromBlock: bigint, before: Payout, nonce: number, o: Outcome) {
  const txs = await keeperTxs(fromBlock);
  const after = await payoutState();
  check("keeper nonce matches the trades mined", (await keeperNonce()) - nonce === txs.length);
  if (!o.allowReverted)
    check("no keeper tx reverted on-chain", txs.every((t) => t.status === "success"));
  check("every trade is within maxSize", txs.every((t) => t.amount > 0n && t.amount <= product.maxSize));
  check(
    "beneficiary never loses",
    after.weth >= before.weth && after.underlying >= before.underlying,
  );
  check("contract holds nothing", await contractIsEmpty(arbAddress));
  return {txs, delta: after.weth - before.weth};
}

/** Base fee at the start of every scenario. anvil's revert does not restore its next-block base fee. */
let startBaseFee = 0n;

async function scenario(arbAddress: Address, name: string, expected: string, fn: () => Promise<Outcome>) {
  section(name);
  const snap = await testClient.snapshot();
  const fromBlock = await publicClient.getBlockNumber();
  const [before, nonce] = await Promise.all([payoutState(), keeperNonce()]);
  const failuresBefore = failures;
  let actual = "error";
  let profit = "-";
  let gas = "-";
  try {
    const o = await fn();
    actual = o.actual;
    const {txs, delta} = await assertSafe(arbAddress, fromBlock, before, nonce, o);
    profit = delta > 0n ? `${Number(formatEther(delta)).toFixed(5)} WETH` : "-";
    if (txs.length) gas = txs.map((t) => `${t.gasUsed}${t.status === "reverted" ? "(rev)" : ""}`).join(",");
  } catch (e) {
    check("scenario completed", false, errorText(e));
  } finally {
    await testClient.setAutomine(true);
    await testClient.revert({id: snap});
    await setBaseFee(startBaseFee);
  }
  rows.push({name, expected, actual, ok: failures === failuresBefore, profit, gas});
}

/** Run ticks until one makes no trade (or `max`). Returns the trades, oldest first. */
async function tickUntilQuiet(bot: ReturnType<typeof makeBot>, max: number) {
  const fromBlock = await publicClient.getBlockNumber();
  for (let t = 0; t < max; t++) {
    const nonce = await keeperNonce();
    await bot.tick();
    if ((await keeperNonce()) === nonce) break;
  }
  return keeperTxs(fromBlock);
}

const describeTrades = (txs: KeeperTx[]) =>
  txs.length === 0 ? "no trade" : txs.map((t) => `${t.direction} ${t.status}`).join(", ");

async function main() {
  console.log(`${product.name} stress on anvil fork (${RPC})`);

  section("setup");
  const arbAddress = await deploy();
  await whitelist(arbAddress);
  await testClient.setCoinbase({address: BUILDER});
  // Close any spread live on mainnet at the fork block, so every scenario starts at peg.
  const settled = await tickUntilQuiet(makeBot(arbAddress), 5);
  console.log(`  closed the live spread first: ${describeTrades(settled)}`);
  const {crvUsd, svusd} = await poolBalances();
  console.log(`  pool: ${formatEther(crvUsd)} crvUSD, ${formatEther(svusd)} sVUSD`);
  startBaseFee = await latestBaseFee();
  // STRESS_ONLY=<text> runs only the scenarios whose name contains it.
  const only = process.env.STRESS_ONLY?.toLowerCase();
  const run = async (name: string, expected: string, fn: () => Promise<Outcome>) => {
    if (!only || name.toLowerCase().includes(only)) await scenario(arbAddress, name, expected, fn);
  };

  // ── peg deviations ──

  await run("at peg", "no trade", async () => {
    const bot = makeBot(arbAddress);
    const {opps} = await bot.scan();
    check("nothing profitable at peg", !opps.some((o) => o.profitable));
    const from = await publicClient.getBlockNumber();
    await bot.tick();
    return {actual: describeTrades(await keeperTxs(from))};
  });

  for (const side of ["above", "below"] as const) {
    await run(`small push ${side} peg`, "no trade", async () => {
      await push(side, SMALL_PUSH);
      const bot = makeBot(arbAddress);
      const {opps} = await bot.scan();
      check("inside the profit floor", !opps.some((o) => o.profitable), `best ${opps[0]?.grossSpreadBps} bps`);
      const from = await publicClient.getBlockNumber();
      await bot.tick();
      return {actual: describeTrades(await keeperTxs(from))};
    });

    for (const [size, amount] of [
      ["medium", async () => MEDIUM_PUSH],
      ["extreme", async () => EXTREME_PUSH],
    ] as const) {
      await run(`${size} push ${side} peg`, `${directionOf(side)} lands, then stops`, async () => {
        await push(side, await amount());
        const bot = makeBot(arbAddress);
        const txs = await tickUntilQuiet(bot, 8);
        check("traded", txs.length > 0);
        check(`only ${directionOf(side)}`, txs.every((t) => t.direction === directionOf(side)));
        check("converged in under 8 ticks", txs.length < 8, `${txs.length} trades`);
        const {opps} = await bot.scan();
        check("nothing profitable left", !opps.some((o) => o.profitable));
        return {actual: `${describeTrades(txs)}, max size ${txs.reduce((m, t) => (t.amount > m ? t.amount : m), 0n) / 10n ** 6n} USDC`};
      });
    }
  }

  await run("extreme push below peg, contract not whitelisted", "no trade", async () => {
    const unlisted = await deploy();
    await push("below", EXTREME_PUSH);
    const from = await publicClient.getBlockNumber();
    await makeBot(unlisted).tick();
    const txs = await keeperTxs(from);
    check("no buyAndRedeem without the whitelist", txs.length === 0);
    return {actual: describeTrades(txs)};
  });

  // ── gas stress ──

  for (const side of ["above", "below"] as const) {
    await run(`base fee above the cap (${side} peg)`, "gas unpriceable, no trade", async () => {
      await push(side, MEDIUM_PUSH);
      await setBaseFee(parseGwei("200"));
      const bot = makeBot(arbAddress, {maxGasPriceGwei: 50});
      check("gas is unpriceable", (await bot.monitor.currentGasCost()) === null);
      const from = await publicClient.getBlockNumber();
      await bot.tick();
      return {actual: describeTrades(await keeperTxs(from))};
    });

    await run(`base fee under the cap that eats the spread (${side} peg)`, "nothing profitable, no trade", async () => {
      await push(side, MEDIUM_PUSH);
      const bot = makeBot(arbAddress);
      const {gasCost, opps} = await bot.scan();
      const best = opps.find((o) => o.profitable);
      check("profitable at the fork's base fee", best !== undefined && gasCost !== null);
      if (!best || gasCost === null || gasCost === 0n) return {actual: "precondition failed"};
      // Raise the base fee until gas costs twice the profit left after the tip.
      const kept = best.grossProfit - best.tip;
      const baseFee = ((await latestBaseFee()) * kept * 2n) / gasCost + parseGwei("1");
      await setBaseFee(baseFee);
      const rescan = await bot.scan();
      check("nothing profitable", !rescan.opps.some((o) => o.profitable), `${formatGwei(baseFee)} gwei`);
      const from = await publicClient.getBlockNumber();
      await bot.tick();
      return {actual: `${describeTrades(await keeperTxs(from))} at ${Number(formatGwei(baseFee)).toFixed(1)} gwei`};
    });

    await run(`gas spikes past the cap between scan and send (${side} peg)`, "skipped-gas-cap, no trade", async () => {
      await push(side, MEDIUM_PUSH);
      const bot = makeBot(arbAddress, {maxGasPriceGwei: 50});
      const scanned = await bot.scan();
      check("profitable before the spike", scanned.opps.some((o) => o.profitable));
      await setBaseFee(parseGwei("200"));
      const from = await publicClient.getBlockNumber();
      await bot.execute(scanned);
      const statuses = bot.executor.runs.map((r) => r.status);
      check("every attempt skipped at the cap", statuses.length > 0 && statuses.every((s) => s === "skipped-gas-cap"));
      return {actual: `${describeTrades(await keeperTxs(from))} (${statuses.join(",")})`};
    });

    await run(`keeper without ETH for gas (${side} peg)`, "fails before broadcast, no trade", async () => {
      await push(side, MEDIUM_PUSH);
      await testClient.setBalance({address: keeper.address, value: parseGwei("1")});
      const bot = makeBot(arbAddress);
      const from = await publicClient.getBlockNumber();
      await bot.tick();
      const statuses = bot.executor.runs.map((r) => r.status);
      const why = statuses.length ? statuses.join(",") : (bot.health.snapshot().lastError ?? "nothing tried");
      return {actual: `${describeTrades(await keeperTxs(from))} (${why})`};
    });

    // ── adversarial moves ──

    await run(`full front-run between scan and send (${side} peg)`, "fresh quote rejects, no simulation", async () => {
      const atPeg = await testClient.snapshot();
      await push(side, MEDIUM_PUSH);
      const bot = makeBot(arbAddress);
      const scanned = await bot.scan();
      check("profitable before the front-run", scanned.opps.some((o) => o.profitable));
      await testClient.revert({id: atPeg}); // someone else closed the spread
      const from = await publicClient.getBlockNumber();
      await bot.execute(scanned);
      check("rejected before simulation", bot.executor.runs.length === 0);
      return {actual: describeTrades(await keeperTxs(from))};
    });

    await run(`partial front-run between scan and send (${side} peg)`, "smaller profit, or no trade", async () => {
      await push(side, MEDIUM_PUSH / 2n);
      const half = await testClient.snapshot();
      await push(side, MEDIUM_PUSH / 2n);
      const bot = makeBot(arbAddress);
      const scanned = await bot.scan();
      await testClient.revert({id: half}); // someone took half the spread
      const from = await publicClient.getBlockNumber();
      await bot.execute(scanned);
      const txs = await keeperTxs(from);
      check(`any trade is ${directionOf(side)}`, txs.every((t) => t.direction === directionOf(side)));
      return {actual: describeTrades(txs)};
    });

    await run(`sandwich between send and block (${side} peg)`, "reverts on-chain, not retried", async () => {
      await push(side, MEDIUM_PUSH);
      // The attacker trades the bot's way just before it (buys sVUSD before a buyAndRedeem, sells it
      // before a mintAndSell), so the bot's fill falls under its floor.
      const attack = await preparePush(opposite(side), MEDIUM_PUSH);
      const bot = makeBot(arbAddress);
      const scanned = await bot.scan();
      check("profitable before the sandwich", scanned.opps.some((o) => o.profitable));

      const from = await publicClient.getBlockNumber();
      const nonce = await keeperNonce();
      await testClient.setAutomine(false);
      const executing = bot.execute(scanned);
      // Wait for the keeper's tx to reach the mempool, then put the attacker ahead of it.
      for (let k = 0; k < 300; k++) {
        if ((await publicClient.getTransactionCount({address: keeper.address, blockTag: "pending"})) > nonce) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const attackHash = await ownerWallet.writeContract({
        ...attack,
        // Curve's gas use depends on the block, so a tight estimate can run out: give it room.
        gas: 1_000_000n,
        maxPriorityFeePerGas: parseGwei("10"),
        maxFeePerGas: parseGwei("1000"),
      });
      await testClient.mine({blocks: 1});
      await testClient.setAutomine(true);
      await executing;

      const block = await publicClient.getBlock({includeTransactions: true});
      const order = block.transactions.map((t) => (t.hash === attackHash ? "attacker" : t.from.toLowerCase() === keeper.address.toLowerCase() ? "keeper" : t.from));
      const attackReceipt = await publicClient.getTransactionReceipt({hash: attackHash});
      console.log(`  block ${block.number}: ${order.join(" → ")}; attacker ${attackReceipt.status} in block ${attackReceipt.blockNumber}`);
      check("the attacker landed first", order[0] === "attacker" && attackReceipt.status === "success");

      const txs = await keeperTxs(from);
      check("the keeper's trade reverted on-chain", txs.length === 1 && txs[0].status === "reverted");
      check(`the trade was ${directionOf(side)}`, txs[0]?.direction === directionOf(side));
      check("not retried in the same tick", bot.executor.runs.length === 1);
      return {actual: describeTrades(txs), allowReverted: true};
    });

    // ── infrastructure ──

    await run(`stale ETH price (no update for 4h) (${side} peg)`, "gas unpriceable, no trade", async () => {
      await push(side, MEDIUM_PUSH);
      const bot = makeBot(arbAddress);
      // The bot ages the price against the wall clock, so move the clock: the feed stopped 4h ago.
      const realNow = Date.now;
      Date.now = () => realNow() + 4 * 3_600_000;
      try {
        check("gas is unpriceable", (await bot.monitor.currentGasCost()) === null);
        const from = await publicClient.getBlockNumber();
        await bot.tick();
        return {actual: describeTrades(await keeperTxs(from))};
      } finally {
        Date.now = realNow;
      }
    });

    // One failed eth_call fails every read batched into it (multicall), so a fault takes out most of
    // a tick. 20% tests safety only; 5% tests that faults delay trades and do not stop them.
    for (const [rate, ticks, mustTrade] of [
      [0.2, 20, false],
      [0.05, 10, true],
    ] as const) {
      await run(
        `flaky RPC (${rate * 100}% of reads fail) (${side} peg)`,
        mustTrade ? `${directionOf(side)} lands despite faults` : "ticks survive, only good trades",
        async () => {
          await push(side, EXTREME_PUSH);
          const {transport, faults} = flakyTransport(rate, 42);
          const bot = makeBot(arbAddress, {}, makePublicClient(transport) as PublicClient);
          const from = await publicClient.getBlockNumber();
          let threw = 0;
          for (let t = 0; t < ticks; t++) {
            await bot.tick().catch(() => threw++);
            if (mustTrade && (await keeperTxs(from)).length) break;
          }
          check("no tick threw", threw === 0);
          const txs = await keeperTxs(from);
          if (mustTrade) check("traded", txs.length > 0);
          if (txs.length)
            check(`the first trade is ${directionOf(side)}`, txs[0].direction === directionOf(side));
          return {actual: `${describeTrades(txs)}; ${faults()} faults`};
        },
      );
    }
  }

  // Yield only hurts mintAndSell: the deposit mints fewer shares than the swap calldata sells.
  await run("vault yield between scan and send (30 min)", "mintAndSell still lands", async () => {
    await push("above", MEDIUM_PUSH);
    const bot = makeBot(arbAddress);
    const scanned = await bot.scan();
    await testClient.increaseTime({seconds: 1_800});
    await testClient.mine({blocks: 1});
    const from = await publicClient.getBlockNumber();
    await bot.execute(scanned);
    const txs = await keeperTxs(from);
    check("traded", txs.length === 1 && txs[0].status === "success");
    return {actual: describeTrades(txs)};
  });

  // ── summary ──

  section("summary");
  const width = (k: keyof Row) => Math.max(k.length, ...rows.map((r) => String(r[k]).length));
  const cols: (keyof Row)[] = ["name", "expected", "actual", "profit", "gas"];
  const line = (r: Record<string, string>, mark: string) =>
    `${mark} ${cols.map((c) => r[c].padEnd(width(c))).join(" │ ")}`;
  console.log(line({name: "scenario", expected: "expected", actual: "actual", profit: "profit", gas: "gas"}, " "));
  for (const r of rows) console.log(line(r as unknown as Record<string, string>, r.ok ? "✓" : "✗"));

  section(failures === 0 ? "STRESS PASSED" : `STRESS FAILED (${failures} checks)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("stress error:", e);
  process.exit(1);
});
