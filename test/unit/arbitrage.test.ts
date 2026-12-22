// Arbitrage: the thin wrapper over the contract. `execute` is a simulate/send pair, and send refuses
// to run without a wallet (read-only mode).

import type {Account, PublicClient, WalletClient} from "viem";
import {describe, expect, it, vi} from "vitest";
import {Arbitrage} from "../../src/arbitrage.js";
import type {TxFees} from "../../src/gas.js";
import type {Swap} from "../../src/swapBuilder.js";
import {DIRECTIONS} from "../../src/types.js";
import {ARB, KEEPER, RECEIVER} from "./helpers.js";

const VAULT = "0x476310E34D2810f7d79C43A74E4D79405bd7a925";

const SWAP: Swap = {
  target: RECEIVER,
  approveTarget: RECEIVER,
  swapCalldata: "0x",
  minAmountOut: 1n,
};
const PROFIT_SWAP: Swap = {...SWAP, minAmountOut: 2n};
const FEES: TxFees = {baseFee: 10n, maxFeePerGas: 13n, maxPriorityFeePerGas: 0n};

function arbWith(
  opts: {
    readValue?: unknown;
    simulateReturn?: unknown;
    hasWallet?: boolean;
    gasEstimate?: bigint;
  } = {},
) {
  const readContract = vi.fn().mockResolvedValue(opts.readValue);
  const simulateContract = vi
    .fn()
    .mockResolvedValue(opts.simulateReturn ?? {request: {tag: "req"}});
  const writeContract = vi.fn().mockResolvedValue("0xhash");
  const estimateContractGas = vi.fn().mockResolvedValue(opts.gasEstimate ?? 100_000n);
  const publicClient = {
    readContract,
    simulateContract,
    estimateContractGas,
  } as unknown as PublicClient;
  const walletClient = opts.hasWallet ? ({writeContract} as unknown as WalletClient) : undefined;
  const arb = new Arbitrage(ARB, publicClient, walletClient, {address: KEEPER} as Account);
  return {arb, readContract, simulateContract, writeContract, estimateContractGas};
}

describe("Arbitrage reads", () => {
  it("isKeeper forwards its arg", async () => {
    const {arb, readContract} = arbWith({readValue: true});
    expect(await arb.isKeeper(KEEPER)).toBe(true);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({functionName: "isKeeper", args: [KEEPER]}),
    );
  });

  it("tipBps passes through", async () => {
    const {arb, readContract} = arbWith({readValue: 2_000n});
    expect(await arb.tipBps()).toBe(2_000n);
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({functionName: "tipBps"}));
  });

  it("minProfitBps passes through", async () => {
    const {arb, readContract} = arbWith({readValue: 30n});
    expect(await arb.minProfitBps()).toBe(30n);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({functionName: "minProfitBps"}),
    );
  });

  it("isStakingVault forwards its arg", async () => {
    const {arb, readContract} = arbWith({readValue: true});
    expect(await arb.isStakingVault(VAULT)).toBe(true);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({functionName: "isStakingVault", args: [VAULT]}),
    );
  });

  it("getStakingVaults passes through", async () => {
    const {arb, readContract} = arbWith({readValue: [VAULT]});
    expect(await arb.getStakingVaults()).toEqual([VAULT]);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({functionName: "getStakingVaults"}),
    );
  });
});

describe("Arbitrage writes", () => {
  it.each(DIRECTIONS)("execute(%s).simulate calls that contract function", async (direction) => {
    const {arb, simulateContract} = arbWith();
    await arb.execute(direction, VAULT, RECEIVER, 1_000n, SWAP, 5n, PROFIT_SWAP).simulate(FEES);
    expect(simulateContract).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: direction,
        args: [VAULT, RECEIVER, 1_000n, SWAP, 5n, PROFIT_SWAP],
        account: {address: KEEPER},
      }),
    );
  });

  it("send simulates to build the request, then writes it", async () => {
    const {arb, writeContract} = arbWith({
      hasWallet: true,
      simulateReturn: {request: {tag: "built"}},
    });
    expect(
      await arb.execute("buyAndRedeem", VAULT, RECEIVER, 1_000n, SWAP, 5n, PROFIT_SWAP).send(FEES),
    ).toBe("0xhash");
    expect(writeContract).toHaveBeenCalledWith({tag: "built"});
  });

  it("send refuses without a wallet client (read-only mode)", async () => {
    const {arb} = arbWith({hasWallet: false});
    await expect(
      arb.execute("buyAndRedeem", VAULT, RECEIVER, 1_000n, SWAP, 5n, PROFIT_SWAP).send(FEES),
    ).rejects.toThrow("no wallet client");
  });

  it("simulates and sends at one shared gas limit, estimate plus margin", async () => {
    const {arb, simulateContract, writeContract, estimateContractGas} = arbWith({
      hasWallet: true,
      gasEstimate: 100_000n,
      simulateReturn: {request: {tag: "built"}},
    });
    const plan = arb.execute("buyAndRedeem", VAULT, RECEIVER, 1_000n, SWAP, 5n, PROFIT_SWAP);
    await plan.simulate(FEES);
    await plan.send(FEES);

    // A simulation that does not carry the broadcast's limit and fees cannot rule out an out-of-gas,
    // or a keeper balance too low for them.
    const limit = 125_000n; // 100k estimate + 25% margin
    expect(simulateContract).toHaveBeenCalledTimes(2);
    for (const call of simulateContract.mock.calls)
      expect(call[0]).toEqual(
        expect.objectContaining({gas: limit, maxFeePerGas: 13n, maxPriorityFeePerGas: 0n}),
      );
    expect(writeContract).toHaveBeenCalledWith({tag: "built"});
    // Estimated once for the pair, not once per leg.
    expect(estimateContractGas).toHaveBeenCalledTimes(1);
  });

  it("omits the gas limit and fees in read-only mode rather than estimating", async () => {
    const {arb, simulateContract, estimateContractGas} = arbWith({hasWallet: false});
    await arb
      .execute("buyAndRedeem", VAULT, RECEIVER, 1_000n, SWAP, 5n, PROFIT_SWAP)
      .simulate(FEES);
    expect(estimateContractGas).not.toHaveBeenCalled();
    const [call] = simulateContract.mock.calls[0];
    expect(call).not.toHaveProperty("gas");
    expect(call).not.toHaveProperty("maxFeePerGas");
  });
});
