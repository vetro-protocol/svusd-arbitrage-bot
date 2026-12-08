import {type Address, parseUnits, zeroAddress} from "viem";

/** Ethereum mainnet; the bot is mainnet-only, but the aggregator APIs are chain-scoped. */
export const CHAIN_ID = 1;

export const SVUSD_ADDRESS: Address = "0x476310E34D2810f7d79C43A74E4D79405bd7a925";
export const CRVUSD_ADDRESS: Address = "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E";
/** The token that the bot flash-loans and takes profit in. */
export const USDC_ADDRESS: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
export const USDC_DECIMALS = 6;

/** Vetro Gateway: VUSD <-> USDC. */
export const GATEWAY_ADDRESS: Address = "0xDaD503f8B9d42bb7af3AfC588358D30163e4416F";

/** Chainlink ETH/USD feed (8 decimals), to price gas. */
export const ETH_USD_FEED: Address = "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419";

/** Flash loan sizes that the bot simulates each poll (USDC base units). */
export const PROBE_AMOUNTS = ["1000", "5000", "10000", "25000"].map((x) =>
  parseUnits(x, USDC_DECIMALS),
);

/** CurveRouterNG (Router v1.2): the swap `target`/`approveTarget` for the native-Curve swap. */
export const CURVE_ROUTER: Address = "0x16C6521Dff6baB339122a0FE25a9116693265353";

/** The deployed Arbitrage contract; zero until it is deployed. Runtime `ARBITRAGE_ADDRESS` overrides it. */
export const ARBITRAGE_ADDRESS: Address = zeroAddress;
