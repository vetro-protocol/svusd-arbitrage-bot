// End-to-end rehearsal of the live bot against an anvil mainnet fork.
//
// Runs the real src/ modules the way production does: deploy and whitelist the contract, push sVUSD
// above, and then below, its value on the real Curve pool, and let the bot find and execute one trade
// in each direction. It also checks the executor's safety gates.
//
// Run via scripts/rehearse.sh, which boots anvil and sets ANVIL_RPC.

import {Arbitrage} from "../src/arbitrage.js";
import {CurveQuoter} from "../src/curve.js";
import {Executor, type TxPlan} from "../src/executor.js";
import {Gateway} from "../src/gateway.js";
import {Jobs} from "../src/jobs.js";
import {Monitor} from "../src/monitor.js";
import {SwapRouter} from "../src/router.js";
import {StakingVault} from "../src/stakingVault.js";
import type {Direction} from "../src/types.js";
import {
  BUILDER,
  check,
  checkProfit,
  deploy,
  failures,
  keeper,
  keeperWallet,
  MIN_PROFIT_BPS,
  makeConfig,
  type Payout,
  PRICE_PUSH,
  payoutDelta,
  payoutState,
  product,
  publicClient,
  push,
  RPC,
  section,
  TIP_BPS,
  testClient,
  whitelist,
} from "./fork.mjs";

async function main() {
  console.log(`${product.name} arb rehearsal on anvil fork (${RPC})`);

  section("deploy");
  const arbAddress = await deploy();
  const arb = new Arbitrage(arbAddress, publicClient, keeperWallet, keeper);
  check("keeper enrolled", await arb.isKeeper(keeper.address));
  check("floor set", (await arb.minProfitBps()) === MIN_PROFIT_BPS);
  check("tip set", (await arb.tipBps()) === TIP_BPS);
  await testClient.setCoinbase({address: BUILDER});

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

  const cfg = makeConfig({arbitrageAddresses: {[product.id]: arbAddress}});
  const router = new SwapRouter(new CurveQuoter(publicClient), [], cfg.slippageBps);
  const vault = new StakingVault(product.stakingVault, publicClient);
  const gateway = new Gateway(product.gateway, publicClient);
  const monitor = new Monitor(cfg, product, router, vault, gateway, publicClient);
  const jobs = new Jobs(cfg, product, arb, new Executor(cfg, publicClient, keeper), monitor);

  /** Find the best trade and let the bot execute it. Returns what the beneficiary and the builder got. */
  const trade = async (direction: Direction): Promise<Payout> => {
    const before = await payoutState();
    const opps = await monitor.scan(Number(MIN_PROFIT_BPS), 0n, Number(TIP_BPS));
    check(
      `${direction} found`,
      opps[0]?.profitable && opps[0].direction === direction,
      `${opps[0]?.grossSpreadBps} bps`,
    );
    await jobs.execute(opps, Number(MIN_PROFIT_BPS), 0n, Number(TIP_BPS));
    return payoutDelta(before, await payoutState());
  };

  section("mint and sell (no whitelist)");
  await push("above", PRICE_PUSH);
  await checkProfit(arbAddress, await trade("mintAndSell"));

  section("buy and redeem");
  await push("below", PRICE_PUSH * 2n);
  check("no trade before whitelisting", (await trade("buyAndRedeem")).weth === 0n);
  await whitelist(arbAddress);
  await checkProfit(arbAddress, await trade("buyAndRedeem"));

  section(failures === 0 ? "REHEARSAL PASSED" : `REHEARSAL FAILED (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("rehearsal error:", e);
  process.exit(1);
});
