import {describe, expect, it} from "vitest";
import {
  buyRoute,
  PRODUCT_IDS,
  PRODUCTS,
  profitRoute,
  SVETBTC_PRODUCT,
  SVUSD_PRODUCT,
  sellRoute,
} from "../../src/products.js";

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

describe("svetBTC", () => {
  const {underlying, stakingVault, buyHops, weth} = SVETBTC_PRODUCT;

  it("sells through its single pool in reverse", () => {
    expect(sellRoute(SVETBTC_PRODUCT)).toEqual({
      tokenIn: stakingVault,
      tokenOut: underlying.address,
      hops: [{...buyHops[0], i: 1, j: 0, tokenOut: underlying.address}],
    });
  });

  it("swaps the WBTC profit to WETH", () => {
    const route = profitRoute(SVETBTC_PRODUCT);
    expect(route).toMatchObject({tokenIn: underlying.address, tokenOut: weth});
    expect(route.hops).toMatchObject([{i: 1, j: 2, tokenOut: weth}]);
  });

  it("sizes in 8-decimal WBTC, within its max size", () => {
    expect(underlying.decimals).toBe(8);
    for (const x of SVETBTC_PRODUCT.probeAmounts)
      expect(x).toBeLessThanOrEqual(SVETBTC_PRODUCT.maxSize);
  });
});

describe("PRODUCTS", () => {
  it("has unique ids and vaults", () => {
    expect(new Set(PRODUCT_IDS).size).toBe(PRODUCTS.length);
    expect(new Set(PRODUCTS.map((p) => p.stakingVault)).size).toBe(PRODUCTS.length);
  });
});
