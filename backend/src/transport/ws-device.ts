/**
 * The device gateway on a `ws` WebSocket: the whole adapter.
 *
 * Everything a device can cause is in transport/device-gateway.ts. This only
 * says how a `ws` socket sends, closes and delivers frames. A second transport
 * for devices is another file this size, not a second copy of the gateway.
 */

import type { WebSocket } from "ws";
import type { Log } from "@sp-i/shared/domain/log.ts";
import type { DeviceConnection, DeviceGateway } from "./device-gateway.ts";

export function attachWebSocketDevice(ws: WebSocket, gateway: DeviceGateway, log: Log): void {
  const conn: DeviceConnection = {
    sendAudio: (pcm) => {
      if (ws.readyState === ws.OPEN) ws.send(pcm, { binary: true });
    },
    sendControl: (msg) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
    },
    close: (code, reason) => ws.close(code, reason),
    isOpen: () => ws.readyState === ws.OPEN,
  };

  const endpoint = gateway.attach(conn);
  ws.on("message", (data: Buffer, isBinary: boolean) => {
    if (isBinary) endpoint.audio(data);
    else endpoint.text(data.toString());
  });
  ws.on("close", () => endpoint.closed());
  ws.on("error", (err) => log("error", "device socket", { err: err.message }));
}
