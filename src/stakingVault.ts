import {type Address, type PublicClient, parseAbi} from "viem";

const VAULT_ABI = parseAbi([
  "function previewDeposit(uint256 assets) view returns (uint256)",
  "function previewRedeem(uint256 shares) view returns (uint256)",
  "function cooldownEnabled() view returns (bool)",
  "function instantWithdrawWhitelist(address account) view returns (bool)",
]);

/** Reader for a Vetro `StakingVault` (ERC4626 with a cooldown). */
export class StakingVault {
  constructor(
    private address: Address,
    private client: PublicClient,
  ) {}

  /** Shares for `assets` of the pegged token. */
  previewDeposit(assets: bigint): Promise<bigint> {
    return this.client.readContract({
      address: this.address,
      abi: VAULT_ABI,
      functionName: "previewDeposit",
      args: [assets],
    });
  }

  /** Pegged token amount for `shares`. */
  previewRedeem(shares: bigint): Promise<bigint> {
    return this.client.readContract({
      address: this.address,
      abi: VAULT_ABI,
      functionName: "previewRedeem",
      args: [shares],
    });
  }

  /** Not `maxRedeem > 0`: that is also 0 for a whitelisted account that holds no shares. */
  async canInstantRedeem(account: Address): Promise<boolean> {
    const [cooldownEnabled, whitelisted] = await Promise.all([
      this.client.readContract({
        address: this.address,
        abi: VAULT_ABI,
        functionName: "cooldownEnabled",
      }),
      this.client.readContract({
        address: this.address,
        abi: VAULT_ABI,
        functionName: "instantWithdrawWhitelist",
        args: [account],
      }),
    ]);
    return !cooldownEnabled || whitelisted;
  }
}
