# sVUSD Arbitrage Bot

A keeper bot that buys **sVUSD** below its value and redeems it to **USDC**, all in one transaction. A
flash loan pays for the trade, so the bot needs no reserves. If the trade does not make a profit, the
transaction reverts.

## How it works

| Step | Call | Notes |
| --- | --- | --- |
| 1. Borrow | `Morpho.flashLoan` | USDC. No fee. |
| 2. Buy | Curve `USDC → crvUSD → sVUSD` | sVUSD must trade below its value. |
| 3. Unstake | `StakingVault.redeem` | sVUSD → VUSD. The vault must whitelist the contract. |
| 4. Redeem | `Gateway.redeem` | VUSD → USDC, less the redeem fee. The Gateway must whitelist the contract. |
| 5. Repay | Morpho takes back the loan | The profit goes to the beneficiary. |

The sVUSD pool is thin, so price impact limits the trade size.

## Contract

[`Arbitrage`](contracts/Arbitrage.sol) is immutable.

- **Keeper:** can only trade. Each trade must make at least `minProfitBps`.
- **Owner:** controls keepers, beneficiary, `minProfitBps` and `sweep`.
- **Swaps** are calldata that the keeper supplies. They cannot target the vault, VUSD, USDC, the
  Gateway, Morpho or the contract itself.

**Risk to know:** the contract can skip the vault cooldown. A stolen keeper key can use a hostile swap
target to sell its own sVUSD to the contract, and so skip the cooldown too. It must pay at least
`minProfitBps` each time, so keep `minProfitBps > 0`. To stop it, remove the keeper or the whitelist
entries.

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

## Deploy (Render)

[`render.yaml`](render.yaml) is a one-service blueprint: a single `web` instance
that runs the poll loop and serves `GET /status` for the health check.

- **One instance, always.** The bot signs from a single EOA, so `numInstances` is
  pinned to `1` and must stay there; a second instance would double-broadcast on
  the same nonce.
- **Health check.** `/status` returns `200` with a JSON snapshot (mode, tick count,
  last error) while the loop is live, and `503` if a tick hangs, so
  Render restarts a stalled keeper. The body carries no key or RPC URL, so it is
  safe on the public URL.
- **Secrets** (`ETHEREUM_RPC_URL`, `PRIVATE_KEY`) are `sync:false`: set them in the Render
  dashboard, never in git. `ARBITRAGE_ADDRESS` defaults from `src/constants.ts`; set it (also
  `sync:false`) only to override that default, e.g. a redeploy.
- **Operational toggles** (`TX_MODE`, `PAUSED`) are also `sync:false`, so they are
  dashboard-owned and a deploy never reverts a hand-flip. Both default safe when
  unset (dry-run, unpaused); set `TX_MODE=live` once you have watched a dry-run tick.

