// A simulated chain for stress tests: a crvUSD/sVUSD constant-product pool at a chosen peg, the
// vault, the Gateway, the price feed, the base fee and a model of the Arbitrage contract. It sits
// behind a fake PublicClient, so the real CurveQuoter, StakingVault, Gateway, Monitor, Arbitrage,
// Executor, Jobs and runTick all run unchanged against it.

import {
  type Address,
  decodeFunctionData,
  type Hash,
  type PublicClient,
  type WalletClient,
} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {vi} from "vitest";
import type {AggregatorAdapter} from "../../../src/aggregators.js";
import {Arbitrage} from "../../../src/arbitrage.js";
import type {Config} from "../../../src/config.js";
import {CurveQuoter} from "../../../src/curve.js";
import {Executor} from "../../../src/executor.js";
import {Gateway} from "../../../src/gateway.js";
import {Jobs} from "../../../src/jobs.js";
import {ceilDiv, Monitor} from "../../../src/monitor.js";
import {SVUSD_PRODUCT} from "../../../src/products.js";
import {SwapRouter} from "../../../src/router.js";
import {Health} from "../../../src/server.js";
import {StakingVault} from "../../../src/stakingVault.js";
import {ROUTER_ABI, type Swap} from "../../../src/swapBuilder.js";
import {runTick} from "../../../src/tick.js";
import type {Direction} from "../../../src/types.js";
import {ARB, makeConfig} from "../helpers.js";

export const product = SVUSD_PRODUCT;
export const USDC = 10n ** 6n;
export const GWEI = 10n ** 9n;
const E18 = 10n ** 18n;
const E12 = 10n ** 12n;
const [STABLE_HOP, SVUSD_HOP] = product.buyHops;
const [PROFIT_HOP] = product.profitHops;

/** Anvil dev key #1; the fake chain only needs a real account shape. */
export const keeper = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);

/** An aggregator swap with a valid shape; the simulated chain settles on its own pool model. */
export const RECEIVER_SWAP = {
  target: "0x000000000000000000000000000000000000bEEF",
  approveTarget: "0x000000000000000000000000000000000000bEEF",
  swapCalldata: "0x",
} as const;

export interface MarketOpts {
  /** Pool price of a share over its value: 1.05 trades 5% above peg. */
  peg?: number;
  /** crvUSD side of the sVUSD pool, in USD. */
  depthUsd?: number;
  /** Value of one share in the pegged token. */
  sharePrice?: number;
  poolFeeBps?: bigint;
  ethUsd?: number;
  baseFeeGwei?: number;
  /** Age of the ETH price round, in seconds. */
  priceAgeS?: number;
  /** Keeper ETH balance, wei. */
  keeperBalance?: bigint;
  whitelisted?: boolean;
  minProfitBps?: bigint;
  tipBps?: bigint;
}

export interface MinedTrade {
  direction: Direction;
  amount: bigint;
  profit: bigint;
  status: "success" | "reverted";
}

class Revert extends Error {}

const lower = (a: Address) => a.toLowerCase();
const ppm = (x: number) => BigInt(Math.round(x * 1e6));

export class Market {
  /** crvUSD and share reserves of the sVUSD pool (18 decimals). */
  crv = 0n;
  shares = 0n;
  sharePrice18: bigint;
  poolFeeBps: bigint;
  ethUsd8: bigint;
  baseFee: bigint;
  /** Base fees returned by the next getBlock calls, before falling back to `baseFee`. */
  nextBaseFees: bigint[] = [];
  priceAgeS: number;
  keeperBalance: bigint;
  whitelisted: boolean;
  minProfitBps: bigint;
  tipBps: bigint;

  /** get_dy calls on the sVUSD pool: one per size evaluated. */
  poolQuotes = 0;
  nonce = 0;
  mined: MinedTrade[] = [];
  /** Runs after a tx is sent and before it is mined: the place for a sandwich. */
  onSend?: () => void;
  private pending = new Map<
    Hash,
    {functionName: Direction; args: readonly unknown[]; gas: bigint}
  >();

  constructor(o: MarketOpts = {}) {
    this.sharePrice18 = (ppm(o.sharePrice ?? 1.05) * E18) / 1_000_000n;
    this.poolFeeBps = o.poolFeeBps ?? 4n;
    this.ethUsd8 = BigInt(Math.round((o.ethUsd ?? 3_000) * 1e8));
    this.baseFee = BigInt(Math.round((o.baseFeeGwei ?? 1) * 1e9));
    this.priceAgeS = o.priceAgeS ?? 60;
    this.keeperBalance = o.keeperBalance ?? 10n ** 18n;
    this.whitelisted = o.whitelisted ?? true;
    this.minProfitBps = o.minProfitBps ?? 30n;
    this.tipBps = o.tipBps ?? 2_000n;
    this.setPeg(o.peg ?? 1, o.depthUsd ?? 1_000_000);
  }

  /** Reset the pool to `peg` with `depthUsd` of crvUSD. */
  setPeg(peg: number, depthUsd = Number(this.crv / E18)) {
    this.crv = BigInt(Math.round(depthUsd)) * E18;
    this.shares = (this.crv * E18 * 1_000_000n) / (this.sharePrice18 * ppm(peg));
  }

  /** Pool price of a share over its value. */
  get peg(): number {
    return Number((this.crv * E18 * 1_000_000n) / (this.shares * this.sharePrice18)) / 1e6;
  }

  private cp(dx: bigint, x: bigint, y: bigint): bigint {
    return (((y * dx) / (x + dx)) * (10_000n - this.poolFeeBps)) / 10_000n;
  }

  crvToShares(dx: bigint, apply = false): bigint {
    const dy = this.cp(dx, this.crv, this.shares);
    if (apply) [this.crv, this.shares] = [this.crv + dx, this.shares - dy];
    return dy;
  }

  sharesToCrv(dx: bigint, apply = false): bigint {
    const dy = this.cp(dx, this.shares, this.crv);
    if (apply) [this.shares, this.crv] = [this.shares + dx, this.crv - dy];
    return dy;
  }

  usdcToCrv = (dx: bigint) => (dx * E12 * 9_999n) / 10_000n;
  crvToUsdc = (dx: bigint) => (dx * 9_999n) / 10_000n / E12;
  usdcToWeth = (dx: bigint) => (dx * E12 * 100_000_000n * 997n) / (this.ethUsd8 * 1_000n);
  /** Pegged token -> shares and back, at the share price; the Gateway is 1:1 and free. */
  previewDeposit = (assets: bigint) => (assets * E18) / this.sharePrice18;
  previewRedeem = (shares: bigint) => (shares * this.sharePrice18) / E18;

  getDy(pool: Address, i: bigint, dx: bigint): bigint {
    if (lower(pool) === lower(STABLE_HOP.pool))
      return i === 0n ? this.usdcToCrv(dx) : this.crvToUsdc(dx);
    if (lower(pool) === lower(SVUSD_HOP.pool)) {
      this.poolQuotes++;
      return i === 0n ? this.crvToShares(dx) : this.sharesToCrv(dx);
    }
    if (lower(pool) === lower(PROFIT_HOP.pool)) return this.usdcToWeth(dx);
    throw new Error(`no pool ${pool}`);
  }

  /** The Arbitrage contract: settle a trade (or revert), as the chain would. */
  settle(direction: Direction, args: readonly unknown[], apply: boolean): bigint {
    const [, , amount, swap, minProfit, profitSwap] = args as [
      Address,
      Address,
      bigint,
      Swap,
      bigint,
      Swap,
    ];
    if (amount === 0n) throw new Revert("ZeroAmount");
    let out: bigint;
    if (direction === "buyAndRedeem") {
      if (!this.whitelisted) throw new Revert("not whitelisted");
      const shares = this.crvToShares(this.usdcToCrv(amount), apply);
      if (shares < swap.minAmountOut) throw new Revert("swap: below minAmountOut");
      out = this.previewRedeem(shares) / E12;
    } else {
      // The calldata sells a fixed share amount: the deposit must mint at least that many.
      const minted = this.previewDeposit(amount * E12);
      const {args: routerArgs} = decodeFunctionData({abi: ROUTER_ABI, data: swap.swapCalldata});
      const sold = routerArgs[2];
      if (minted < sold) throw new Revert("swap: insufficient shares");
      out = this.crvToUsdc(this.sharesToCrv(sold, apply));
      if (out < swap.minAmountOut) throw new Revert("swap: below minAmountOut");
    }
    const profit = out - amount;
    const bpsFloor = ceilDiv(amount * this.minProfitBps, 10_000n);
    if (profit < minProfit || profit < bpsFloor) throw new Revert("InsufficientProfit");
    if (this.usdcToWeth(minProfit) < profitSwap.minAmountOut) throw new Revert("profit swap");
    return profit;
  }

  readContract = async ({address, functionName, args = []}: ContractCall) => {
    const a = lower(address);
    switch (functionName) {
      case "get_dy":
        return this.getDy(address, args[0] as bigint, args[2] as bigint);
      case "previewDeposit":
        return a === lower(product.gateway)
          ? (args[1] as bigint) * E12
          : this.previewDeposit(args[0] as bigint);
      case "previewRedeem":
        return a === lower(product.gateway)
          ? (args[1] as bigint) / E12
          : this.previewRedeem(args[0] as bigint);
      case "cooldownEnabled":
      case "withdrawalDelayEnabled":
        return true;
      case "instantWithdrawWhitelist":
      case "isInstantRedeemWhitelisted":
        return this.whitelisted;
      case "latestRoundData":
        return [1n, this.ethUsd8, 0n, BigInt(Math.floor(Date.now() / 1000) - this.priceAgeS), 1n];
      case "minProfitBps":
        return this.minProfitBps;
      case "tipBps":
        return this.tipBps;
      case "isKeeper":
        return true;
      default:
        throw new Error(`unmodelled call ${functionName}`);
    }
  };

  getBlock = async () => ({baseFeePerGas: this.nextBaseFees.shift() ?? this.baseFee});

  estimateContractGas = async ({functionName, args}: ContractCall) => {
    this.settle(functionName as Direction, args ?? [], false);
    return 900_000n;
  };

  simulateContract = async (call: ContractCall & {gas?: bigint; maxFeePerGas?: bigint}) => {
    this.settle(call.functionName as Direction, call.args ?? [], false);
    if (call.gas && call.maxFeePerGas && call.gas * call.maxFeePerGas > this.keeperBalance)
      throw new Revert("insufficient funds for gas * price");
    return {request: call};
  };

  writeContract = async (request: ContractCall & {gas?: bigint}) => {
    const hash = `0x${(++this.nonce).toString(16).padStart(64, "0")}` as Hash;
    this.pending.set(hash, {
      functionName: request.functionName as Direction,
      args: request.args ?? [],
      gas: request.gas ?? 900_000n,
    });
    this.onSend?.();
    return hash;
  };

  waitForTransactionReceipt = async ({hash}: {hash: Hash}) => {
    const tx = this.pending.get(hash);
    if (!tx) throw new Error(`unknown tx ${hash}`);
    this.pending.delete(hash);
    this.keeperBalance -= tx.gas * this.baseFee;
    const amount = tx.args[2] as bigint;
    try {
      const profit = this.settle(tx.functionName, tx.args, true);
      this.mined.push({direction: tx.functionName, amount, profit, status: "success"});
      return {status: "success", blockNumber: BigInt(this.nonce)};
    } catch {
      this.mined.push({direction: tx.functionName, amount, profit: 0n, status: "reverted"});
      return {status: "reverted", blockNumber: BigInt(this.nonce)};
    }
  };

  publicClient(): PublicClient {
    return {
      readContract: vi.fn(this.readContract),
      getBlock: vi.fn(this.getBlock),
      estimateContractGas: vi.fn(this.estimateContractGas),
      simulateContract: vi.fn(this.simulateContract),
      waitForTransactionReceipt: vi.fn(this.waitForTransactionReceipt),
    } as unknown as PublicClient;
  }

  walletClient(): WalletClient {
    return {writeContract: vi.fn(this.writeContract)} as unknown as WalletClient;
  }
}

interface ContractCall {
  address: Address;
  functionName: string;
  args?: readonly unknown[];
}

/** One case per trade direction, at pegs that open a mild, a clear and a deep spread toward it. */
export interface SideCase {
  direction: Direction;
  mild: number;
  peg: number;
  deep: number;
}
export const SIDES: SideCase[] = [
  {direction: "buyAndRedeem", mild: 0.98, peg: 0.95, deep: 0.9},
  {direction: "mintAndSell", mild: 1.02, peg: 1.05, deep: 1.1},
];

/** An attacker trade of `amount` shares' worth that pushes the pool against a `direction` trade. */
export function attack(m: Market, direction: Direction, amount: bigint) {
  // buyAndRedeem buys shares: buy them first. mintAndSell sells shares: sell them first.
  if (direction === "buyAndRedeem") m.crvToShares(amount, true);
  else m.sharesToCrv(amount, true);
}

/** Deterministic PRNG (mulberry32), so a failing seed replays exactly. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Fault = "reject" | "garbage" | "hang";

/**
 * Wrap a client so each call fails with probability `rate`: it rejects, returns a garbage value
 * (0 or the largest uint256), or hangs forever. The seed makes a run replayable.
 */
export function faultyClient<T extends object>(
  client: T,
  rate: number,
  seed: number,
  faults: Fault[] = ["reject", "garbage"],
): T & {faults: number} {
  const rand = rng(seed);
  const wrapped = {faults: 0} as Record<string, unknown> & {faults: number};
  for (const [name, fn] of Object.entries(client)) {
    if (typeof fn !== "function") continue;
    wrapped[name] = (...args: unknown[]) => {
      if (rand() >= rate) return fn(...args);
      wrapped.faults++;
      const fault = faults[Math.floor(rand() * faults.length)];
      if (fault === "hang") return new Promise(() => {});
      if (fault === "reject") return Promise.reject(new Error(`injected fault in ${name}`));
      // Garbage only makes sense for reads; other calls reject.
      if (name !== "readContract") return Promise.reject(new Error(`injected fault in ${name}`));
      return Promise.resolve(rand() < 0.5 ? 0n : 2n ** 256n - 1n);
    };
  }
  return wrapped as T & {faults: number};
}

/** The whole live bot wired over `market`, as src/index.ts wires it over mainnet. */
export function liveBot(
  market: Market,
  opts: {
    config?: Partial<Config>;
    aggregators?: AggregatorAdapter[];
    client?: PublicClient;
    wallet?: WalletClient;
  } = {},
) {
  const cfg = makeConfig({
    txMode: "live",
    maxGasPriceGwei: 40,
    gasUnits: 900_000,
    healthStaleMs: 300_000,
    ...opts.config,
  });
  const client = opts.client ?? market.publicClient();
  const wallet = opts.wallet ?? market.walletClient();
  const vault = new StakingVault(product.stakingVault, client);
  const gateway = new Gateway(product.gateway, client);
  const router = new SwapRouter(new CurveQuoter(client), opts.aggregators ?? [], cfg.slippageBps);
  const monitor = new Monitor(cfg, product, router, vault, gateway, client);
  const arb = new Arbitrage(ARB, client, wallet, keeper);
  const executor = new Executor(cfg, client, keeper);
  const jobs = new Jobs(cfg, product, arb, executor, monitor);
  const health = new Health("LIVE", cfg.txMode, cfg.paused, cfg.healthStaleMs);
  const tick = () => runTick({cfg, product, vault, monitor, health, arb, jobs});
  return {cfg, client, wallet, monitor, arb, executor, jobs, health, tick};
}

/** Silence the bot's per-tick logging. */
export function quiet() {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
}
