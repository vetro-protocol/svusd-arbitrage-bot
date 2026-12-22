import {zeroAddress} from "viem";
import {z} from "zod";
import {ARBITRAGE_ADDRESSES as DEFAULT_ARBITRAGE_ADDRESSES} from "./constants.js";
import {PRODUCT_IDS, type ProductId} from "./products.js";

export interface Config {
  rpcUrl: string;
  /**
   * Broadcast gate. "dry-run" (default) simulates every send and never
   * broadcasts; "live" broadcasts, and is only reachable with a key + address.
   */
  txMode: "dry-run" | "live";
  /** Kill switch: when true the executor simulates but refuses to broadcast. */
  paused: boolean;
  privateKey?: string;
  /** Products the bot runs, in tick order (`PRODUCTS`, default all). */
  products: ProductId[];
  /**
   * Deployed contract of each product: `ARBITRAGE_ADDRESS_<ID>` override, else the constants default.
   * A product without one runs monitor-only.
   */
  arbitrageAddresses: Partial<Record<ProductId, string>>;
  /** Discount of the quoted output AND of the quoted profit, in bps. The profit floor is the tighter one. */
  slippageBps: number;

  /**
   * Profit floor (bps of the flash loan), used only when no contract address is set. With a
   * contract, the bot reads its `minProfitBps` each tick, and does not scan if that read fails.
   */
  minProfitBps: number;
  /**
   * Share of the profit the contract tips to the builder (bps), used only when no contract address is set. With a
   * contract, the bot reads its `tipBps` each tick.
   */
  tipBps: number;
  /** Measured gas units for one trade; the live gas cost scales it. */
  gasUnits: number;
  /** Cap on the max fee per gas the keeper may pay. */
  maxGasPriceGwei: number;
  /** Priority fee of a trade. The contract tips the builder from the profit, so it is 0 by default. */
  priorityFeeGwei: number;
  /** Max fee per gas above the latest base fee, in bps. The keeper's balance must cover gas limit x max fee. */
  baseFeeHeadroomBps: number;

  pollIntervalMs: number;

  /**
   * When true, quote DEX aggregators (in addition to native Curve) for the swap and take the
   * best fill. Off by default: sVUSD trades only on Curve today, so aggregators mostly return
   * no route; this is forward-readiness for when sVUSD lists on more venues.
   */
  enableAggregators: boolean;
  oneinchApiKey?: string;
  lifiApiKey?: string;

  /** Port the /status health server binds. Render injects PORT; defaults to 10000 locally. */
  port: number;
  /** Idle window before /status reports 503; must exceed the slowest tick (a live tx mining). */
  healthStaleMs: number;
}

/**
 * Above the time one round can take: products tick one after another, and each may wait out viem's
 * 180 s receipt timeout for a pending trade. So that a pending trade does not cause a restart.
 */
const MIN_HEALTH_STALE_MS = 60_000 + 180_000 * PRODUCT_IDS.length;

/** 32-byte hex, with or without the 0x prefix. */
const PRIVATE_KEY_HEX = /^(0x)?[0-9a-fA-F]{64}$/;

/** Treat an empty or whitespace-only env value as unset, so defaults apply. */
const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

/** A positive-integer env var with a default; empty and unset fall back to `def`. Rejects <= 0 so a
 *  fat-fingered poll interval can't tight-loop and a bad gas cap can't freeze or unbound broadcasting. */
const intEnv = (def: number) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(def));

/** A bps env var, bounded to [0, max]; keeps slippage/floor knobs from being set to nonsense. */
const bpsEnv = (def: number, max = 10_000) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(max).default(def));

/** A product's contract: env override, else the committed constants default. Empty or the zero
 *  address (not yet deployed) resolves to unset, so that product runs monitor-only, and live mode
 *  with no contract at all is rejected below rather than pointing the bot at a dead address. */
function resolveArbitrageAddress(id: ProductId, override: string | undefined): string | undefined {
  const addr = override ?? DEFAULT_ARBITRAGE_ADDRESSES[id];
  return addr && addr !== zeroAddress ? addr : undefined;
}

const addressEnvKey = (id: ProductId) => `ARBITRAGE_ADDRESS_${id.toUpperCase()}`;

const optionalString = z.preprocess(emptyToUndefined, z.string().trim().optional());

/** `PRODUCTS`: a comma list of product ids; default all. Duplicates are dropped, order is kept. */
const productsEnv = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .default(PRODUCT_IDS.join(","))
    .transform((v) => [
      ...new Set(
        v
          .split(",")
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean),
      ),
    ])
    .pipe(
      z
        .array(z.enum(PRODUCT_IDS as [ProductId, ...ProductId[]]))
        .min(1, `must name at least one of ${PRODUCT_IDS.join(", ")}`),
    ),
);

type AddressEnv = Partial<Record<`ARBITRAGE_ADDRESS_${Uppercase<ProductId>}`, string>>;

function resolveArbitrageAddresses(env: AddressEnv, ids: ProductId[]) {
  const out: Partial<Record<ProductId, string>> = {};
  for (const id of ids) {
    const key = `ARBITRAGE_ADDRESS_${id.toUpperCase() as Uppercase<ProductId>}` as const;
    const addr = resolveArbitrageAddress(id, env[key]);
    if (addr) out[id] = addr;
  }
  return out;
}

const EnvSchema = z
  .object({
    ETHEREUM_RPC_URL: z.string().min(1, "required"),
    PRIVATE_KEY: z.preprocess(
      emptyToUndefined,
      z.string().trim().regex(PRIVATE_KEY_HEX, "must be a 32-byte hex key").optional(),
    ),
    // Legacy single-product override: refused, so a stale sVUSD address can't be applied to the wrong product.
    ARBITRAGE_ADDRESS: optionalString.refine((v) => v === undefined, {
      message: `no longer read: set ${PRODUCT_IDS.map(addressEnvKey).join(" / ")} instead`,
    }),
    ARBITRAGE_ADDRESS_SVUSD: optionalString,
    ARBITRAGE_ADDRESS_SVETBTC: optionalString,
    PRODUCTS: productsEnv,
    MIN_PROFIT_BPS: bpsEnv(0),
    TIP_BPS: bpsEnv(2000),
    // Measured on a mainnet fork (npm run rehearse).
    GAS_UNITS: intEnv(1_500_000),
    MAX_GAS_PRICE_GWEI: intEnv(40),
    // Fractional gwei is fine (e.g. 0.05), capped so a fat-finger can't burn the keeper's float.
    PRIORITY_FEE_GWEI: z.preprocess(emptyToUndefined, z.coerce.number().min(0).max(10).default(0)),
    // 2500 bps covers two blocks of maximal base fee growth (+12.5% each).
    BASE_FEE_HEADROOM_BPS: bpsEnv(2500),
    POLL_INTERVAL_MS: intEnv(15_000),
    PORT: intEnv(10000),
    HEALTH_STALE_MS: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().optional()),
    TX_MODE: z.preprocess(emptyToUndefined, z.enum(["dry-run", "live"]).default("dry-run")),
    PAUSED: z
      .preprocess(emptyToUndefined, z.string().default("false"))
      .transform((v) => v.toLowerCase() === "true" || v === "1"),
    // Swap slippage tolerance, capped at 20% so a fat-finger can't silently gut sandwich protection.
    SLIPPAGE_BPS: bpsEnv(50, 2000),
    ENABLE_AGGREGATORS: z
      .preprocess(emptyToUndefined, z.string().default("false"))
      .transform((v) => v.toLowerCase() === "true" || v === "1"),
    ONEINCH_API_KEY: z.preprocess(emptyToUndefined, z.string().trim().optional()),
    LIFI_API_KEY: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  })
  .refine(
    (env) =>
      env.TX_MODE !== "live" ||
      (Boolean(env.PRIVATE_KEY) &&
        Object.keys(resolveArbitrageAddresses(env, env.PRODUCTS)).length > 0),
    {
      message:
        "TX_MODE=live requires PRIVATE_KEY and a contract address for at least one product in PRODUCTS " +
        "(set ARBITRAGE_ADDRESS_<PRODUCT> or update src/constants.ts after deploying)",
      path: ["TX_MODE"],
    },
  );

export function loadConfig(): Config {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(config)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const env = parsed.data;

  return {
    rpcUrl: env.ETHEREUM_RPC_URL,
    txMode: env.TX_MODE,
    paused: env.PAUSED,
    privateKey: env.PRIVATE_KEY,
    products: env.PRODUCTS,
    arbitrageAddresses: resolveArbitrageAddresses(env, env.PRODUCTS),
    slippageBps: env.SLIPPAGE_BPS,
    minProfitBps: env.MIN_PROFIT_BPS,
    tipBps: env.TIP_BPS,
    gasUnits: env.GAS_UNITS,
    maxGasPriceGwei: env.MAX_GAS_PRICE_GWEI,
    priorityFeeGwei: env.PRIORITY_FEE_GWEI,
    baseFeeHeadroomBps: env.BASE_FEE_HEADROOM_BPS,
    pollIntervalMs: env.POLL_INTERVAL_MS,
    port: env.PORT,
    healthStaleMs: env.HEALTH_STALE_MS ?? Math.max(env.POLL_INTERVAL_MS * 5, MIN_HEALTH_STALE_MS),
    enableAggregators: env.ENABLE_AGGREGATORS,
    oneinchApiKey: env.ONEINCH_API_KEY,
    lifiApiKey: env.LIFI_API_KEY,
  };
}
