import {type Address, type PublicClient, parseAbi} from "viem";

const GATEWAY_ABI = parseAbi([
  "function previewRedeem(address tokenOut, uint256 peggedTokenIn) view returns (uint256)",
  "function withdrawalDelayEnabled() view returns (bool)",
  "function isInstantRedeemWhitelisted(address account) view returns (bool)",
]);

/** Reader for a Vetro `Gateway` (pegged token -> underlying). */
export class Gateway {
  constructor(
    private address: Address,
    private client: PublicClient,
  ) {}

  /** `tokenOut` amount for `peggedTokenIn`, redeem fee included. */
  previewRedeem(tokenOut: Address, peggedTokenIn: bigint): Promise<bigint> {
    return this.client.readContract({
      address: this.address,
      abi: GATEWAY_ABI,
      functionName: "previewRedeem",
      args: [tokenOut, peggedTokenIn],
    });
  }

  async canInstantRedeem(account: Address): Promise<boolean> {
    const [delayEnabled, whitelisted] = await Promise.all([
      this.client.readContract({
        address: this.address,
        abi: GATEWAY_ABI,
        functionName: "withdrawalDelayEnabled",
      }),
      this.client.readContract({
        address: this.address,
        abi: GATEWAY_ABI,
        functionName: "isInstantRedeemWhitelisted",
        args: [account],
      }),
    ]);
    return !delayEnabled || whitelisted;
  }
}
