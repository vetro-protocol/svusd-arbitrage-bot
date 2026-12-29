import {type Address, zeroAddress} from "viem";

/** Ethereum mainnet; the bot is mainnet-only, but the aggregator APIs are chain-scoped. */
export const CHAIN_ID = 1;

/** CurveRouterNG (Router v1.2): the swap `target`/`approveTarget` for the native-Curve swap. */
export const CURVE_ROUTER: Address = "0x16C6521Dff6baB339122a0FE25a9116693265353";

/**
 * The deployed Arbitrage contract, shared by every product (its owner lists the staking vaults it may
 * trade); zero until it is deployed. Runtime `ARBITRAGE_ADDRESS` overrides it.
 */
export const ARBITRAGE_ADDRESS: Address = zeroAddress;

/**
 * Flashbots Protect RPC (fast mode: shared with every registered builder). Every live broadcast goes
 * here, never to the public mempool; deliberately not configurable. Protect also refuses to include a
 * transaction that would revert. Reads stay on ETHEREUM_RPC_URL (see src/transport.ts).
 */
export const FLASHBOTS_PROTECT_RPC = "https://rpc.flashbots.net/fast";
