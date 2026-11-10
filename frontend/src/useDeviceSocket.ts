import { useEffect, useState, useSyncExternalStore } from "react";
import { DeviceSocket, type DeviceSocketState } from "@sp-i/web-client/device-socket.ts";

/**
 * The voice-turn tester's device connection, for React. Everything that
 * speaks the protocol is `DeviceSocket` in @sp-i/web-client; this hook only
 * reads it. A fresh uid on every connect: this page is a tester, not a person.
 */
export type DeviceSocketHook = DeviceSocketState &
  Pick<DeviceSocket, "connect" | "disconnect" | "toggleTalk">;

export function useDeviceSocket(): DeviceSocketHook {
  const [socket] = useState(() => new DeviceSocket({ uid: () => crypto.randomUUID() }));
  const state = useSyncExternalStore(socket.subscribe, socket.getState);
  useEffect(() => socket.disconnect, [socket]);
  return {
    ...state,
    connect: socket.connect,
    disconnect: socket.disconnect,
    toggleTalk: socket.toggleTalk,
  };
}
