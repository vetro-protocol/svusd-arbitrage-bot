# Deploying Arbitrage (mainnet)

Read [README.md](README.md) for the mechanism and the risks.

## 0. Wind down SVusdArbitrage (first deployment only)

The new bot cannot settle the positions of the old contract
(`0x2B66E41fE0Be93c7f68B8fB2F2d9274f2Bc73aE6`). Do these steps **before** you deploy the new bot:

1. On the old bot, set `MAX_TX_SPEND_VUSD=0`. This stops new positions, but settles continue. Do not use
   `PAUSED`, because it also stops settles.
2. Wait until `openRequestIds()` is empty.
3. The owner sweeps all VUSD from the old contract.

## 1. Choose the addresses

| Role | Who | Powers |
| --- | --- | --- |
| `OWNER` | a Safe | `sweep`, `addKeeper`/`removeKeeper`, `addStakingVault`/`removeStakingVault`, `updateBeneficiary`, `updateMinProfitBps`, `updateTipBps` |
| `BENEFICIARY` | a Safe | receives the profit, in WETH (plus a little unswapped underlying) |
| `KEEPER` | the bot's hot EOA | `buyAndRedeem` and `mintAndSell` only |
| deployer | an EOA with gas | none |

Never make the keeper the owner: assume that the hot key can be stolen.

## 2. Rehearse (no broadcast)

```sh
forge test
npm run typecheck && npm test && npm run rehearse

# sVUSD (Gateway 0xDaD503f8B9d42bb7af3AfC588358D30163e4416F), svetBTC (Gateway 0xCBA2Ffa0AC52d7871a4221a871793Eb788013faB)
export STAKING_VAULTS=0x476310E34D2810f7d79C43A74E4D79405bd7a925,0x0cB9D84d4bcEc8d3D5B2d99a6F07f4605325987e
export BENEFICIARY=0x... KEEPER=0x... OWNER=0x...
export DEPLOY_MIN_PROFIT_BPS=30   # must be > 0 (the contract rejects 0)
export DEPLOY_TIP_BPS=2000        # share of the profit tipped to the builder, 0-10000 (default 2000)
forge script script/Deploy.s.sol:Deploy --rpc-url "$ETHEREUM_RPC_URL"
```

Make sure that the script prints the correct values, including each vault's pegged token and Gateway.

Deploy one contract for every product: it lists the vaults in `STAKING_VAULTS`, and one bot runs all of them from
the one `KEEPER`, one after another. To add a product later, the owner calls `addStakingVault(vault)`, and then
step 4 applies to that vault.

## 3. Deploy and verify

```sh
forge script script/Deploy.s.sol:Deploy --rpc-url "$ETHEREUM_RPC_URL" \
  --private-key "$DEPLOYER_KEY" --broadcast --verify --etherscan-api-key "$ETHERSCAN_API_KEY"
```

## 4. Whitelist (governance)

For **each** listed vault: `mintAndSell` works immediately. `buyAndRedeem` does not work until both are done:

| Caller | Call |
| --- | --- |
| StakingVault owner | `stakingVault.updateInstantWithdrawWhitelist(arbitrage, true)` |
| Gateway `MAINTAINER_ROLE` | `gateway.addToInstantRedeemWhitelist(arbitrage)` |

## 5. Go live

1. Set `ARBITRAGE_ADDRESS` in `src/constants.ts` and commit it. Remove any old `ARBITRAGE_ADDRESS_<PRODUCT>`
   override in Render (the bot refuses them), and any old `ARBITRAGE_ADDRESS` override that points at an older
   contract. The bot refuses to start if the contract does not list a product's vault (`isStakingVault`).
2. Send ETH to the keeper for gas. The keeper pays only the base fee, because the contract tips the builder from
   the profit. Its balance must still cover one transaction's `gas limit × max fee`: about
   `GAS_UNITS × 1.25 (gas limit margin) × MAX_GAS_PRICE_GWEI`. That is about 0.075 ETH at 1.5M gas and 40 gwei.
   Each trade spends only `gas used × base fee`, so top up now and then.
3. Run with `PRIVATE_KEY` set and `TX_MODE=dry-run`. Watch at least one tick.
4. Set `TX_MODE=live`.

Live trades are always sent privately through Flashbots Protect (mainnet only); there is no public-mempool path.
They carry a priority fee of 0 (`PRIORITY_FEE_GWEI`): the builder is paid by the contract's `tipBps` transfer to
`block.coinbase`. If trades are not included, raise `tipBps` (`updateTipBps`, owner) or set a small
`PRIORITY_FEE_GWEI`.

The bot is quiet when there is no profitable trade. This is correct.

To stop the bot, set `PAUSED=true`. To disable the contract, remove the whitelist entries of every vault. To stop
trading one vault, the owner calls `removeStakingVault`.
