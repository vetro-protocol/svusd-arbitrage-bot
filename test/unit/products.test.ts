import {describe, expect, it} from "vitest";
import {buyRoute, SVUSD_PRODUCT, sellRoute} from "../../src/products.js";

const {underlying, stakingVault, buyHops} = SVUSD_PRODUCT;

describe("routes", () => {
  it("buys with the underlying", () => {
    const route = buyRoute(SVUSD_PRODUCT);
    expect(route).toEqual({tokenIn: underlying.address, tokenOut: stakingVault, hops: buyHops});
  });

  it("sells through the same pools in reverse", () => {
    const route = sellRoute(SVUSD_PRODUCT);
    expect(route.tokenIn).toBe(stakingVault);
    expect(route.tokenOut).toBe(underlying.address);
    expect(route.hops).toEqual([
      {...buyHops[1], i: 1, j: 0, tokenOut: buyHops[0].tokenOut},
      {...buyHops[0], i: 1, j: 0, tokenOut: underlying.address},
    ]);
  });
});
