import { connect } from "node:net";

/** True when something accepts a TCP connection on the address. Nothing is sent and nothing is read: the connection closes at once. */
export function acceptsConnections(port: number, address = "127.0.0.1", timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: address, port });
    const finish = (accepted: boolean) => {
      socket.destroy();
      resolve(accepted);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}
