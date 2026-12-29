// StakingVault and Gateway: the quotes, and whether an account can redeem instantly.

import type {PublicClient} from "viem";
import {describe, expect, it, vi} from "vitest";
import {Gateway} from "../../src/gateway.js";
import {StakingVault} from "../../src/stakingVault.js";
import {ARB, RECEIVER} from "./helpers.js";

type ReadArgs = {functionName: string; args?: readonly unknown[]};

function clientWith(reads: Record<string, unknown>) {
  const readContract = vi.fn((p: ReadArgs) => Promise.resolve(reads[p.functionName]));
  return {client: {readContract} as unknown as PublicClient, readContract};
}

// [delay on, whitelisted, can redeem instantly]
const CASES = [
  [true, true, true],
  [true, false, false],
  [false, true, true],
  [false, false, true],
] as const;

describe("StakingVault", () => {
  it("previewDeposit forwards the assets", async () => {
    const {client, readContract} = clientWith({previewDeposit: 990n});
    expect(await new StakingVault(RECEIVER, client).previewDeposit(1_000n)).toBe(990n);
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({args: [1_000n]}));
  });

  it("previewRedeem forwards the shares", async () => {
    const {client, readContract} = clientWith({previewRedeem: 1_010n});
    expect(await new StakingVault(RECEIVER, client).previewRedeem(1_000n)).toBe(1_010n);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({address: RECEIVER, args: [1_000n]}),
    );
  });

  it.each(CASES)("cooldown=%s whitelisted=%s -> instant=%s", async (delay, whitelisted, want) => {
    const {client, readContract} = clientWith({
      cooldownEnabled: delay,
      instantWithdrawWhitelist: whitelisted,
    });
    expect(await new StakingVault(RECEIVER, client).canInstantRedeem(ARB)).toBe(want);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({functionName: "instantWithdrawWhitelist", args: [ARB]}),
    );
  });
});

describe("Gateway", () => {
  it("previewDeposit forwards the token and amount", async () => {
    const {client, readContract} = clientWith({previewDeposit: 999n});
    expect(await new Gateway(RECEIVER, client).previewDeposit(ARB, 1_000n)).toBe(999n);
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({args: [ARB, 1_000n]}));
  });

  it("previewRedeem forwards the token and amount", async () => {
    const {client, readContract} = clientWith({previewRedeem: 999n});
    expect(await new Gateway(RECEIVER, client).previewRedeem(ARB, 1_000n)).toBe(999n);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({address: RECEIVER, args: [ARB, 1_000n]}),
    );
  });

  it.each(CASES)("delay=%s whitelisted=%s -> instant=%s", async (delay, whitelisted, want) => {
    const {client, readContract} = clientWith({
      withdrawalDelayEnabled: delay,
      isInstantRedeemWhitelisted: whitelisted,
    });
    expect(await new Gateway(RECEIVER, client).canInstantRedeem(ARB)).toBe(want);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({functionName: "isInstantRedeemWhitelisted", args: [ARB]}),
    );
  });
});
