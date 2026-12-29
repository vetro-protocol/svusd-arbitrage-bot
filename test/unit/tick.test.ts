// runRound: products tick strictly one after another (one keeper EOA = one nonce stream).

import {describe, expect, it} from "vitest";
import {SVETBTC_PRODUCT, SVUSD_PRODUCT} from "../../src/products.js";
import {runRound, type TickDeps} from "../../src/tick.js";

const deps = (product: TickDeps["product"]) => ({product}) as TickDeps;

describe("runRound", () => {
  it("starts a product's tick only after the previous one settles", async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const tick = async ({product}: TickDeps) => {
      events.push(`start ${product.id}`);
      if (product.id === "svusd") await gate; // a live trade waiting to be mined
      events.push(`end ${product.id}`);
    };

    const round = runRound([deps(SVUSD_PRODUCT), deps(SVETBTC_PRODUCT)], tick);
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(["start svusd"]);

    release();
    await round;
    expect(events).toEqual(["start svusd", "end svusd", "start svetbtc", "end svetbtc"]);
  });
});
