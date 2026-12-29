import type {PublicClient} from "viem";
import type {Config} from "./config.js";

/**
 * EIP-1559 fees for a trade. The builder is paid from the profit, by the contract (`block.coinbase`), so the
 * keeper pays only the base fee: the priority fee is `PRIORITY_FEE_GWEI` (0 by default), and the max fee is the
 * latest base fee plus `BASE_FEE_HEADROOM_BPS`. The keeper's balance must cover `gasLimit * maxFeePerGas`, so a
 * tight max fee is what keeps its ETH float small.
 */
export interface TxFees {
  /** Base fee of the latest block (wei per gas). */
  baseFee: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export type FeeConfig = Pick<Config, "priorityFeeGwei" | "baseFeeHeadroomBps">;

/** Shared by the monitor's gas cost and the executor's cap and broadcast, so they never disagree. */
export async function txFees(client: PublicClient, config: FeeConfig): Promise<TxFees> {
  const {baseFeePerGas} = await client.getBlock({blockTag: "latest"});
  if (baseFeePerGas === null) throw new Error("latest block has no base fee");
  // Not parseGwei: a tiny fee stringifies in exponent form ("1e-7"), which it rejects. Exact to the wei up to 10 gwei.
  const maxPriorityFeePerGas = BigInt(Math.round(config.priorityFeeGwei * 1e9));
  const headroom = (baseFeePerGas * BigInt(config.baseFeeHeadroomBps)) / 10_000n;
  return {
    baseFee: baseFeePerGas,
    maxFeePerGas: baseFeePerGas + headroom + maxPriorityFeePerGas,
    maxPriorityFeePerGas,
  };
}
