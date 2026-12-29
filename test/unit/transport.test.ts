// privateSendTransport: broadcasts go only to the send transport (Flashbots Protect); every read
// stays on the user's RPC.

import {custom} from "viem";
import {mainnet} from "viem/chains";
import {describe, expect, it, vi} from "vitest";
import {privateSendTransport} from "../../src/transport.js";

function setup() {
  const read = vi.fn().mockResolvedValue("read");
  const send = vi.fn().mockResolvedValue("sent");
  const transport = privateSendTransport(
    custom({request: read}),
    custom({request: send}),
  )({
    chain: mainnet,
  });
  return {transport, read, send};
}

describe("privateSendTransport", () => {
  it.each(["eth_sendRawTransaction", "eth_sendTransaction"])(
    "routes %s to the send RPC",
    async (method) => {
      const {transport, read, send} = setup();
      expect(await transport.request({method, params: ["0xdead"]} as never)).toBe("sent");
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({method, params: ["0xdead"]}),
        undefined,
      );
      expect(read).not.toHaveBeenCalled();
    },
  );

  it.each([
    "eth_getTransactionCount",
    "eth_chainId",
    "eth_call",
    "eth_estimateGas",
    "eth_maxPriorityFeePerGas",
    "eth_getTransactionReceipt",
  ])("routes %s to the read RPC", async (method) => {
    const {transport, read, send} = setup();
    expect(await transport.request({method, params: []} as never)).toBe("read");
    expect(read).toHaveBeenCalledWith(expect.objectContaining({method}), undefined);
    expect(send).not.toHaveBeenCalled();
  });
});
