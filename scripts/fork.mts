// Shared harness for scripts that drive the real bot against an anvil mainnet fork (rehearse, stress).
// Run them through scripts/fork.sh, which boots anvil and sets ANVIL_RPC.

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
  type Transport,
  toHex,
} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {mainnet} from "viem/chains";
import type {Config} from "../src/config.js";
import {PRODUCTS, SVUSD_PRODUCT as product} from "../src/products.js";

export {product};

export const RPC = process.env.ANVIL_RPC ?? "http://127.0.0.1:8546";

// Deterministic anvil dev accounts. [0] deploys and owns, [1] is the keeper, [2] is the beneficiary.
export const OWNER_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
export const KEEPER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
export const BENEFICIARY: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
/** Block builder (`block.coinbase`), which the contract tips. */
export const BUILDER: Address = "0x00000000000000000000000000000000B0110e12";

export const MORPHO: Address = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
export const MIN_PROFIT_BPS = 30n;
export const TIP_BPS = 2_000n;
/** Size of the pool trade that moves the sVUSD price. */
export const PRICE_PUSH = parseEther("5000");
/** ERC-7201 slot of OpenZeppelin's ERC20Upgradeable `_balances` (sVUSD). */
const SVUSD_BALANCES_SLOT = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
/** Slot of the Vyper `balanceOf` map of crvUSD. */
const CRVUSD_BALANCES_SLOT = 1n;

export const owner = privateKeyToAccount(OWNER_KEY);
export const keeper = privateKeyToAccount(KEEPER_KEY);

export function makePublicClient(transport: Transport = http(RPC)) {
  // cacheTime 0: viem caches the block number for 4s, and scripts read blocks right after mining one.
  return createPublicClient({chain: mainnet, transport, batch: {multicall: true}, cacheTime: 0});
}
export const publicClient = makePublicClient();
export const testClient = createTestClient({chain: mainnet, mode: "anvil", transport: http(RPC)});
export const ownerWallet = createWalletClient({account: owner, chain: mainnet, transport: http(RPC)});
export const keeperWallet = createWalletClient({
  account: keeper,
  chain: mainnet,
  transport: http(RPC),
});

export const ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function exchange(int128 i, int128 j, uint256 dx, uint256 minDy) returns (uint256)",
  "function balances(uint256 i) view returns (uint256)",
  "function updateInstantWithdrawWhitelist(address account, bool status)",
  "function addToInstantRedeemWhitelist(address account)",
  "function owner() view returns (address)",
]);

// ── reporting ────────────────────────────────────────────────────────────────

export let failures = 0;
export function check(label: string, ok: boolean, detail = "") {
  console.log(`  ${ok ? "✓" : "✗"} ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
  return ok;
}
export function section(title: string) {
  console.log(`\n── ${title} ──`);
}

// ── chain helpers ────────────────────────────────────────────────────────────

export async function mined(hash: Hash) {
  const receipt = await publicClient.waitForTransactionReceipt({hash});
  if (receipt.status !== "success") {
    const {gas} = await publicClient.getTransaction({hash});
    throw new Error(`tx ${hash} reverted (gas used ${receipt.gasUsed} of limit ${gas})`);
  }
  return receipt;
}

export function underlyingOf(holder: Address): Promise<bigint> {
  return publicClient.readContract({
    address: product.underlying.address,
    abi: ABI,
    functionName: "balanceOf",
    args: [holder],
  });
}

export function wethOf(holder: Address): Promise<bigint> {
  return publicClient.readContract({
    address: product.weth,
    abi: ABI,
    functionName: "balanceOf",
    args: [holder],
  });
}

export function makeConfig(over: Partial<Config>): Config {
  return {
    rpcUrl: RPC,
    txMode: "live",
    paused: false,
    privateKey: KEEPER_KEY,
    products: [product.id],
    arbitrageAddress: undefined,
    slippageBps: 50,
    minProfitBps: 0,
    tipBps: Number(TIP_BPS),
    gasUnits: 1_000_000,
    maxGasPriceGwei: 1_000_000,
    priorityFeeGwei: 0,
    baseFeeHeadroomBps: 2_500,
    pollIntervalMs: 0,
    port: 0,
    healthStaleMs: 0,
    enableAggregators: false,
    ...over,
  };
}

export async function deploy(): Promise<Address> {
  const artifact = JSON.parse(
    readFileSync(new URL("../out/Arbitrage.sol/Arbitrage.json", import.meta.url), "utf8"),
  );
  const hash = await ownerWallet.deployContract({
    abi: artifact.abi as Abi,
    bytecode: artifact.bytecode.object as `0x${string}`,
    // Every product's vault, as in production: one contract serves them all.
    args: [
      PRODUCTS.map((p) => p.stakingVault),
      MORPHO,
      product.weth,
      BENEFICIARY,
      keeper.address,
      owner.address,
      MIN_PROFIT_BPS,
      TIP_BPS,
    ],
  });
  const {contractAddress} = await mined(hash);
  if (!contractAddress) throw new Error("deploy: no contract address in receipt");
  return contractAddress;
}

export async function whitelist(account: Address): Promise<void> {
  // Read on-chain, so that the script keeps working when ownership moves.
  const governor = await publicClient.readContract({
    address: product.stakingVault,
    abi: ABI,
    functionName: "owner",
  });
  await testClient.impersonateAccount({address: governor});
  await testClient.setBalance({address: governor, value: parseEther("1")});
  const governorWallet = createWalletClient({
    account: governor,
    chain: mainnet,
    transport: http(RPC),
  });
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

export const svusdPool = product.buyHops[product.buyHops.length - 1].pool;
const [{tokenOut: crvUsd}, {i: crvUsdIndex, j: svusdIndex}] = product.buyHops;

/** The pool's crvUSD and sVUSD balances (18 decimals). */
export async function poolBalances(): Promise<{crvUsd: bigint; svusd: bigint}> {
  const [a, b] = await Promise.all(
    [crvUsdIndex, svusdIndex].map((i) =>
      publicClient.readContract({
        address: svusdPool,
        abi: ABI,
        functionName: "balances",
        args: [BigInt(i)],
      }),
    ),
  );
  return {crvUsd: a, svusd: b};
}

/** Mint `amount` of a token to the owner from nowhere and approve the pool for it. */
async function fundAndApprove(token: Address, balanceKey: Hash, amount: bigint) {
  await testClient.setStorageAt({address: token, index: balanceKey, value: toHex(amount, {size: 32})});
  await mined(
    await ownerWallet.writeContract({
      address: token,
      abi: ABI,
      functionName: "approve",
      args: [svusdPool, amount],
    }),
  );
}

export type Side = "above" | "below";

/**
 * Prepare a pool trade that moves sVUSD `above` (buy it with crvUSD) or `below` (sell it) its value.
 * Returns the trade's arguments, so a caller can send it later, e.g. as a sandwich.
 */
export async function preparePush(side: Side, amount: bigint) {
  if (side === "above") await fundAndApprove(crvUsd, vyperKey(CRVUSD_BALANCES_SLOT), amount);
  else await fundAndApprove(product.stakingVault, solidityKey(SVUSD_BALANCES_SLOT), amount);
  const [i, j] = side === "above" ? [crvUsdIndex, svusdIndex] : [svusdIndex, crvUsdIndex];
  return {
    address: svusdPool,
    abi: ABI,
    functionName: "exchange",
    args: [BigInt(i), BigInt(j), amount, 0n],
  } as const;
}

/** Swap `amount` in the sVUSD pool to move its price `above` or `below` the share's value. */
export async function push(side: Side, amount: bigint) {
  // Curve's gas use depends on the block, so viem's tight estimate can run out: give it room.
  await mined(await ownerWallet.writeContract({...(await preparePush(side, amount)), gas: 1_000_000n}));
}

// ── payouts ──────────────────────────────────────────────────────────────────

export interface Payout {
  weth: bigint;
  underlying: bigint;
  tip: bigint;
}

export const payoutState = async (): Promise<Payout> => ({
  weth: await wethOf(BENEFICIARY),
  underlying: await underlyingOf(BENEFICIARY),
  tip: await publicClient.getBalance({address: BUILDER}),
});

export const payoutDelta = (before: Payout, after: Payout): Payout => ({
  weth: after.weth - before.weth,
  underlying: after.underlying - before.underlying,
  tip: after.tip - before.tip,
});

/** The contract holds nothing between trades. */
export async function contractIsEmpty(arbAddress: Address): Promise<boolean> {
  const [underlying, weth, eth] = await Promise.all([
    underlyingOf(arbAddress),
    wethOf(arbAddress),
    publicClient.getBalance({address: arbAddress}),
  ]);
  return underlying === 0n && weth === 0n && eth === 0n;
}

export async function checkProfit(arbAddress: Address, {weth, underlying, tip}: Payout) {
  const {decimals, symbol} = product.underlying;
  check("profit sent to beneficiary in WETH", weth > 0n, `${formatUnits(weth, 18)} WETH`);
  console.log(`  unswapped profit: ${formatUnits(underlying, decimals)} ${symbol}`);
  check("builder tipped from the profit", tip > 0n, `${formatUnits(tip, 18)} ETH`);
  // The tip is TIP_BPS of the WETH output, the beneficiary gets the rest (to rounding).
  const expectedTip = ((weth + tip) * TIP_BPS) / 10_000n;
  check("tip is tipBps of the WETH output", tip === expectedTip, `${tip} vs ${expectedTip}`);
  check("contract holds no underlying", (await underlyingOf(arbAddress)) === 0n);
  check(
    "contract holds no WETH or ETH",
    (await wethOf(arbAddress)) === 0n && (await publicClient.getBalance({address: arbAddress})) === 0n,
  );
  const {transactions} = await publicClient.getBlock();
  const receipt = await publicClient.getTransactionReceipt({hash: transactions[0]});
  const tx = await publicClient.getTransaction({hash: transactions[0]});
  check("keeper paid no priority fee", tx.maxPriorityFeePerGas === 0n, `${tx.maxPriorityFeePerGas}`);
  console.log(
    `  gas used: ${receipt.gasUsed}, keeper paid ${formatUnits(receipt.gasUsed * receipt.effectiveGasPrice, 18)} ETH`,
  );
}
