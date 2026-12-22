// buildCurveSwap: the Curve router calldata the contract executes.

import {decodeFunctionData, zeroAddress} from "viem";
import {describe, expect, it} from "vitest";
import {CURVE_ROUTER} from "../../src/constants.js";
import {buyRoute, SVUSD_PRODUCT} from "../../src/products.js";
import {buildCurveSwap, ROUTER_ABI} from "../../src/swapBuilder.js";
import {RECEIVER} from "./helpers.js";

const {underlying, buyHops: hops, stakingVault} = SVUSD_PRODUCT;

function build(over: {amountIn?: bigint; minAmountOut?: bigint} = {}) {
  return buildCurveSwap({
    route: buyRoute(SVUSD_PRODUCT),
    amountIn: 1_000n,
    minAmountOut: 950n,
    receiver: RECEIVER,
    ...over,
  });
}

describe("buildCurveSwap", () => {
  it("targets the Curve router and stamps the floor as minAmountOut", () => {
    const swap = build();
    expect(swap.target).toBe(CURVE_ROUTER);
    expect(swap.approveTarget).toBe(CURVE_ROUTER);
    expect(swap.minAmountOut).toBe(950n);
  });

  it("encodes exchange() with the zero-padded route", () => {
    const {args} = decodeFunctionData({abi: ROUTER_ABI, data: build().swapCalldata});
    expect(args[0]).toEqual([
      underlying.address,
      hops[0].pool,
      hops[0].tokenOut,
      hops[1].pool,
      stakingVault,
      ...Array(6).fill(zeroAddress),
    ]);
    expect(args[1]).toEqual([
      [0n, 1n, 1n, 1n, 2n],
      [0n, 1n, 1n, 1n, 2n],
      ...Array(3).fill([0n, 0n, 0n, 0n, 0n]),
    ]);
    expect(args[2]).toBe(1_000n);
    expect(args[3]).toBe(950n);
    expect(args[4]).toEqual([hops[0].pool, hops[1].pool, ...Array(3).fill(zeroAddress)]);
    expect(args[5]).toBe(RECEIVER);
  });

  it("rejects non-positive amounts", () => {
    expect(() => build({amountIn: 0n})).toThrow();
    expect(() => build({minAmountOut: 0n})).toThrow();
  });
});
