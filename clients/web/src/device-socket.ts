/**
 * A browser as a device: the device protocol (protocol/src/device.ts) over a
 * WebSocket, the microphone in and the server's speech out.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THIS WAS TWO REACT HOOKS, one in frontend/ and one in mobile/, the same
 * eighty lines of socket handling in each, already drifting: only mobile's
 * could mute the mic while a reply was read aloud, and only mobile's knew who
 * it was. Now it is one class with no framework in it, and each app keeps a
 * hook of a few lines that reads its state (docs/09 step 7.1).
 *
 * WHAT IT SPEAKS. A `hello` with a uid and no `device_token`, so only a server
 * running DEV_TRUSTED_UID admits it. It streams the microphone all day (no
 * `listen: "on_wake"`) and never says `voice_id`. Of what the server sends, it
 * acts on the three marked "handled" in `SERVER_MESSAGES` below and shows the
 * rest as the last message without acting on it.
 *
 * Every I/O boundary is injected (the socket, the player, the microphone), so
 * test/device-socket.test.ts drives it with fakes and the protocol fixtures.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { parseServerMessage, type Hello, type ServerToDevice } from "@sp-i/protocol/device.ts";
import { MicStreamer, PcmPlayer, type AudioIn, type AudioOut } from "./audio.ts";
import { HtmlMediaPlayer, type MediaOut } from "./media.ts";
import { browserSocket, SOCKET_OPEN, type OpenSocket, type SocketLike } from "./socket.ts";

/**
 * What this client does with each message the server can send. A record over
 * the whole union, so a new server message does not compile until somebody
 * decides here what a browser does with it (docs/09 step 7.3). The test
 * drives every fixture through and holds each line to it.
 */
export const SERVER_MESSAGES: Record<ServerToDevice["type"], "handled" | "ignored"> = {
  ready: "handled",
  clear_audio: "handled",
  session_closed: "handled",
  // Shown, not acted on: the spoken notice is already in the audio.
  notice: "ignored",
  // A radio station plays through an <audio> element, a YouTube track through
  // YouTube's embedded player (./media.ts). No ducking:
  // ai/scripts/device-client.ts's MediaPlayer has it, and this does not.
  play_media: "handled",
  stop_media: "handled",
  set_media_volume: "handled",
  // Sent only to a device that said `listen: "on_wake"`, which this never does.
  listen: "ignored",
  sleep: "ignored",
  // Sent only to a device that said `voice_id`, which this never does.
  enrol_voice: "ignored",
  forget_voice: "ignored",
};

export type DeviceStatus = "idle" | "connecting" | "ready" | "closed" | "error";

/** A snapshot. A new object on every change, which is what React compares. */
export type DeviceSocketState = {
  status: DeviceStatus;
  sid: string | null;
  /** The last session this page had, for resuming it. Kept across connects. */
  lastSid: string | null;
  lastMessage: ServerToDevice | null;
  talking: boolean;
  error: string | null;
};

export type ConnectOptions = {
  localeHint?: string | undefined;
  resumeSid?: string | undefined;
};

export type DeviceSocketDeps = {
  /** Who this browser says it is, asked on every connect. */
  uid: () => string;
  openSocket?: OpenSocket;
  makePlayer?: () => AudioOut;
  makeMic?: () => AudioIn;
  makeMedia?: () => MediaOut;
};

const INITIAL: DeviceSocketState = {
  status: "idle",
  sid: null,
  lastSid: null,
  lastMessage: null,
  talking: false,
  error: null,
};

export class DeviceSocket {
  readonly #deps: DeviceSocketDeps;
  #state: DeviceSocketState = INITIAL;
  readonly #listeners = new Set<() => void>();

  #ws: SocketLike | null = null;
  #player: AudioOut | null = null;
  #mic: AudioIn | null = null;
  #media: MediaOut | null = null;
  #muted = false;

  constructor(deps: DeviceSocketDeps) {
    this.#deps = deps;
  }

  // Arrow properties, so an app can hand any of these around on its own.

  getState = (): DeviceSocketState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  connect = (url: string, opts: ConnectOptions = {}): void => {
    this.disconnect();
    this.#set({ status: "connecting", error: null, sid: null });

    const ws = (this.#deps.openSocket ?? browserSocket)(url);
    ws.binaryType = "arraybuffer";
    this.#ws = ws;
    const player = (this.#deps.makePlayer ?? (() => new PcmPlayer()))();
    this.#player = player;
    // Created here, inside the tap that connects, so the browser lets it play
    // later when the server sends a station without anybody touching anything.
    this.#media?.close();
    this.#media = (this.#deps.makeMedia ?? (() => new HtmlMediaPlayer()))();
    this.#media.unlock();

    // Every handler checks it is still the current socket: a socket replaced
    // by a reconnect closes later, and must not mark the new one closed.
    ws.onopen = () => {
      if (this.#ws !== ws) return;
      const hello: Hello = {
        type: "hello",
        uid: this.#deps.uid(),
        ...(opts.resumeSid ? { sid: opts.resumeSid } : {}),
        ...(opts.localeHint ? { locale_hint: opts.localeHint } : {}),
      };
      ws.send(JSON.stringify(hello));
    };

    ws.onmessage = (event) => {
      if (this.#ws !== ws) return;
      const data: unknown = event.data;
      if (data instanceof ArrayBuffer) {
        player.write(data);
        return;
      }
      if (typeof data !== "string") return;
      let raw: unknown;
      try {
        raw = JSON.parse(data);
      } catch {
        return;
      }
      const parsed = parseServerMessage(raw);
      if (!parsed.ok) return;
      this.#onControl(parsed.message, player);
    };

    ws.onclose = () => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      this.#stopMic();
      this.#set({ status: this.#state.status === "error" ? "error" : "closed", talking: false });
    };

    ws.onerror = () => {
      if (this.#ws !== ws) return;
      this.#set({
        status: "error",
        error: "WebSocket error — is the backend running and reachable at this URL?",
      });
    };
  };

  disconnect = (): void => {
    this.#stopMic();
    this.#player?.close();
    this.#player = null;
    this.#media?.close();
    this.#media = null;
    const ws = this.#ws;
    this.#ws = null;
    ws?.close();
    if (ws) {
      this.#set({
        status: this.#state.status === "error" ? "error" : "closed",
        talking: false,
      });
    }
  };

  toggleTalk = (): void => {
    if (this.#mic) {
      this.#stopMic();
      this.#set({ talking: false });
      return;
    }
    const ws = this.#ws;
    if (!ws || ws.readyState !== SOCKET_OPEN) return;

    const mic = (this.#deps.makeMic ?? (() => new MicStreamer()))();
    this.#mic = mic;
    mic
      .start((frame) => {
        if (ws.readyState !== SOCKET_OPEN) return;
        ws.send(this.#muted ? new ArrayBuffer(frame.byteLength) : frame);
      })
      .then(() => {
        // Stopped while the permission prompt was up.
        if (this.#mic === mic) this.#set({ talking: true });
      })
      .catch((err: unknown) => {
        if (this.#mic === mic) this.#mic = null;
        this.#set({
          error: err instanceof Error ? err.message : "Could not access the microphone.",
        });
      });
  };

  /**
   * Send silence instead of the microphone, for as long as something else on
   * this page is talking: a reply being read aloud. Silence rather than
   * nothing: a device that streams keeps streaming, and the call hears a
   * quiet room rather than a gap.
   */
  setMicMuted = (muted: boolean): void => {
    this.#muted = muted;
  };

  #onControl(msg: ServerToDevice, player: AudioOut): void {
    const patch: Partial<DeviceSocketState> = { lastMessage: msg };
    switch (msg.type) {
      case "ready":
        patch.sid = msg.sid;
        patch.lastSid = msg.sid;
        patch.status = "ready";
        break;
      case "clear_audio":
        player.flush();
        break;
      case "session_closed":
        patch.status = "closed";
        break;
      case "play_media":
        this.#playMedia(msg);
        break;
      case "stop_media":
        this.#media?.stop();
        break;
      case "set_media_volume":
        this.#media?.setVolume(msg.volume);
        break;
      default:
        // Everything SERVER_MESSAGES marks "ignored".
        break;
    }
    this.#set(patch);
  }

  #playMedia(msg: Extract<ServerToDevice, { type: "play_media" }>): void {
    const ws = this.#ws;
    // The server holds a media flag until it hears this, so every way of not
    // playing — an embed refused, every station dead — must say so.
    const ended = (): void => {
      if (ws && this.#ws === ws && ws.readyState === SOCKET_OPEN) {
        ws.send(JSON.stringify({ type: "media_ended" }));
      }
    };
    const media = this.#media;
    const started =
      media !== null &&
      (msg.source === "radio"
        ? media.play(msg.urls, msg.volume, ended)
        : media.playYoutube(msg.video_id, msg.volume, ended));
    if (!started) ended();
  }

  #stopMic(): void {
    this.#mic?.stop();
    this.#mic = null;
  }

  #set(patch: Partial<DeviceSocketState>): void {
    this.#state = { ...this.#state, ...patch };
    for (const listener of [...this.#listeners]) listener();
  }
}
