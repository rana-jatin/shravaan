import { useEffect, useRef, useState } from "react";
import {
  CHAT_OVER_SOCKET,
  ChatApiError,
  sendChatMessage,
  sendChatOverSocket,
  type ChatTurn,
} from "./backend";
import { fileToDataUrl, ImageInputError } from "./imageInput";
import { markPhotoNoticeSeen, PHOTO_NOTICE, photoNoticeSeen } from "./photoNotice";
import { SpeakButton } from "./SpeakButton";

/**
 * Text chat, via Groq (see backend.ts, @sp-i/web-client/chat.ts, and
 * backend/src/composition/chat.ts).
 *
 * The TRANSCRIPT lives in this component's state and nowhere else, so a reload
 * starts a new conversation — a new `thread`, made once per mount. What the
 * server REMEMBERS is another matter: with CHAT_SHARED_MEMORY on it keeps what
 * was said here the way it keeps a call, so a reload (or the Voice tab) still
 * knows what mattered in it.
 *
 * A picture may be attached to a message, and the server sends that turn to a
 * model that can see. The attached image is shown in the bubble it was sent
 * with and kept on this device; only the turn it rode with ever left.
 *
 * A MESSAGE THAT FAILED CAN BE SENT AGAIN AS IT WAS, photo included. "Busy" is
 * the normal case for a photo, not the exception — the key this was measured
 * on allows about three a minute — and making somebody find and attach the
 * same picture again is where they give up.
 */

/**
 * The POST, or the chat socket when this build was made with
 * VITE_CHAT_TRANSPORT=ws. Same arguments, same answer; only the socket streams.
 */
const send: typeof sendChatOverSocket = CHAT_OVER_SOCKET ? sendChatOverSocket : sendChatMessage;

/** One send, kept whole so a retry repeats it exactly. */
type Outgoing = { text: string; image: string | null; history: ChatTurn[] };

export function ChatPanel() {
  const [thread] = useState(() => crypto.randomUUID());
  const [messages, setMessages] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [sending, setSending] = useState<Outgoing | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The reply so far, while the socket streams it. Provisional: see @sp-i/web-client/chat-socket.ts. */
  const [streamed, setStreamed] = useState<string | null>(null);
  const [failed, setFailed] = useState<Outgoing | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const [noticeSeen, setNoticeSeen] = useState(photoNoticeSeen);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages, sending]);

  async function handlePick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Cleared straight away so picking the SAME photo twice in a row still
    // fires a change event — the input keeps its value otherwise.
    e.target.value = "";
    if (!file) return;

    setError(null);
    try {
      setPending(await fileToDataUrl(file));
    } catch (err) {
      setError(err instanceof ImageInputError ? err.message : "That picture could not be used.");
    }
  }

  /**
   * Send, and on failure keep the whole message for "Try again". The user's
   * bubble is already on screen either way, so a retry adds only the reply.
   */
  async function deliver(out: Outgoing) {
    setSending(out);
    setError(null);
    setFailed(null);
    setStreamed(null);
    try {
      const { reply, speak } = await send(
        out.text,
        out.history,
        thread,
        out.image ?? undefined,
        setStreamed,
      );
      setMessages((cur) => [
        ...cur,
        { role: "assistant", content: reply, ...(speak ? { speak } : {}) },
      ]);
    } catch (err) {
      setError(err instanceof ChatApiError ? err.message : "Something went wrong.");
      // Only what another attempt could fix is offered again.
      if (err instanceof ChatApiError && err.retryable) setFailed(out);
    } finally {
      setSending(null);
      setStreamed(null);
    }
  }

  function handleSend(e: React.FormEvent) {
    e.preventDefault();
    const text = input.trim();
    const image = pending;
    // A picture with no caption is a complete message; text alone still is too.
    if ((!text && !image) || sending) return;

    const history = messages;
    setMessages([...history, { role: "user", content: text, ...(image ? { image } : {}) }]);
    setInput("");
    setPending(null);
    if (image && !noticeSeen) {
      markPhotoNoticeSeen();
      setNoticeSeen(true);
    }
    // A new message supersedes a failed one; its bubble stays, unanswered.
    void deliver({ text, image, history });
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div
        style={{
          flex: 1,
          overflowY: "auto",
          padding: "16px",
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        {messages.length === 0 && (
          <p style={{ color: "#64748b", textAlign: "center", marginTop: "2rem" }}>
            Say hello — this is a typed conversation with Shravaan, answered by Groq. Take a photo
            with 📷, or pick one with 📎, to ask about something you can see — a medicine strip, a
            letter — or switch to the Voice tab to talk instead.
          </p>
        )}

        {messages.map((m, i) => (
          <Bubble key={i} role={m.role} text={m.content} image={m.image} speak={m.speak} />
        ))}

        {sending && (
          <Bubble
            role="assistant"
            // A photo takes longer than text, and "…" alone for ten seconds
            // reads as nothing happening.
            text={streamed ?? (sending.image ? "Looking at your picture…" : "…")}
            pending
          />
        )}
        {error && (
          <div style={{ textAlign: "center" }}>
            <p style={{ color: "#f87171", fontSize: "0.9rem", margin: "0 0 8px" }}>{error}</p>
            {failed && (
              <button
                type="button"
                onClick={() => void deliver(failed)}
                style={{
                  padding: "8px 18px",
                  borderRadius: 20,
                  border: "1px solid #334155",
                  background: "#1e293b",
                  color: "#e2e8f0",
                  fontSize: "0.95rem",
                }}
              >
                Try again
              </button>
            )}
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      <form
        onSubmit={(e) => void handleSend(e)}
        style={{
          padding: "10px 12px",
          borderTop: "1px solid #1e293b",
          background: "#0f172a",
        }}
      >
        {pending && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              marginBottom: 8,
              padding: 6,
              borderRadius: 12,
              background: "#1e293b",
            }}
          >
            <img
              src={pending}
              alt="Attached"
              style={{ width: 44, height: 44, objectFit: "cover", borderRadius: 8 }}
            />
            <span style={{ flex: 1, color: "#94a3b8", fontSize: "0.85rem", lineHeight: 1.35 }}>
              Picture attached.
              {/* The biggest difference measured: the same carton held close was
                  read without a wrong value in five tries, and at arm's length
                  it was not (backend/scripts/verify-vision.ts). */}
              <br />
              For small print, hold it close so the words fill the screen, in good light.
              {!noticeSeen && (
                <>
                  <br />
                  {PHOTO_NOTICE}
                </>
              )}
            </span>
            <button
              type="button"
              onClick={() => setPending(null)}
              aria-label="Remove picture"
              style={{
                border: "none",
                background: "transparent",
                color: "#94a3b8",
                fontSize: "1.1rem",
                padding: "0 6px",
              }}
            >
              ✕
            </button>
          </div>
        )}

        <div style={{ display: "flex", gap: 8 }}>
          {/* Two ways in. `capture` opens the back camera directly — one tap
              where the picker is three, for somebody holding a strip of
              tablets in the other hand. The 📎 picker still offers the gallery,
              and on most phones the camera too. */}
          <input
            ref={cameraRef}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={(e) => void handlePick(e)}
            style={{ display: "none" }}
          />
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            onChange={(e) => void handlePick(e)}
            style={{ display: "none" }}
          />
          <button
            type="button"
            onClick={() => cameraRef.current?.click()}
            disabled={sending !== null}
            aria-label="Take a photo"
            style={{
              width: 42,
              borderRadius: 20,
              border: "1px solid #334155",
              background: "#1e293b",
              color: "#94a3b8",
              fontSize: "1.1rem",
            }}
          >
            📷
          </button>
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={sending !== null}
            aria-label="Attach a picture"
            style={{
              width: 42,
              borderRadius: 20,
              border: "1px solid #334155",
              background: "#1e293b",
              color: "#94a3b8",
              fontSize: "1.1rem",
            }}
          >
            📎
          </button>
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={pending ? "Add a note, or just send…" : "Type a message…"}
            style={{
              flex: 1,
              minWidth: 0,
              padding: "10px 14px",
              borderRadius: 20,
              border: "1px solid #334155",
              background: "#1e293b",
              color: "#e2e8f0",
              fontSize: "1rem",
            }}
          />
          <button
            type="submit"
            disabled={(!input.trim() && !pending) || sending !== null}
            style={{
              padding: "0 18px",
              borderRadius: 20,
              border: "none",
              background: (input.trim() || pending) && sending === null ? "#3b82f6" : "#334155",
              color: "white",
              fontWeight: 600,
            }}
          >
            Send
          </button>
        </div>
      </form>
    </div>
  );
}

function Bubble({
  role,
  text,
  image,
  speak,
  pending = false,
}: {
  role: "user" | "assistant";
  text: string;
  image?: string | undefined;
  /** The server's signature on a photo's reply; see SpeakButton. */
  speak?: string | undefined;
  pending?: boolean;
}) {
  const mine = role === "user";
  return (
    <div style={{ display: "flex", justifyContent: mine ? "flex-end" : "flex-start" }}>
      <div
        style={{
          maxWidth: "80%",
          // An image-only turn has no text, and the usual padding would frame
          // it in a band of blue. Tighten to the picture and let it be the
          // bubble.
          padding: image && !text ? 4 : "10px 14px",
          borderRadius: 16,
          borderBottomRightRadius: mine ? 4 : 16,
          borderBottomLeftRadius: mine ? 16 : 4,
          background: mine ? "#3b82f6" : "#1e293b",
          color: mine ? "white" : "#e2e8f0",
          whiteSpace: "pre-wrap",
          opacity: pending ? 0.6 : 1,
        }}
      >
        {image && (
          <img
            src={image}
            alt="Attached"
            style={{
              display: "block",
              maxWidth: "100%",
              borderRadius: 12,
              marginBottom: text ? 8 : 0,
            }}
          />
        )}
        {text}
        {speak && text && <SpeakButton text={text} token={speak} />}
      </div>
    </div>
  );
}
