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
import { greet, useDisplayName } from "./profile";
import { SpeakButton } from "./SpeakButton";
import {
  CameraIcon,
  ChatIcon,
  ChevronRightIcon,
  CloseIcon,
  HeartPulseIcon,
  ImageIcon,
  InfoIcon,
  MicIcon,
  RefreshIcon,
  SendIcon,
  SparkleIcon,
} from "./components/icons";
import { Companion } from "./components/illustrations";
import { Button, IconBadge, usePressState, type Tint } from "./components/primitives";
import { useToast } from "./components/Toast";
import { greeting } from "./services/format";
import { haptics } from "./services/haptics";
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
 * DRAWN FROM THE THEME, AND SET LARGE. Message text is 18px: a conversation is
 * read, not glanced at, and many of the people it is for read with glasses.
 * Every control is at least 52px.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE WELCOME IS A FRIEND, NOT A FORM. The companion, a greeting by name and
 * time of day, one sentence of what it can do, and the two things a first visit
 * most needs — a photo, or a voice — as the two biggest buttons on the screen.
 * Under them, four ways in for somebody who does not know what to type.
 *
 * THE SUGGESTIONS NEVER PUT WORDS IN THE MODEL'S MOUTH ABOUT HEALTH. "How am I
 * doing today?" is the one a person most wants answered, and the chat model
 * cannot see a single reading — asked, it would invent an answer about
 * somebody's health. So that suggestion opens the Health tab, which shows the
 * readings themselves. The two photo ones fill in a question and open the
 * camera; nothing is sent until the person sends it. Only "I'd like to talk"
 * sends at once, because it is a message and nothing else.
 * ─────────────────────────────────────────────────────────────────────────────
 */

/**
 * The POST, or the chat socket when this build was made with
 * VITE_CHAT_TRANSPORT=ws. Same arguments, same answer; only the socket streams.
 */
const send: typeof sendChatOverSocket = CHAT_OVER_SOCKET ? sendChatOverSocket : sendChatMessage;

/** One send, kept whole so a retry repeats it exactly. */
type Outgoing = { text: string; image: string | null; history: ChatTurn[] };

/** The widest the conversation gets, on a desktop. */
const COLUMN_MAX = 760;

/** Side padding that keeps the conversation in a centred column of COLUMN_MAX. */
function gutter(min: number): string {
  return `max(${min}px, calc((100% - ${COLUMN_MAX}px) / 2))`;
}

/** Message text: the body token, kept as its own name because a conversation is read, not glanced at. */
const MESSAGE_TEXT = typography.body;

export function ChatPanel({
  onOpenVoice,
  onOpenHealth,
}: {
  onOpenVoice?: (() => void) | undefined;
  onOpenHealth?: (() => void) | undefined;
}) {
  const { colors, gradients } = useTheme();
  const toast = useToast();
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
  const inputRef = useRef<HTMLInputElement>(null);
  const [noticeSeen, setNoticeSeen] = useState(photoNoticeSeen);

  // To the newest message — but not on an empty conversation, where "the
  // bottom" is the foot of the welcome and would scroll the companion and the
  // greeting out of sight before anybody had read them.
  const started = messages.length > 0 || sending !== null || error !== null;
  useEffect(() => {
    if (started) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [started, messages, sending, error]);

  async function handlePick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Cleared straight away so picking the SAME photo twice in a row still
    // fires a change event — the input keeps its value otherwise.
    e.target.value = "";
    if (!file) return;

    setError(null);
    try {
      setPending(await fileToDataUrl(file));
      haptics.selection();
      toast("Picture attached. Tap send when you’re ready.");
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

  /** The send itself, shared by the composer and the "I'd like to talk" suggestion. */
  function submit(text: string, image: string | null) {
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
    haptics.selection();
    // A new message supersedes a failed one; its bubble stays, unanswered.
    void deliver({ text, image, history });
  }

  function handleSend(e: React.FormEvent) {
    e.preventDefault();
    submit(input.trim(), pending);
  }

  /** A suggestion that needs a photo: the question is filled in, and the camera opens. */
  function askAboutPhoto(question: string) {
    setInput(question);
    cameraRef.current?.click();
  }

  const canSend = (input.trim() !== "" || pending !== null) && sending === null;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div
        style={{
          flex: 1,
          overflowY: "auto",
          // A column, not the window's width: on a desktop the bubbles ran
          // edge to edge while every other tab is centred (review,
          // 2026-12-15). Padding rather than a max-width, so the scrollbar
          // stays at the window's edge.
          padding: `${space.x2}px ${gutter(space.x2)} ${space.x3}px`,
          display: "flex",
          flexDirection: "column",
          gap: space.x2,
          background: messages.length === 0 ? gradients.glow : undefined,
        }}
      >
        {messages.length === 0 && (
          <Welcome
            onCamera={() => cameraRef.current?.click()}
            onOpenVoice={onOpenVoice}
            onOpenHealth={onOpenHealth}
            onReadLabel={() => askAboutPhoto("Can you read this label for me?")}
            onWhatIsThis={() => askAboutPhoto("What is this?")}
            onTalk={() => submit("I’d like to talk.", null)}
            disabled={sending !== null}
          />
        )}

        {messages.map((m, i) => (
          <Bubble
            key={i}
            role={m.role}
            text={m.content}
            image={m.image}
            speak={m.speak}
            // The face beside the first of a run of replies, not every one.
            showAvatar={m.role === "assistant" && messages[i - 1]?.role !== "assistant"}
          />
        ))}

        {sending && (
          <Bubble
            role="assistant"
            // A photo takes longer than text, and dots alone for ten seconds
            // read as nothing happening.
            text={streamed ?? ""}
            thinking={sending.image ? "Looking at your picture" : "Thinking"}
            showAvatar={messages.at(-1)?.role !== "assistant"}
            pending
          />
        )}
        {error && (
          <ErrorCard message={error} onRetry={failed ? () => void deliver(failed) : undefined} />
        )}
        <div ref={bottomRef} />
      </div>

      <form
        onSubmit={(e) => void handleSend(e)}
        style={{
          padding: `${space.x1_5}px ${gutter(space.x1_5)}`,
          borderTop: `1px solid ${colors.border}`,
          background: colors.background,
        }}
      >
        {pending && (
          <div
            data-motion="enter"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: space.x1_5,
              marginBottom: space.x1_5,
              padding: space.x1_5,
              borderRadius: radius.lg,
              background: colors.card,
              border: `1.5px solid ${colors.accent}`,
              animation: `sh-bubble-in ${motion.base}ms ${motion.standard} both`,
            }}
          >
            <img
              src={pending}
              alt="The picture you are about to send"
              style={{
                width: 88,
                height: 88,
                objectFit: "cover",
                borderRadius: radius.md,
                flex: "0 0 auto",
              }}
            />
            <span
              style={{ ...typography.label, fontWeight: 500, flex: 1, color: colors.textMuted }}
            >
              <span style={{ ...typography.heading, display: "block", color: colors.text }}>
                Picture attached
              </span>
              {/* The biggest difference measured: the same carton held close was
                  read without a wrong value in five tries, and at arm's length
                  it was not (backend/scripts/verify-vision.ts). */}
              For small print, hold it close so the words fill the screen, in good light.
              {!noticeSeen && (
                <>
                  <br />
                  {PHOTO_NOTICE}
                </>
              )}
            </span>
            <IconButton label="Remove picture" onClick={() => setPending(null)}>
              <CloseIcon size={22} />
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
              gap: 0,
              minHeight: 58,
              padding: `0 ${space.half}px 0 ${space.x2 + space.half}px`,
              borderRadius: radius.pill,
              background: colors.card,
              border: `2px solid ${focused ? colors.accent : colors.borderStrong}`,
              boxShadow: focused ? `0 0 0 4px ${colors.accentSoft}` : undefined,
              transition: `border-color ${motion.fast}ms ${motion.standard}, box-shadow ${motion.fast}ms ${motion.standard}`,
            }}
          >
            <input
              ref={inputRef}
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
              <CameraIcon size={24} />
            </IconButton>
            <IconButton
              label="Attach a picture"
              onClick={() => fileRef.current?.click()}
              disabled={sending !== null}
            >
              <ImageIcon size={24} />
            </IconButton>
          </div>
          <SendButton enabled={canSend} />
        </div>
      </form>
    </div>
  );
}

/**
 * The first screen of a conversation: the companion, a greeting, the two
 * things a first visit most often wants as real buttons, and four ways in.
 *
 * The last line is the disclosure the header used to carry ("powered by Groq"):
 * typed chat leaves the country, which the voice line does not (docs/05 Q14),
 * so it is said once here in plain words rather than dropped with the provider
 * name.
 */
function Welcome({
  onCamera,
  onOpenVoice,
  onOpenHealth,
  onReadLabel,
  onWhatIsThis,
  onTalk,
  disabled,
}: {
  onCamera: () => void;
  onOpenVoice?: (() => void) | undefined;
  onOpenHealth?: (() => void) | undefined;
  onReadLabel: () => void;
  onWhatIsThis: () => void;
  onTalk: () => void;
  disabled: boolean;
}) {
  const { colors } = useTheme();
  const name = useDisplayName();
  const [now] = useState(() => Date.now());
  return (
    <div
      data-motion="enter"
      style={{
        margin: "auto 0",
        padding: `${space.x1}px ${space.half}px`,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        textAlign: "center",
        gap: space.x2,
        animation: `sensor-rise ${motion.slow}ms ${motion.standard} both`,
      }}
    >
      <Companion size={132} />
      <div>
        <h2 style={{ ...typography.title, margin: 0, color: colors.text }}>
          {greet(greeting(now), name)}!
        </h2>
        <p
          style={{
            ...MESSAGE_TEXT,
            margin: `${space.x1}px auto 0`,
            maxWidth: "28ch",
            color: colors.textMuted,
          }}
        >
          I’m here to chat, and to read things for you — a medicine strip, a letter, a sign.
        </p>
      </div>

      <div
        style={{
          width: "100%",
          maxWidth: 400,
          display: "flex",
          flexDirection: "column",
          gap: space.x1_5,
        }}
      >
        <Button
          variant="accent"
          size="lg"
          fullWidth
          onPress={onCamera}
          disabled={disabled}
          icon={<CameraIcon size={24} />}
          hint="Opens the camera. You can add a question before sending."
        >
          Take a photo
        </Button>
        {onOpenVoice && (
          <Button
            variant="soft"
            size="lg"
            fullWidth
            onPress={onOpenVoice}
            icon={<MicIcon size={24} />}
            hint="Opens the Voice tab, to talk out loud"
          >
            Talk to me
          </Button>
        )}
      </div>

      <section
        aria-label="Things you can ask"
        style={{ width: "100%", maxWidth: 400, textAlign: "left", marginTop: space.x1 }}
      >
        <h3
          style={{
            ...typography.label,
            color: colors.textMuted,
            margin: `0 0 ${space.x1}px`,
            display: "flex",
            alignItems: "center",
            gap: space.x1,
          }}
        >
          <SparkleIcon size={18} />
          Or try one of these
        </h3>
        <div style={{ display: "flex", flexDirection: "column", gap: space.x1 }}>
          <Suggestion
            tint="peach"
            icon={<CameraIcon size={22} />}
            title="Can you read this medicine label?"
            note="Opens the camera"
            onPress={onReadLabel}
            disabled={disabled}
          />
          <Suggestion
            tint="lavender"
            icon={<ImageIcon size={22} />}
            title="What is this object?"
            note="Opens the camera"
            onPress={onWhatIsThis}
            disabled={disabled}
          />
          <Suggestion
            tint="mint"
            icon={<ChatIcon size={22} />}
            title="I’d like to talk"
            note="Sends this to me now"
            onPress={onTalk}
            disabled={disabled}
          />
          {onOpenHealth && (
            <Suggestion
              tint="accent"
              icon={<HeartPulseIcon size={22} />}
              title="How am I doing today?"
              note="Opens your Health page"
              onPress={onOpenHealth}
            />
          )}
        </div>
      </section>

      <p style={{ ...typography.caption, margin: 0, color: colors.textFaint, maxWidth: "36ch" }}>
        Typed messages are answered by Groq, a service outside India.
      </p>
    </div>
  );
}

/** One suggestion: a full-width row, an icon on a tint, what it asks, and what tapping does. */
function Suggestion({
  icon,
  tint,
  title,
  note,
  onPress,
  disabled = false,
}: {
  icon: React.ReactNode;
  tint: Tint;
  title: string;
  /** What happens on a tap, said before it happens. */
  note: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const { colors, cardShadow } = useTheme();
  const { pressed, handlers } = usePressState();
  return (
    <button
      type="button"
      onClick={onPress}
      disabled={disabled}
      {...handlers}
      style={{
        display: "flex",
        alignItems: "center",
        gap: space.x1_5,
        width: "100%",
        minHeight: 64,
        padding: `${space.x1}px ${space.x1_5}px`,
        borderRadius: radius.lg,
        border: `1px solid ${colors.border}`,
        background: pressed && !disabled ? colors.cardPressed : colors.card,
        boxShadow: cardShadow,
        color: colors.text,
        textAlign: "left",
        opacity: disabled ? 0.5 : 1,
        cursor: disabled ? "default" : "pointer",
        transition: `background-color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      <IconBadge tint={tint} size={44}>
        {icon}
      </IconBadge>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ ...typography.heading, display: "block" }}>{title}</span>
        <span style={{ ...typography.caption, display: "block", color: colors.textMuted }}>
          {note}
        </span>
      </span>
      <span aria-hidden="true" style={{ color: colors.textFaint }}>
        <ChevronRightIcon size={20} />
      </span>
    </button>
  );
}

/** What went wrong, in the conversation where it went wrong, with the way to try again. */
function ErrorCard({ message, onRetry }: { message: string; onRetry?: (() => void) | undefined }) {
  const { colors } = useTheme();
  return (
    <div
      role="alert"
      data-motion="enter"
      style={{
        alignSelf: "stretch",
        display: "flex",
        gap: space.x1_5,
        padding: space.x2,
        borderRadius: radius.lg,
        background: colors.noticeSoft,
        border: `1px solid ${colors.border}`,
        animation: `sh-bubble-in ${motion.base}ms ${motion.standard} both`,
      }}
    >
      <span aria-hidden="true" style={{ color: colors.notice, paddingTop: 2 }}>
        <InfoIcon size={24} />
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <p style={{ ...typography.body, color: colors.text, margin: 0 }}>{message}</p>
        {onRetry ? (
          <div style={{ marginTop: space.x1_5 }}>
            <Button
              variant="accent"
              onPress={onRetry}
              icon={<RefreshIcon size={20} />}
              hint="Sends the same message again, with its picture"
            >
              Try again
            </Button>
          </div>
        ) : (
          <p
            style={{
              ...typography.caption,
              color: colors.textMuted,
              margin: `${space.half}px 0 0`,
            }}
          >
            You can type your message again below.
          </p>
        )}
      </div>
    </div>
  );
}

/** Send: the composer's one filled control, so it is never mistaken for the picture buttons. */
function SendButton({ enabled }: { enabled: boolean }) {
  const { colors, gradients } = useTheme();
  const { pressed, handlers } = usePressState();
  return (
    <button
      type="submit"
      disabled={!enabled}
      aria-label="Send"
      {...handlers}
      style={{
        width: 58,
        height: 58,
        flex: "0 0 auto",
        display: "grid",
        placeItems: "center",
        borderRadius: radius.pill,
        border: "none",
        background: enabled ? gradients.primary : colors.track,
        color: enabled ? colors.accentInk : colors.textFaint,
        cursor: enabled ? "pointer" : "default",
        transform: pressed && enabled ? "scale(0.95)" : undefined,
        transition: `background-color ${motion.fast}ms ${motion.standard}, color ${motion.fast}ms ${motion.standard}, transform ${motion.fast}ms ${motion.standard}`,
      }}
    >
      <SendIcon size={24} />
    </button>
  );
}

/** A round icon-only button inside the composer. Its label is what it announces. */
function IconButton({
  children,
  label,
  onClick,
  disabled = false,
  size = 48,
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
      title={label}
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
        color: colors.accent,
        opacity: disabled ? 0.45 : 1,
        cursor: disabled ? "default" : "pointer",
        transition: `background-color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      {children}
    </button>
  );
}

/**
 * While a reply is on its way: the words AND three dots. The words are the
 * fact — "Thinking…" — and they are on screen, not only announced, so nobody
 * has to read meaning into moving dots.
 */
function Thinking({ label }: { label: string }) {
  const { colors } = useTheme();
  return (
    <span
      role="status"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: space.x1_5,
        color: colors.textMuted,
      }}
    >
      <span>{label}…</span>
      <span aria-hidden="true" style={{ display: "inline-flex", gap: 5 }}>
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            style={{
              width: 9,
              height: 9,
              borderRadius: radius.pill,
              background: colors.primary,
              animation: `sh-typing 1.2s ${i * 0.16}s ease-in-out infinite`,
            }}
          />
        ))}
      </span>
    </span>
  );
}

/** The companion's face beside its replies: small, still, the same one as on the welcome. */
function Avatar({ visible }: { visible: boolean }) {
  const { colors } = useTheme();
  return (
    <span
      aria-hidden="true"
      style={{
        width: 40,
        height: 40,
        flex: "0 0 auto",
        borderRadius: radius.pill,
        background: visible ? colors.accentSoft : "transparent",
        display: "grid",
        placeItems: "center",
        alignSelf: "flex-end",
      }}
    >
      {visible && <Companion size={34} still />}
    </span>
  );
}

function Bubble({
  role,
  text,
  image,
  speak,
  showAvatar = false,
  thinking,
  pending = false,
}: {
  role: "user" | "assistant";
  text: string;
  image?: string | undefined;
  /** The server's signature on a photo's reply; see SpeakButton. */
  speak?: string | undefined;
  showAvatar?: boolean;
  /** What the reply on its way is doing, while it has no words yet. */
  thinking?: string;
  pending?: boolean;
}) {
  const { colors, cardShadow, gradients } = useTheme();
  const mine = role === "user";
  return (
    <div
      data-motion="enter"
      style={{
        display: "flex",
        alignItems: "flex-end",
        gap: space.x1,
        justifyContent: mine ? "flex-end" : "flex-start",
        // Plays once, on arrival: a bubble already on screen never moves again.
        animation: `sh-bubble-in ${motion.base}ms ${motion.standard} both`,
      }}
    >
      {!mine && <Avatar visible={showAvatar} />}
      <div
        style={{
          ...MESSAGE_TEXT,
          maxWidth: mine ? "84%" : "calc(100% - 56px)",
          // An image-only turn has no text, and the usual padding would frame
          // it in a band of colour. Tighten to the picture and let it be the
          // bubble.
          padding: image && !text ? 5 : `${space.x1_5}px ${space.x2}px`,
          borderRadius: radius.xl,
          borderBottomRightRadius: mine ? 8 : radius.xl,
          borderBottomLeftRadius: mine ? radius.xl : 8,
          background: mine ? gradients.primary : colors.card,
          border: mine ? "none" : `1px solid ${colors.border}`,
          boxShadow: mine ? undefined : cardShadow,
          color: mine ? colors.accentInk : colors.text,
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
          opacity: pending && text ? 0.8 : 1,
        }}
      >
        {image && (
          <img
            src={image}
            alt={mine ? "The picture you sent" : "Picture"}
            style={{
              display: "block",
              width: "100%",
              maxHeight: 340,
              objectFit: "cover",
              borderRadius: radius.lg,
              marginBottom: text ? space.x1 : 0,
            }}
          />
        )}
        {pending && !text ? <Thinking label={thinking ?? "Thinking"} /> : text}
        {speak && text && <SpeakButton text={text} token={speak} />}
      </div>
    </div>
  );
}
