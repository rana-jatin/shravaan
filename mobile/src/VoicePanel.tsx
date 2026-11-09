import { useEffect, useRef, useState } from "react";
import { ChatApiError, sendChatMessage, type ChatReply } from "./chatApi";
import { fileToDataUrl, ImageInputError } from "./imageInput";
import { SPEAKABLE_LANGUAGES } from "./languages";
import { markPhotoNoticeSeen, PHOTO_NOTICE, photoNoticeSeen } from "./photoNotice";
import { SpeakButton } from "./SpeakButton";
import { useDeviceSocket } from "./useDeviceSocket";

const WS_BASE: string =
  (import.meta.env["VITE_BACKEND_WS_BASE"] as string | undefined) ?? "ws://localhost:8080";

const STATUS_LABEL: Record<string, string> = {
  idle: "Connecting…",
  connecting: "Connecting…",
  ready: "Ready — tap the mic to talk",
  closed: "Disconnected",
  error: "Couldn't connect",
};

/** The photo shown on this screen, and what came back for it. */
type Shown = {
  image: string;
  /** Null while it is being looked at, or when that failed. */
  answer: ChatReply | null;
  error: string | null;
  retryable: boolean;
};

/**
 * Voice mode: the SAME Sarvam ASR/LLM/TTS pipeline the device and the
 * dashboard use, over the same WebSocket protocol (see
 * ai/scripts/device-client.ts and useDeviceSocket.ts). Nothing about the turn
 * loop changes for the mobile app — this panel is just another client of it.
 *
 * `useDeviceSocket` lives HERE rather than in App.tsx on purpose: its own
 * cleanup effect closes the socket and releases the mic on unmount, so
 * leaving this tab hangs up the call the same way leaving a phone call screen
 * would, instead of quietly streaming audio in a tab nobody is looking at.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * A PHOTO SHOWN HERE GOES WHERE THE CHAT'S DO, not into the call. The call's
 * model cannot see; the chat endpoint (backend/src/composition/chat.ts) sends
 * the picture to Groq's vision model and answers in text, which appears here
 * with a 🔊 to hear it. The call learns of it the way it learns of anything
 * typed: through the server's recent-exchange bridge, which exists only under
 * CHAT_SHARED_MEMORY. So "you can ask about it out loud" is said only when the
 * server says the exchange was shared — said otherwise, somebody would ask the
 * call about a photo it never heard of.
 *
 * THE MIC SENDS SILENCE WHILE 🔊 PLAYS. The reading comes out of the same
 * phone whose microphone the call is listening to, and nothing on the server
 * knows it is playing: unmuted, the call would hear the label read out and
 * answer it. What is not handled: the call and a reading can still talk over
 * each other, if the call speaks — a reminder, say — while one is playing.
 * ─────────────────────────────────────────────────────────────────────────────
 */
export function VoicePanel() {
  const [locale, setLocale] = useState("");
  const { status, talking, error, connect, disconnect, toggleTalk, setMicMuted } =
    useDeviceSocket();
  // One conversation per visit to this tab, as the chat screen has one per
  // mount: the server closes it into an episode when it goes quiet.
  const [thread] = useState(() => crypto.randomUUID());
  const [shown, setShown] = useState<Shown | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  const [noticeSeen, setNoticeSeen] = useState(photoNoticeSeen);
  const cameraRef = useRef<HTMLInputElement>(null);
  // A newer photo supersedes one still being looked at.
  const sends = useRef(0);

  // Only on mount — changing `locale` afterwards takes effect on the next
  // connect, same as the dashboard's disabled-while-connected select below.
  useEffect(() => {
    connect(WS_BASE, { localeHint: locale || undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connected = status === "ready";
  const looking = shown !== null && shown.answer === null && shown.error === null;

  async function show(image: string) {
    const mine = ++sends.current;
    setShown({ image, answer: null, error: null, retryable: false });
    try {
      const answer = await sendChatMessage("", [], thread, image);
      if (sends.current === mine) setShown({ image, answer, error: null, retryable: false });
    } catch (err) {
      if (sends.current !== mine) return;
      setShown({
        image,
        answer: null,
        error: err instanceof ChatApiError ? err.message : "Something went wrong.",
        // Only what another attempt could fix is offered again.
        retryable: err instanceof ChatApiError && err.retryable,
      });
    }
  }

  async function handlePick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Cleared straight away so the same photo twice still fires a change.
    e.target.value = "";
    if (!file) return;

    setPickError(null);
    let image: string;
    try {
      image = await fileToDataUrl(file);
    } catch (err) {
      setPickError(
        err instanceof ImageInputError ? err.message : "That picture could not be used.",
      );
      return;
    }
    // Sent as soon as it is taken — there is no caption to wait for here — so
    // the notice is shown under the button BEFORE the first photo, not after.
    if (!noticeSeen) {
      markPhotoNoticeSeen();
      setNoticeSeen(true);
    }
    void show(image);
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "space-between",
        height: "100%",
        padding: "28px 20px",
        textAlign: "center",
        gap: 16,
      }}
    >
      <div style={{ width: "100%", maxWidth: 320 }}>
        <label style={{ display: "block", color: "#94a3b8", fontSize: "0.85rem" }}>
          Language
          <select
            value={locale}
            onChange={(e) => setLocale(e.target.value)}
            disabled={status === "connecting" || connected}
            style={{
              display: "block",
              width: "100%",
              marginTop: 6,
              padding: "8px 10px",
              borderRadius: 10,
              border: "1px solid #334155",
              background: "#1e293b",
              color: "#e2e8f0",
            }}
          >
            <option value="">(let the server pick)</option>
            {SPEAKABLE_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 14 }}>
        <button
          onClick={toggleTalk}
          disabled={!connected}
          aria-label={talking ? "Stop talking" : "Start talking"}
          style={{
            width: 96,
            height: 96,
            borderRadius: "50%",
            border: "none",
            fontSize: "2.2rem",
            color: "white",
            background: !connected ? "#334155" : talking ? "#dc2626" : "#3b82f6",
            boxShadow: talking ? "0 0 0 10px rgba(220,38,38,0.2)" : "0 4px 16px rgba(0,0,0,0.4)",
            transition: "box-shadow 0.2s ease",
          }}
        >
          {talking ? "■" : "🎙"}
        </button>
        <p style={{ color: "#94a3b8", margin: 0 }}>
          {connected
            ? talking
              ? "Listening — tap to stop"
              : STATUS_LABEL["ready"]
            : (STATUS_LABEL[status] ?? status)}
        </p>
      </div>

      <div style={{ width: "100%", maxWidth: 360 }}>
        {shown && (
          <div
            style={{
              display: "flex",
              gap: 10,
              marginBottom: 10,
              padding: 10,
              borderRadius: 14,
              background: "#1e293b",
              textAlign: "left",
              // A long label must not push the call's own controls off screen.
              maxHeight: "38vh",
              overflowY: "auto",
            }}
          >
            <img
              src={shown.image}
              alt="The photo you showed"
              style={{ width: 56, height: 56, objectFit: "cover", borderRadius: 8, flexShrink: 0 }}
            />
            <div
              style={{
                flex: 1,
                minWidth: 0,
                color: "#e2e8f0",
                fontSize: "0.95rem",
                lineHeight: 1.4,
                whiteSpace: "pre-wrap",
              }}
            >
              {looking && <span style={{ color: "#94a3b8" }}>Looking at your picture…</span>}
              {shown.answer && (
                <>
                  {shown.answer.reply}
                  {shown.answer.speak && (
                    <SpeakButton
                      // A new photo's reading must not inherit the last one's.
                      key={shown.answer.speak}
                      text={shown.answer.reply}
                      token={shown.answer.speak}
                      onPlaying={setMicMuted}
                    />
                  )}
                  {shown.answer.shared && (
                    <p style={{ color: "#94a3b8", fontSize: "0.85rem", margin: "8px 0 0" }}>
                      You can ask about it out loud, too.
                    </p>
                  )}
                </>
              )}
              {shown.error && (
                <>
                  <span style={{ color: "#f87171" }}>{shown.error}</span>
                  {shown.retryable && (
                    <div style={{ marginTop: 8 }}>
                      <button
                        type="button"
                        onClick={() => void show(shown.image)}
                        style={{
                          padding: "6px 14px",
                          borderRadius: 16,
                          border: "1px solid #334155",
                          background: "#0f172a",
                          color: "#e2e8f0",
                          fontSize: "0.95rem",
                        }}
                      >
                        Try again
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* `capture` opens the back camera directly, as the chat's 📷 does:
            one tap for somebody holding a strip of tablets in the other hand. */}
        <input
          ref={cameraRef}
          type="file"
          accept="image/*"
          capture="environment"
          onChange={(e) => void handlePick(e)}
          style={{ display: "none" }}
        />
        <button
          type="button"
          onClick={() => cameraRef.current?.click()}
          disabled={looking}
          style={{
            padding: "10px 18px",
            borderRadius: 20,
            border: "1px solid #334155",
            background: "#1e293b",
            color: looking ? "#64748b" : "#e2e8f0",
            fontSize: "1rem",
          }}
        >
          📷 {shown ? "Show another photo" : "Show a photo"}
        </button>
        <p style={{ color: "#64748b", fontSize: "0.8rem", margin: "6px 0 0", lineHeight: 1.35 }}>
          {/* The biggest difference measured: a carton held close was read
              without a wrong value in five tries, and at arm's length it was
              not (backend/scripts/verify-vision.ts). */}
          For small print, hold it close, in good light.
          {!noticeSeen && (
            <>
              <br />
              {PHOTO_NOTICE}
            </>
          )}
        </p>
        {pickError && (
          <p style={{ color: "#f87171", fontSize: "0.85rem", margin: "6px 0 0" }}>{pickError}</p>
        )}
      </div>

      <div>
        {error && <p style={{ color: "#f87171", fontSize: "0.9rem", marginBottom: 10 }}>{error}</p>}
        <button
          onClick={() => (connected || status === "connecting" ? disconnect() : connect(WS_BASE))}
          style={{
            padding: "8px 16px",
            borderRadius: 20,
            border: "1px solid #334155",
            background: "transparent",
            color: "#94a3b8",
          }}
        >
          {connected || status === "connecting" ? "Disconnect" : "Reconnect"}
        </button>
      </div>
    </div>
  );
}
