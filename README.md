# Vetro Arbitrage Bot

A keeper bot that arbitrages a Vetro staked token (**sVUSD**) between its value and its Curve price,
in one transaction. A flash loan of the underlying (**USDC**) pays for the trade, so the bot needs no
reserves. If the trade does not make a profit, the transaction reverts.

## How it works

Each trade borrows USDC from Morpho (no fee) and repays it. Then it swaps the profit to WETH, tips `tipBps` of it in
ETH to the block builder (`block.coinbase`), and sends the rest to the beneficiary. Each tick, the bot quotes both
directions:

| sVUSD price | Function | Steps |
| --- | --- | --- |
| Below value | `buyAndRedeem` | Buy sVUSD on Curve → `StakingVault.redeem` → `Gateway.redeem` |
| Above value | `mintAndSell` | `Gateway.deposit` → `StakingVault.deposit` → sell sVUSD on Curve |

- `buyAndRedeem` needs instant redemptions, so the vault and the Gateway must both whitelist the contract.
  `mintAndSell` needs no whitelist.
- `mintAndSell` leaves a very small quantity of sVUSD (0.1 bps of the trade) in the contract. The owner
  can `sweep` it. Vault yield changes the number of shares that a deposit mints, so the bot cannot know
  the exact number before it sends the transaction.
- The sVUSD pool is thin, so price impact limits the trade size.
- **Gas:** the builder is paid from the profit, so transactions carry a priority fee of 0 and a max fee just above
  the base fee. The keeper needs ETH only for the base fee of one transaction.
- **Profit swap:** the bot builds the USDC → WETH calldata (Curve tricryptoUSDC, or an aggregator when enabled)
  for the contract's minimum profit. The small extra profit above that goes to the beneficiary in USDC.

## Contract

[`Arbitrage`](contracts/Arbitrage.sol) is generic: one instance serves every Vetro staking vault that its owner
lists (`addStakingVault` / `removeStakingVault`). The keeper names the vault on each call, and the contract refuses
a vault that is not listed: otherwise a stolen keeper key could pass a fake vault and get past the swap target
checks. The swap may not call any listed vault, its pegged token or its Gateway. The code is immutable.

## Products

The bot runs every product in [`src/products.ts`](src/products.ts) (`PRODUCTS`, default `svusd,svetbtc`) from one
keeper EOA. Each round ticks the products one after another, so a pending trade of one product blocks the
next: there is one nonce stream. All products trade through one contract (`ARBITRAGE_ADDRESS`); without one the
bot runs monitor-only. The bot refuses to start if the contract does not list a product's vault.

| Product | Underlying | Curve venue | Gas priced with |
| --- | --- | --- | --- |
| sVUSD | USDC | USDC/crvUSD → crvUSD/sVUSD | Chainlink ETH/USD |
| svetBTC | WBTC | WBTC/svetBTC | Chainlink ETH/BTC |

The WBTC/svetBTC pool is very small, so svetBTC trades are small too (probes up to 0.02 WBTC, max 0.05).

- **Keeper:** can only trade. Each trade must make at least `minProfitBps`, which cannot be 0.
- **Owner:** controls keepers, beneficiary, `minProfitBps`, `tipBps` and `sweep`.
- **Swaps** (the trade and the profit swap) are calldata that the keeper supplies. They cannot target the vault,
  the pegged token, the underlying, the Gateway, Morpho, WETH or the contract itself.

**Risk to know:** the contract can skip the vault cooldown. A stolen keeper key can use a hostile swap
target to sell its own sVUSD to the contract, and so skip the cooldown too. It must pay at least
`minProfitBps` each time, which is why the contract rejects 0. To stop it, remove the keeper or the whitelist
entries.

## Add a product

1. List the vault on the contract (`addStakingVault`, owner) and whitelist the contract on the vault and its
   Gateway (see [DEPLOY.md](DEPLOY.md)).
2. Add a `Product` to [`src/products.ts`](src/products.ts): addresses, decimals, route, price feed and sizes.
3. Select the product in [`src/index.ts`](src/index.ts).

## Quick start (dry-run monitor)

```bash
npm install
cp .env.example .env
# set ETHEREUM_RPC_URL; leave PRIVATE_KEY empty for dry-run
npm run dev
```

The monitor quotes the real pools each tick and flags profitable opportunities; it
never submits a transaction. `npm run typecheck` and `npm run build` must pass, and
`forge test` runs the contract's fork suite against mainnet. `npm run rehearse` runs the full
bot against an anvil fork.

## Stress tests

Two layers check that, under stress, the bot either trades at a profit or does nothing. It must never
broadcast a trade that loses or reverts, crash the loop, or go past its size and attempt limits.

- **`npm run test:stress`** (part of `npm test`, no RPC): [`test/unit/stress/`](test/unit/stress/) runs the real
  bot against a simulated chain ([`market.ts`](test/unit/stress/market.ts)): a constant-product sVUSD pool at
  any peg and depth, the vault, the Gateway, the price feed, the base fee and a model of the contract.
  - `peg`: depegs from 0.8 to 1.25 at 4 pool depths, checked against a brute-force best size.
  - `gas`: the monitor's gate and the executor's cap agree at every base fee, plus spikes and a keeper
    without enough ETH.
  - `adversarial`: front-runs, sandwiches, attempts that revert at every size, yield mid-tick and
    drained pools.
  - `infra`: seeded RPC faults (rejects, garbage values, hangs), a bad ETH price and broken or lying
    aggregators.
- **`npm run stress`** (needs `ETHEREUM_RPC_URL` and Foundry): [`scripts/stress.mts`](scripts/stress.mts) runs the
  same kinds of scenario on an anvil mainnet fork, against the real pools and contract. Every scenario starts
  from one snapshot, and the run ends with a summary table. Push sizes are tunables at the top of the script.

Tests marked `it.fails` pin a **known gap**. The test fails today, and once the gap is fixed, turn it into `it`.

## Deploy (Render)

[`render.yaml`](render.yaml) is a one-service blueprint: a single `web` instance
that runs the poll loop and serves `GET /status` for the health check.

- **One instance for each keeper EOA.** The bot signs from a single EOA, so `numInstances` is
  pinned to `1` and must stay there; a second instance would double-broadcast on
  the same nonce.
- **Health check.** `/status` returns `200` with a JSON snapshot (mode, tick count,
  last error) while the loop is live, and `503` if a tick hangs, so
  Render restarts a stalled keeper. The body carries no key or RPC URL, so it is
  safe on the public URL.
- **Secrets** (`ETHEREUM_RPC_URL`, `PRIVATE_KEY`) are `sync:false`: set them in the Render
  dashboard, never in git. `ARBITRAGE_ADDRESS` defaults from `src/constants.ts`; set it (also `sync:false`)
  only to override that default, e.g. a redeploy.
- **Private broadcast.** Live trades are always sent privately through Flashbots Protect (mainnet only); there is no public-mempool path.
- **Operational toggles** (`TX_MODE`, `PAUSED`) are also `sync:false`, so they are
  dashboard-owned and a deploy never reverts a hand-flip. Both default safe when
  unset (dry-run, unpaused); set `TX_MODE=live` once you have watched a dry-run tick.

