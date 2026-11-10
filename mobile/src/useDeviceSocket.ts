import { useEffect, useState, useSyncExternalStore } from "react";
import { DeviceSocket, type DeviceSocketState } from "@sp-i/web-client/device-socket.ts";
import { userId } from "./identity";

/**
 * The voice call's state, for React. Everything that speaks the protocol is
 * `DeviceSocket` in @sp-i/web-client; this hook only reads it. The hello
 * carries the same uid the chat sends, so a call and a typed conversation are
 * one person's (identity.ts).
 */
export type DeviceSocketHook = DeviceSocketState &
  Pick<DeviceSocket, "connect" | "disconnect" | "toggleTalk" | "setMicMuted">;

export function useDeviceSocket(): DeviceSocketHook {
  const [socket] = useState(() => new DeviceSocket({ uid: userId }));
  const state = useSyncExternalStore(socket.subscribe, socket.getState);
  useEffect(() => socket.disconnect, [socket]);
  return {
    ...state,
    connect: socket.connect,
    disconnect: socket.disconnect,
    toggleTalk: socket.toggleTalk,
    setMicMuted: socket.setMicMuted,
  };
}
