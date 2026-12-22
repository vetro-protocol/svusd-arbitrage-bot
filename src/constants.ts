import {type Address, zeroAddress} from "viem";
import type {ProductId} from "./products.js";

/** Ethereum mainnet; the bot is mainnet-only, but the aggregator APIs are chain-scoped. */
export const CHAIN_ID = 1;

/** CurveRouterNG (Router v1.2): the swap `target`/`approveTarget` for the native-Curve swap. */
export const CURVE_ROUTER: Address = "0x16C6521Dff6baB339122a0FE25a9116693265353";

/**
 * The deployed Arbitrage contract of each product (one per staking vault); zero until it is deployed.
 * Runtime `ARBITRAGE_ADDRESS_<ID>` (e.g. `ARBITRAGE_ADDRESS_SVETBTC`) overrides it.
 */
export const ARBITRAGE_ADDRESSES: Record<ProductId, Address> = {
  svusd: zeroAddress,
  svetbtc: zeroAddress,
};

/**
 * Flashbots Protect RPC (fast mode: shared with every registered builder). Every live broadcast goes
 * here, never to the public mempool; deliberately not configurable. Protect also refuses to include a
 * transaction that would revert. Reads stay on ETHEREUM_RPC_URL (see src/transport.ts).
 */
export const FLASHBOTS_PROTECT_RPC = "https://rpc.flashbots.net/fast";
