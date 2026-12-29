import {type Account, formatGwei, type Hash, type PublicClient} from "viem";
import type {Config} from "./config.js";
import {type TxFees, txFees} from "./gas.js";
import {errorSummary} from "./redact.js";

/**
 * The single choke point every state-changing call passes through. In order it:
 * honors PAUSED, enforces the gas cap, simulates (so a revert is never broadcast), and only then, in TX_MODE=live
 * with an account, broadcasts. Anything short of that logs and returns without
 * touching the chain. The fees are read once, so the cap, the simulation and the broadcast use the same ones.
 */
export interface TxPlan {
  label: string;
  simulate: (fees: TxFees) => Promise<unknown>;
  send: (fees: TxFees) => Promise<Hash>;
}

export type ExecStatus = "sent" | "simulated" | "skipped-paused" | "skipped-gas-cap" | "revert";

export interface ExecOutcome {
  status: ExecStatus;
  detail?: string;
  hash?: string;
}

export class Executor {
  constructor(
    private config: Config,
    private client: PublicClient,
    private account?: Account,
  ) {}

  private log(label: string, msg: string) {
    console.log(`  [exec ${label}] ${msg}`);
  }

  async run(plan: TxPlan): Promise<ExecOutcome> {
    if (this.config.paused) {
      this.log(plan.label, "PAUSED, not broadcasting");
      return {status: "skipped-paused"};
    }

    // The max fee, not the base fee: it is what the keeper's balance must cover.
    const fees = await txFees(this.client, this.config);
    const gwei = Number(formatGwei(fees.maxFeePerGas));
    if (gwei > this.config.maxGasPriceGwei) {
      const detail = `max fee ${gwei.toFixed(2)} gwei > cap ${this.config.maxGasPriceGwei} gwei`;
      this.log(plan.label, `skip: ${detail}`);
      return {status: "skipped-gas-cap", detail};
    }

    // Simulate first: never broadcast a call that would revert.
    try {
      await plan.simulate(fees);
    } catch (e) {
      const detail = errorSummary(e);
      this.log(plan.label, `revert in simulation, not sending: ${detail}`);
      return {status: "revert", detail};
    }

    if (this.config.txMode !== "live" || !this.account) {
      this.log(plan.label, `simulation ok, would broadcast (TX_MODE=${this.config.txMode})`);
      return {status: "simulated"};
    }

    const hash = await plan.send(fees);
    this.log(plan.label, `broadcast privately via Flashbots ${hash}, waiting…`);
    const receipt = await this.client.waitForTransactionReceipt({hash});
    this.log(plan.label, `mined in block ${receipt.blockNumber} (status ${receipt.status})`);
    // Simulation passing does not guarantee inclusion succeeds: state can move under the tx.
    if (receipt.status !== "success") {
      return {status: "revert", detail: `reverted on-chain in block ${receipt.blockNumber}`, hash};
    }
    return {status: "sent", hash};
  }
}
