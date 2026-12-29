import {
  type Account,
  type Address,
  type Hash,
  type PublicClient,
  parseAbi,
  type WalletClient,
} from "viem";
import type {TxFees} from "./gas.js";
import type {Swap} from "./swapBuilder.js";
import type {Direction} from "./types.js";

const ARBITRAGE_ABI = parseAbi([
  "struct SwapParams { address target; address approveTarget; bytes swapCalldata; uint256 minAmountOut; }",
  "function buyAndRedeem(address stakingVault, address underlying, uint256 amount, SwapParams buy, uint256 minProfit, SwapParams profitSwap) returns (uint256 profit)",
  "function mintAndSell(address stakingVault, address underlying, uint256 amount, SwapParams sell, uint256 minProfit, SwapParams profitSwap) returns (uint256 profit)",
  "function isKeeper(address account) view returns (bool)",
  "function minProfitBps() view returns (uint256)",
  "function tipBps() view returns (uint256)",
  "function isStakingVault(address stakingVault) view returns (bool)",
  "function getStakingVaults() view returns (address[])",
]);

/**
 * Headroom added over the node's gas estimate. The swap's cost tracks Curve pool
 * imbalance, and an imbalanced pool is the only state this bot ever trades in, so an estimate
 * taken a block earlier can undershoot the execution that actually lands.
 */
const GAS_LIMIT_MARGIN_BPS = 2_500n;

/** Thin wrapper over the `Arbitrage` contract. */
export class Arbitrage {
  constructor(
    readonly address: Address,
    private publicClient: PublicClient,
    private walletClient?: WalletClient,
    private account?: Account,
  ) {}

  isKeeper(account: Address): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.address,
      abi: ARBITRAGE_ABI,
      functionName: "isKeeper",
      args: [account],
    });
  }

  /** The live on-chain profit floor (bps of the flash loan). The bot's gate mirrors this. */
  minProfitBps(): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.address,
      abi: ARBITRAGE_ABI,
      functionName: "minProfitBps",
    });
  }

  /** The live share of the profit (bps) that the contract tips to the builder. The bot's gate mirrors this. */
  tipBps(): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.address,
      abi: ARBITRAGE_ABI,
      functionName: "tipBps",
    });
  }

  /** Whether the owner listed `stakingVault`: keepers can trade only listed vaults. */
  isStakingVault(stakingVault: Address): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.address,
      abi: ARBITRAGE_ABI,
      functionName: "isStakingVault",
      args: [stakingVault],
    });
  }

  /** Every staking vault the owner listed. */
  getStakingVaults(): Promise<readonly Address[]> {
    return this.publicClient.readContract({
      address: this.address,
      abi: ARBITRAGE_ABI,
      functionName: "getStakingVaults",
    });
  }

  /**
   * Simulate/send pair over one shared gas limit, resolved once and reused. Both legs must
   * carry the SAME limit: a simulation run without one proves only that the call does not
   * revert, never that it fits the gas the broadcast will supply. Likewise both carry the fees, so the simulation
   * also proves that the keeper's balance covers `gas * maxFeePerGas`.
   */
  execute(
    direction: Direction,
    stakingVault: Address,
    underlying: Address,
    amount: bigint,
    swap: Swap,
    minProfit: bigint,
    profitSwap: Swap,
  ) {
    const call = {
      address: this.address,
      abi: ARBITRAGE_ABI,
      functionName: direction,
      args: [stakingVault, underlying, amount, swap, minProfit, profitSwap],
      account: this.account,
    } as const;

    let limit: Promise<bigint> | undefined;
    const simulate = async (fees: TxFees) => {
      // Limit and fees only constrain a call that is actually sent, so read-only mode skips both.
      if (!this.walletClient) return this.publicClient.simulateContract(call);
      limit ??= this.withMargin(this.publicClient.estimateContractGas(call));
      const {maxFeePerGas, maxPriorityFeePerGas} = fees;
      return this.publicClient.simulateContract({
        ...call,
        gas: await limit,
        maxFeePerGas,
        maxPriorityFeePerGas,
      });
    };
    const send = async (fees: TxFees): Promise<Hash> => {
      if (!this.walletClient)
        throw new Error("Arbitrage.execute: no wallet client (read-only mode)");
      const {request} = await simulate(fees);
      // biome-ignore lint/suspicious/noExplicitAny: request type is the simulate union
      return this.walletClient.writeContract(request as any);
    };
    return {simulate, send};
  }

  private async withMargin(estimate: Promise<bigint>): Promise<bigint> {
    return ((await estimate) * (10_000n + GAS_LIMIT_MARGIN_BPS)) / 10_000n;
  }
}
