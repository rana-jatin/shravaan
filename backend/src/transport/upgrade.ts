/**
 * Which WebSocket server an upgrade belongs to, by path.
 *
 * `new WebSocketServer({ server })` took every upgrade on the port, whatever
 * its path, and every client this repo has connects to `/`: the Pi, the laptop
 * client and both apps. So the device socket stays the fallback for any path
 * nobody claimed, and those clients keep working unchanged. A second socket
 * (the chat WebSocket, docs/09 step 4.3) claims a path of its own here instead
 * of opening a second port.
 */

import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocketServer } from "ws";

export function routeUpgrades(
  http: HttpServer,
  byPath: Readonly<Record<string, WebSocketServer>>,
  fallback: WebSocketServer,
): void {
  http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // The path only: a device may put a query string on its URL.
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const wss = byPath[path] ?? fallback;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
}
