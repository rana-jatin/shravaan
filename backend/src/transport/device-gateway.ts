/**
 * One device connection, from its first frame to its last, whatever carries it.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THIS WAS THE BODY OF `wss.on("connection")` IN server.ts: admission, building
 * the Session, the registry, and a dispatch over every control message, all in
 * one closure over a `ws` socket. Correct, and only reachable through a real
 * WebSocket. A second way for a device to arrive (another path, a test
 * harness, a broker for the Pi) would have meant copying it, and the copies
 * would have drifted the way the protocol's own copies did.
 *
 * So this file knows nothing about sockets. A transport adapter implements
 * `DeviceConnection` (four functions) and feeds the endpoint `attach` returns:
 * binary frames to `audio`, text frames to `text`, and the end to `closed`.
 * transport/ws-device.ts is that adapter for `ws`, and is about forty lines.
 * Everything a device can cause, and everything the server decides about it,
 * is here once.
 *
 * The protocol itself is protocol/src/device.ts. Why the server answers each
 * message as it does is in the header of server.ts.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { parseDeviceMessage, type Hello, type ServerToDevice } from "@sp-i/protocol/device.ts";
import type { Log } from "@sp-i/shared/domain/log.ts";
import { Session, type SessionDeps } from "@sp-i/ai/orchestrator/session.ts";
import type { SessionRegistry } from "@sp-i/ai/orchestrator/session-registry.ts";
import type { Credentials, DeviceAuth } from "../composition/device-auth.ts";

/** What a transport must offer for a device on it. */
export type DeviceConnection = {
  /** linear16 PCM. Dropped by the transport when it can no longer send. */
  sendAudio(pcm: Buffer): void;
  /** One control frame. Dropped by the transport when it can no longer send. */
  sendControl(msg: ServerToDevice): void;
  /**
   * End the connection. The codes are WebSocket's, because that is the
   * transport there is: 1008 refused, 1013 try again later, 1011 our fault.
   * No code is a plain close.
   */
  close(code?: number, reason?: string): void;
  isOpen(): boolean;
};

/** What a transport feeds, for one connection. */
export type DeviceEndpoint = {
  /** A binary frame: PCM at ASR_SAMPLE_RATE. */
  audio(pcm: Buffer): void;
  /** A text frame: one control message, as JSON text. */
  text(frame: string): void;
  /** The connection is gone, for whatever reason. */
  closed(): void;
};

/**
 * Everything a Session is built with that is the same for every device:
 * config, stores, tools, the capabilities' contributions, the provider seams.
 * The rest (who, which sid, how it listens, the link itself) comes from the
 * hello and the connection.
 */
export type SharedSessionDeps = Omit<
  SessionDeps,
  "device" | "uid" | "sid" | "localeHint" | "listen" | "voiceId"
>;

export type DeviceGatewayDeps = {
  log: Log;
  deviceAuth: DeviceAuth;
  sessions: SessionRegistry;
  session: SharedSessionDeps;
};

export type DeviceGateway = {
  attach(conn: DeviceConnection): DeviceEndpoint;
};

/**
 * What a hello presents, in DeviceAuth's terms. Both, when both are there:
 * which one counts is the server's mode, never the device's choice.
 */
export function credentialsOf(hello: Hello): Credentials {
  return {
    ...(hello.device_token === undefined ? {} : { deviceToken: hello.device_token }),
    ...(hello.uid === undefined ? {} : { claimedUid: hello.uid }),
  };
}

export function createDeviceGateway(deps: DeviceGatewayDeps): DeviceGateway {
  const { log, deviceAuth, sessions } = deps;

  return {
    attach(conn) {
      let session: Session | null = null;
      // Set on the first hello, not when its session exists: admission is a
      // network hop now, and a second hello sent while the first is being
      // checked must not open a second session.
      let helloSeen = false;

      // Everything below this used to run synchronously inside the message
      // handler. It still runs once per connection; it just waits for the
      // safety service first. Audio and control frames that arrive meanwhile
      // meet a null session and are dropped, as they always were before a
      // hello.
      const admit = async (hello: Hello): Promise<void> => {
        const who = await deviceAuth.admit(credentialsOf(hello));
        // The device hung up while we were asking about it.
        if (!conn.isOpen()) return;

        if (!who.ok) {
          log("warn", "device refused", { reason: who.reason, detail: who.detail });
          conn.sendControl({ type: "session_closed", reason: who.reason });
          // 1013 is "try again later"; 1008 is "policy violation", i.e. no.
          conn.close(who.reason === "auth_unavailable" ? 1013 : 1008, who.reason);
          return;
        }
        if (who.deviceId !== null) {
          const claimed = hello.uid ?? null;
          log("info", "device admitted", {
            device_id: who.deviceId,
            // Only when it disagrees, and not refused for it: the token is the
            // truth, and a stale --uid on a Pi is a config mistake to fix.
            ...(claimed !== null && claimed !== who.uid ? { hello_uid_ignored: claimed } : {}),
          });
        }

        const opened = new Session({
          // Config, stores, tools, the provider seams, and the capabilities'
          // contributions: the alerter and `fetchContext`, each absent when the
          // capability that supplies it is unconfigured, which leaves the alarm
          // path inert rather than half-working and a session with no JSON
          // context rather than an unverified one. See the boot log.
          //
          // `fetchContext` carried a `// wire your backend here` comment from
          // the first commit. The safety service is now on the other end of
          // it: see ai/src/capabilities/vitals.ts. Without it, a session runs
          // with no identity and entitlement-gated tools are withheld rather
          // than offered unverified.
          ...deps.session,
          // The owner of the device the token names, or (only under
          // DEV_TRUSTED_UID) whatever the hello said.
          uid: who.uid,
          // A device reconnecting with its previous sid resumes that thread,
          // provided the idle window has not lapsed.
          sid: hello.sid,
          localeHint: hello.locale_hint,
          // Anything but the one opt-in value is a device that streams all
          // day, which is what every device did before this field existed.
          listen: hello.listen === "on_wake" ? "on_wake" : "always",
          voiceId: hello.voice_id ?? null,
          device: {
            sendAudio: (pcm) => conn.sendAudio(pcm),
            sendControl: (msg) => conn.sendControl(msg),
            close: () => conn.close(),
          },
        });
        session = opened;
        conn.sendControl({ type: "ready", sid: opened.sid });
        sessions.add(opened);
        void opened.start();
      };

      return {
        audio(pcm) {
          session?.pushAudio(pcm);
        },

        text(frame) {
          let raw: unknown;
          try {
            raw = JSON.parse(frame);
          } catch {
            log("warn", "device sent non-JSON control frame");
            return;
          }

          // A type this server does not know, or a message that cannot mean
          // anything, is dropped without a word, as it always was.
          const parsed = parseDeviceMessage(raw);
          if (!parsed.ok) return;
          const msg = parsed.message;

          switch (msg.type) {
            // Playback finished on the device. The session gates listening on
            // a media flag, so a track that ends without reporting it leaves
            // the user unheard.
            case "media_ended":
              session?.mediaEnded();
              return;

            // Only meaningful to a session whose device said
            // `listen: "on_wake"`; any other ignores it.
            case "wake":
              session?.wake(msg.trigger ?? "unspecified", msg.voice ?? null);
              return;

            // The device's own account of enrolling or forgetting a voice.
            // Only a session whose device said `voice_id` in its hello acts on
            // either.
            case "voice_enrolment":
              session?.voiceEnrolment(msg);
              return;
            case "voice_forgotten":
              session?.voiceForgotten(msg.existed);
              return;

            case "hello":
              if (helloSeen) return;
              helloSeen = true;
              void admit(msg).catch((err: unknown) => {
                // `admit` itself never rejects; this is building the session
                // failing, which used to be a synchronous throw out of the
                // message handler.
                log("error", "session did not open", {
                  err: err instanceof Error ? err.message : String(err),
                });
                conn.close(1011, "internal_error");
              });
              return;
          }
        },

        closed() {
          // Removed before close(), so nothing can be handed a session that is
          // already tearing down its sockets. The registry prunes closed
          // sessions on read as well: a session can end without the
          // connection doing so.
          if (session) sessions.remove(session.sid);
          session?.close("device_disconnected");
        },
      };
    },
  };
}
