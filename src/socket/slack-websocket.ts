/** The part of a WebSocket this package uses: the platform's `WebSocket`, or a fake in a test. */
export interface SlackWebSocket {
  send(data: string): void;
  close(): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
}

/** Opens a socket to a `wss://` URL. */
export type WebSocketFactory = (url: string) => SlackWebSocket;

/** Node 22's global `WebSocket`. */
export const platformWebSocket: WebSocketFactory = (url) => new WebSocket(url);
