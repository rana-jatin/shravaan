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
import { CameraIcon, ChatIcon, CloseIcon, ImageIcon, MicIcon, SendIcon } from "./components/icons";
import { TOUCH_MIN, usePressState } from "./components/primitives";
import { useTheme } from "./theme/ThemeContext";
import { motion, radius, space, typography } from "./theme/theme";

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
 *
 * DRAWN FROM THE THEME, AND SET LARGE. Message text is 17px rather than the
 * 14px the dashboard's body uses: a conversation is read, not glanced at, and
 * many of the people it is for read with glasses. Every control is at least
 * 44px, and the welcome screen offers the two things a first visit most needs
 * — a photo, or the Voice tab — as buttons rather than as instructions.
 */

/**
 * The POST, or the chat socket when this build was made with
 * VITE_CHAT_TRANSPORT=ws. Same arguments, same answer; only the socket streams.
 */
const send: typeof sendChatOverSocket = CHAT_OVER_SOCKET ? sendChatOverSocket : sendChatMessage;

/** One send, kept whole so a retry repeats it exactly. */
type Outgoing = { text: string; image: string | null; history: ChatTurn[] };

/** Message text, larger than the dashboard's body: see the header above. */
const MESSAGE_TEXT = { fontSize: 17, lineHeight: 1.5 } as const;

export function ChatPanel({ onOpenVoice }: { onOpenVoice?: (() => void) | undefined }) {
  const { colors } = useTheme();
  const [focused, setFocused] = useState(false);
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

  const canSend = (input.trim() !== "" || pending !== null) && sending === null;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div
        style={{
          flex: 1,
          overflowY: "auto",
          padding: space.x2,
          display: "flex",
          flexDirection: "column",
          gap: space.x1_5,
        }}
      >
        {messages.length === 0 && (
          <Welcome
            onCamera={() => cameraRef.current?.click()}
            onOpenVoice={onOpenVoice}
            disabled={sending !== null}
          />
        )}

        {messages.map((m, i) => (
          <Bubble key={i} role={m.role} text={m.content} image={m.image} speak={m.speak} />
        ))}

        {sending && (
          <Bubble
            role="assistant"
            // A photo takes longer than text, and dots alone for ten seconds
            // read as nothing happening.
            text={streamed ?? (sending.image ? "Looking at your picture…" : "")}
            pending
          />
        )}
        {error && (
          <div
            role="alert"
            style={{
              alignSelf: "center",
              maxWidth: 360,
              textAlign: "center",
              padding: `${space.x1_5}px ${space.x2}px`,
              borderRadius: radius.lg,
              background: colors.noticeSoft,
              border: `1px solid ${colors.border}`,
            }}
          >
            <p style={{ ...typography.body, color: colors.text, margin: 0 }}>{error}</p>
            {failed && (
              <div style={{ marginTop: space.x1 }}>
                <PillButton onClick={() => void deliver(failed)}>Try again</PillButton>
              </div>
            )}
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      <form
        onSubmit={(e) => void handleSend(e)}
        style={{
          padding: `${space.x1_5}px ${space.x1_5}px`,
          borderTop: `1px solid ${colors.border}`,
          background: colors.background,
        }}
      >
        {pending && (
          <div
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: space.x1_5,
              marginBottom: space.x1_5,
              padding: space.x1,
              borderRadius: radius.lg,
              background: colors.card,
              border: `1px solid ${colors.border}`,
            }}
          >
            <img
              src={pending}
              alt="Attached"
              style={{ width: 52, height: 52, objectFit: "cover", borderRadius: radius.sm }}
            />
            <span style={{ ...typography.body, flex: 1, color: colors.textMuted }}>
              <span style={{ color: colors.text, fontWeight: 600 }}>Picture attached.</span>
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
            <IconButton label="Remove picture" onClick={() => setPending(null)} size={36}>
              <CloseIcon size={18} />
            </IconButton>
          </div>
        )}

        {/* Two ways in. `capture` opens the back camera directly — one tap
            where the picker is three, for somebody holding a strip of
            tablets in the other hand. The gallery button still offers the
            gallery, and on most phones the camera too. */}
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

        <div style={{ display: "flex", alignItems: "flex-end", gap: space.x1 }}>
          {/* One pill holding the input and both picture buttons, so the bar
              reads as a single place to write rather than a row of four
              separate controls. */}
          <div
            style={{
              flex: 1,
              minWidth: 0,
              display: "flex",
              alignItems: "center",
              gap: 2,
              minHeight: 52,
              padding: `0 ${space.half}px 0 ${space.x2}px`,
              borderRadius: radius.pill,
              background: colors.card,
              border: `1.5px solid ${focused ? colors.accent : colors.borderStrong}`,
              transition: `border-color ${motion.fast}ms ${motion.standard}`,
            }}
          >
            <input
              className="sh-composer-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              placeholder={pending ? "Add a note, or just send…" : "Type a message…"}
              aria-label="Message"
              style={{
                ...MESSAGE_TEXT,
                flex: 1,
                minWidth: 0,
                padding: `${space.x1}px 0`,
                border: "none",
                outline: "none",
                background: "transparent",
                color: colors.text,
              }}
            />
            <IconButton
              label="Take a photo"
              onClick={() => cameraRef.current?.click()}
              disabled={sending !== null}
            >
              <CameraIcon size={22} />
            </IconButton>
            <IconButton
              label="Attach a picture"
              onClick={() => fileRef.current?.click()}
              disabled={sending !== null}
            >
              <ImageIcon size={22} />
            </IconButton>
          </div>
          <button
            type="submit"
            disabled={!canSend}
            aria-label="Send"
            style={{
              width: 52,
              height: 52,
              flex: "0 0 auto",
              display: "grid",
              placeItems: "center",
              borderRadius: radius.pill,
              border: "none",
              background: canSend ? colors.accent : colors.track,
              color: canSend ? colors.accentInk : colors.textFaint,
              cursor: canSend ? "pointer" : "default",
              transition: `background-color ${motion.fast}ms ${motion.standard}, color ${motion.fast}ms ${motion.standard}`,
            }}
          >
            <SendIcon size={22} />
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * The first screen of a conversation: a greeting, the two things a first visit
 * most often wants as real buttons, and where typed words go.
 *
 * The last line is the disclosure the header used to carry ("powered by Groq"):
 * typed chat leaves the country, which the voice line does not (docs/05 Q14),
 * so it is said once here in plain words rather than dropped with the provider
 * name.
 */
function Welcome({
  onCamera,
  onOpenVoice,
  disabled,
}: {
  onCamera: () => void;
  onOpenVoice?: (() => void) | undefined;
  disabled: boolean;
}) {
  const { colors } = useTheme();
  return (
    <div
      data-motion="enter"
      style={{
        margin: "auto 0",
        padding: `${space.x3}px ${space.x1}px`,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        textAlign: "center",
        gap: space.x2,
        animation: `sensor-rise ${motion.base}ms ${motion.standard} both`,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 64,
          height: 64,
          borderRadius: radius.pill,
          display: "grid",
          placeItems: "center",
          background: colors.accentSoft,
          color: colors.accent,
        }}
      >
        <ChatIcon size={30} />
      </span>
      <div>
        <h2 style={{ ...typography.title, margin: 0, color: colors.text }}>
          Hello! How can I help today?
        </h2>
        <p
          style={{
            ...MESSAGE_TEXT,
            margin: `${space.x1}px auto 0`,
            maxWidth: "30ch",
            color: colors.textMuted,
          }}
        >
          Type a message below, or show me a medicine strip or a letter and I’ll read it for you.
        </p>
      </div>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "center",
          gap: space.x1,
        }}
      >
        <PillButton onClick={onCamera} disabled={disabled} icon={<CameraIcon size={19} />}>
          Show a photo
        </PillButton>
        {onOpenVoice && (
          <PillButton onClick={onOpenVoice} icon={<MicIcon size={19} />}>
            Talk instead
          </PillButton>
        )}
      </div>
      <p style={{ ...typography.caption, margin: 0, color: colors.textFaint, maxWidth: "36ch" }}>
        Typed messages are answered by Groq, a service outside India.
      </p>
    </div>
  );
}

/** A quiet bordered pill: the secondary action, at 44px. */
function PillButton({
  children,
  onClick,
  icon,
  disabled = false,
}: {
  children: React.ReactNode;
  onClick: () => void;
  icon?: React.ReactNode;
  disabled?: boolean;
}) {
  const { colors } = useTheme();
  const { pressed, handlers } = usePressState();
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      {...handlers}
      style={{
        ...typography.heading,
        display: "inline-flex",
        alignItems: "center",
        gap: space.x1,
        minHeight: TOUCH_MIN,
        padding: `0 ${space.x2}px`,
        borderRadius: radius.pill,
        border: `1px solid ${colors.borderStrong}`,
        background: pressed && !disabled ? colors.cardPressed : colors.card,
        color: colors.text,
        opacity: disabled ? 0.5 : 1,
        cursor: disabled ? "default" : "pointer",
        transition: `background-color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      {icon && <span style={{ color: colors.accent }}>{icon}</span>}
      {children}
    </button>
  );
}

/** A round icon-only button inside the composer. Its label is what it announces. */
function IconButton({
  children,
  label,
  onClick,
  disabled = false,
  size = TOUCH_MIN,
}: {
  children: React.ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  size?: number;
}) {
  const { colors } = useTheme();
  const { pressed, handlers } = usePressState();
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      {...handlers}
      style={{
        width: size,
        height: size,
        flex: "0 0 auto",
        display: "grid",
        placeItems: "center",
        borderRadius: radius.pill,
        border: "none",
        background: pressed && !disabled ? colors.cardPressed : "transparent",
        color: colors.textMuted,
        opacity: disabled ? 0.45 : 1,
        cursor: disabled ? "default" : "pointer",
        transition: `background-color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      {children}
    </button>
  );
}

/** Three dots while a reply is on its way. The label is the fact; the motion is not. */
function TypingDots() {
  const { colors } = useTheme();
  return (
    <span
      role="status"
      aria-label="Shravaan is replying"
      style={{ display: "inline-flex", gap: 5, padding: "6px 2px" }}
    >
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          style={{
            width: 8,
            height: 8,
            borderRadius: radius.pill,
            background: colors.textFaint,
            animation: `sh-typing 1.2s ${i * 0.16}s ease-in-out infinite`,
          }}
        />
      ))}
    </span>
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
  const { colors, cardShadow } = useTheme();
  const mine = role === "user";
  return (
    <div style={{ display: "flex", justifyContent: mine ? "flex-end" : "flex-start" }}>
      <div
        style={{
          ...MESSAGE_TEXT,
          maxWidth: "82%",
          // An image-only turn has no text, and the usual padding would frame
          // it in a band of colour. Tighten to the picture and let it be the
          // bubble.
          padding: image && !text ? 4 : `${space.x1_5}px ${space.x2}px`,
          borderRadius: radius.xl,
          borderBottomRightRadius: mine ? 6 : radius.xl,
          borderBottomLeftRadius: mine ? radius.xl : 6,
          background: mine ? colors.accent : colors.card,
          border: mine ? "none" : `1px solid ${colors.border}`,
          boxShadow: mine ? undefined : cardShadow,
          color: mine ? colors.accentInk : colors.text,
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
          opacity: pending && text ? 0.75 : 1,
        }}
      >
        {image && (
          <img
            src={image}
            alt="Attached"
            style={{
              display: "block",
              maxWidth: "100%",
              borderRadius: radius.lg,
              marginBottom: text ? space.x1 : 0,
            }}
          />
        )}
        {pending && !text ? <TypingDots /> : text}
        {speak && text && <SpeakButton text={text} token={speak} />}
      </div>
    </div>
  );
}
