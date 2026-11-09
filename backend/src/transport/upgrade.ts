/**
 * Which WebSocket server an upgrade belongs to, by path.
 *
 * `new WebSocketServer({ server })` took every upgrade on the port, whatever
 * its path, and every client this repo has connects to `/`: the Pi, the laptop
 * client and both apps. So the device socket stays the fallback for any path
 * nobody claimed, and those clients keep working unchanged. The chat WebSocket
 * claims `/chat` here (docs/09 step 4.3) instead of opening a second port.
 *
 * A path mapped to null is one this server knows and this deployment does not
 * serve, `/events` without OPERATOR_TOKEN: 404, rather than falling through
 * to the device socket and waiting there for a hello that will never come.
 */

import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocketServer } from "ws";

export type UpgradeTarget = {
  wss: WebSocketServer;
  /**
   * Asked before the handshake. False answers 403 and opens nothing. The chat
   * socket uses it for the origin check a browser does not do for sockets.
   */
  admit?: (req: IncomingMessage) => boolean;
};

export function routeUpgrades(
  http: HttpServer,
  byPath: Readonly<Record<string, UpgradeTarget | null>>,
  fallback: UpgradeTarget,
): void {
  http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // The path only: a device may put a query string on its URL.
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const target = Object.hasOwn(byPath, path) ? byPath[path] : fallback;
    if (!target) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (target.admit && !target.admit(req)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    target.wss.handleUpgrade(req, socket, head, (ws) => target.wss.emit("connection", ws, req));
  });
}
