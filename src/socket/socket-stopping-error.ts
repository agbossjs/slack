/** A connection was being made when the listener was stopped. */
export class SocketStoppingError extends Error {
  override readonly name = "SocketStoppingError";
}
