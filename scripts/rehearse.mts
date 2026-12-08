// End-to-end rehearsal of the live bot against an anvil mainnet fork.
//
// Runs the real src/ modules the way production does: deploy and whitelist the contract, push sVUSD
// above, and then below, its value on the real Curve pool, and let the bot find and execute one trade
// in each direction. It also checks the executor's safety gates.
//
// Run via scripts/rehearse.sh, which boots anvil and sets ANVIL_RPC.

import {readFileSync} from "node:fs";
import {
  type Abi,
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  formatUnits,
  type Hash,
  http,
  keccak256,
  parseAbi,
  parseEther,
  toHex,
} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {mainnet} from "viem/chains";
import {Arbitrage} from "../src/arbitrage.js";
import type {Config} from "../src/config.js";
import {CurveQuoter} from "../src/curve.js";
import {Executor, type TxPlan} from "../src/executor.js";
import {Gateway} from "../src/gateway.js";
import {Jobs} from "../src/jobs.js";
import {Monitor} from "../src/monitor.js";
import {SVUSD_PRODUCT as product} from "../src/products.js";
import {SwapRouter} from "../src/router.js";
import {StakingVault} from "../src/stakingVault.js";
import type {Direction} from "../src/types.js";

const RPC = process.env.ANVIL_RPC ?? "http://127.0.0.1:8546";

// Deterministic anvil dev accounts. [0] deploys and owns, [1] is the keeper, [2] is the beneficiary.
const OWNER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
const KEEPER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
const BENEFICIARY: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

const MORPHO: Address = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const GOVERNOR: Address = "0x6649Ddb5c7e52348b73c8bBdD2A1cbA630b7AaEA";
const MIN_PROFIT_BPS = 30n;
/** Size of the pool trade that moves the sVUSD price. */
const PRICE_PUSH = parseEther("5000");
/** ERC-7201 slot of OpenZeppelin's ERC20Upgradeable `_balances` (sVUSD). */
const SVUSD_BALANCES_SLOT = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
/** Slot of the Vyper `balanceOf` map of crvUSD. */
const CRVUSD_BALANCES_SLOT = 1n;

const owner = privateKeyToAccount(OWNER_KEY);
const keeper = privateKeyToAccount(KEEPER_KEY);

const publicClient = createPublicClient({chain: mainnet, transport: http(RPC), batch: {multicall: true}});
const testClient = createTestClient({chain: mainnet, mode: "anvil", transport: http(RPC)});
const ownerWallet = createWalletClient({account: owner, chain: mainnet, transport: http(RPC)});
const keeperWallet = createWalletClient({account: keeper, chain: mainnet, transport: http(RPC)});
const governorWallet = createWalletClient({account: GOVERNOR, chain: mainnet, transport: http(RPC)});

const ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function exchange(int128 i, int128 j, uint256 dx, uint256 minDy) returns (uint256)",
  "function updateInstantWithdrawWhitelist(address account, bool status)",
  "function addToInstantRedeemWhitelist(address account)",
]);

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`  ${ok ? "✓" : "✗"} ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
}
function section(title: string) {
  console.log(`\n── ${title} ──`);
}

async function mined(hash: Hash) {
  const receipt = await publicClient.waitForTransactionReceipt({hash});
  if (receipt.status !== "success") throw new Error(`tx ${hash} reverted`);
  return receipt;
}

function underlyingOf(holder: Address): Promise<bigint> {
  return publicClient.readContract({
    address: product.underlying.address,
    abi: ABI,
    functionName: "balanceOf",
    args: [holder],
  });
}

function makeConfig(over: Partial<Config>): Config {
  return {
    rpcUrl: RPC,
    txMode: "live",
    paused: false,
    privateKey: KEEPER_KEY,
    arbitrageAddress: undefined,
    slippageBps: 50,
    minProfitBps: 0,
    gasUnits: 1_000_000,
    maxGasPriceGwei: 1_000_000,
    pollIntervalMs: 0,
    port: 0,
    healthStaleMs: 0,
    enableAggregators: false,
    ...over,
  };
}

async function deploy(): Promise<Address> {
  const artifact = JSON.parse(
    readFileSync(new URL("../out/Arbitrage.sol/Arbitrage.json", import.meta.url), "utf8"),
  );
  const hash = await ownerWallet.deployContract({
    abi: artifact.abi as Abi,
    bytecode: artifact.bytecode.object as `0x${string}`,
    args: [product.stakingVault, MORPHO, BENEFICIARY, keeper.address, owner.address, MIN_PROFIT_BPS],
  });
  const {contractAddress} = await mined(hash);
  if (!contractAddress) throw new Error("deploy: no contract address in receipt");
  return contractAddress;
}

async function whitelist(account: Address): Promise<void> {
  await testClient.impersonateAccount({address: GOVERNOR});
  await testClient.setBalance({address: GOVERNOR, value: parseEther("1")});
  await mined(
    await governorWallet.writeContract({
      address: product.stakingVault,
      abi: ABI,
      functionName: "updateInstantWithdrawWhitelist",
      args: [account, true],
    }),
  );
  await mined(
    await governorWallet.writeContract({
      address: product.gateway,
      abi: ABI,
      functionName: "addToInstantRedeemWhitelist",
      args: [account],
    }),
  );
}

/** Solidity mapping key; Vyper hashes the slot first. */
const solidityKey = (slot: bigint) =>
  keccak256(encodeAbiParameters([{type: "address"}, {type: "uint256"}], [owner.address, slot]));
const vyperKey = (slot: bigint) =>
  keccak256(encodeAbiParameters([{type: "uint256"}, {type: "address"}], [slot, owner.address]));

/** Give the owner `amount` of a token from nowhere and swap it in the sVUSD pool, to move the price. */
async function swapInPool(token: Address, balanceKey: Hash, i: number, j: number, amount: bigint) {
  const {pool} = product.buyHops[product.buyHops.length - 1];
  await testClient.setStorageAt({
    address: token,
    index: balanceKey,
    value: toHex(amount, {size: 32}),
  });
  await mined(
    await ownerWallet.writeContract({
      address: token,
      abi: ABI,
      functionName: "approve",
      args: [pool, amount],
    }),
  );
  await mined(
    await ownerWallet.writeContract({
      address: pool,
      abi: ABI,
      functionName: "exchange",
      args: [BigInt(i), BigInt(j), amount, 0n],
    }),
  );
}

async function main() {
  console.log(`${product.name} arb rehearsal on anvil fork (${RPC})`);

  section("deploy");
  const arbAddress = await deploy();
  const arb = new Arbitrage(arbAddress, publicClient, keeperWallet, keeper);
  check("keeper enrolled", await arb.isKeeper(keeper.address));
  check("floor set", (await arb.minProfitBps()) === MIN_PROFIT_BPS);

  // A send that throws proves the gate short-circuited before broadcast.
  section("executor safety gates");
  const gatePlan: TxPlan = {
    label: "gate",
    simulate: async () => {},
    send: async () => {
      throw new Error("gate should have blocked broadcast");
    },
  };
  const paused = new Executor(makeConfig({paused: true}), publicClient, keeper);
  check("PAUSED blocks broadcast", (await paused.run(gatePlan)).status === "skipped-paused");
  const gasCapped = new Executor(makeConfig({maxGasPriceGwei: 0}), publicClient, keeper);
  check("gas cap blocks broadcast", (await gasCapped.run(gatePlan)).status === "skipped-gas-cap");

  const cfg = makeConfig({arbitrageAddress: arbAddress});
  const router = new SwapRouter(new CurveQuoter(publicClient), [], cfg.slippageBps);
  const vault = new StakingVault(product.stakingVault, publicClient);
  const gateway = new Gateway(product.gateway, publicClient);
  const monitor = new Monitor(cfg, product, router, vault, gateway, publicClient);
  const jobs = new Jobs(cfg, product, arb, new Executor(cfg, publicClient, keeper), monitor);
  const [{tokenOut: crvUsd}, {i: crvUsdIndex, j: svusdIndex}] = product.buyHops;

  /** Find the best trade and let the bot execute it. Returns the profit. */
  const trade = async (direction: Direction): Promise<bigint> => {
    const before = await underlyingOf(BENEFICIARY);
    const opps = await monitor.scan(Number(MIN_PROFIT_BPS), 0n);
    check(`${direction} found`, opps[0]?.profitable && opps[0].direction === direction, `${opps[0]?.grossSpreadBps} bps`);
    await jobs.execute(opps, Number(MIN_PROFIT_BPS), 0n);
    return (await underlyingOf(BENEFICIARY)) - before;
  };
  const checkProfit = async (profit: bigint) => {
    const {decimals, symbol} = product.underlying;
    check("profit sent to beneficiary", profit > 0n, `${formatUnits(profit, decimals)} ${symbol}`);
    check("contract holds no underlying", (await underlyingOf(arbAddress)) === 0n);
    const {transactions} = await publicClient.getBlock();
    const {gasUsed} = await publicClient.getTransactionReceipt({hash: transactions[0]});
    console.log(`  gas used: ${gasUsed}`);
  };

  section("mint and sell (no whitelist)");
  await swapInPool(crvUsd, vyperKey(CRVUSD_BALANCES_SLOT), crvUsdIndex, svusdIndex, PRICE_PUSH);
  await checkProfit(await trade("mintAndSell"));

  section("buy and redeem");
  await swapInPool(
    product.stakingVault,
    solidityKey(SVUSD_BALANCES_SLOT),
    svusdIndex,
    crvUsdIndex,
    PRICE_PUSH * 2n,
  );
  check("no trade before whitelisting", (await trade("buyAndRedeem")) === 0n);
  await whitelist(arbAddress);
  await checkProfit(await trade("buyAndRedeem"));

  section(failures === 0 ? "REHEARSAL PASSED" : `REHEARSAL FAILED (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("rehearsal error:", e);
  process.exit(1);
});
