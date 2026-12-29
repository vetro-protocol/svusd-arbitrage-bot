import {createTransport, type EIP1193RequestFn, type Transport} from "viem";

/** Methods that broadcast a transaction. A local account only uses `eth_sendRawTransaction`;
 *  `eth_sendTransaction` is routed too, so no broadcast can ever reach the read RPC. */
const SEND_METHODS = new Set(["eth_sendRawTransaction", "eth_sendTransaction"]);

/**
 * A transport that sends broadcasts to `send` (Flashbots Protect) and everything else (nonce, fees,
 * chainId, calls, receipts) to `read`. Retries are left to the inner transports.
 */
export function privateSendTransport(read: Transport, send: Transport): Transport {
  return (opts) => {
    const reader = read(opts);
    const sender = send(opts);
    return createTransport({
      key: "privateSend",
      name: "Private Send",
      type: "privateSend",
      retryCount: 0,
      request: ((args, options) =>
        (SEND_METHODS.has(args.method) ? sender : reader).request(
          args,
          options,
        )) as EIP1193RequestFn,
    });
  };
}
