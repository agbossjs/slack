/** A socket closed before Slack said `hello` on it. */
export class SocketClosedError extends Error {
  override readonly name = "SocketClosedError";
}
