import {type Address, zeroAddress} from "viem";

/** Ethereum mainnet; the bot is mainnet-only, but the aggregator APIs are chain-scoped. */
export const CHAIN_ID = 1;

/** CurveRouterNG (Router v1.2): the swap `target`/`approveTarget` for the native-Curve swap. */
export const CURVE_ROUTER: Address = "0x16C6521Dff6baB339122a0FE25a9116693265353";

/** The deployed Arbitrage contract; zero until it is deployed. Runtime `ARBITRAGE_ADDRESS` overrides it. */
export const ARBITRAGE_ADDRESS: Address = zeroAddress;
