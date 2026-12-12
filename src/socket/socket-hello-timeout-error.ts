/** Slack did not say `hello` on a new socket in time. */
export class SocketHelloTimeoutError extends Error {
  override readonly name = "SocketHelloTimeoutError";
}
