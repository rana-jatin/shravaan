import { useEffect, useRef, useState } from "react";
import { SPEAKABLE_LANGUAGES } from "@sp-i/web-client/languages.ts";
import { ChatApiError, sendChatMessage, WS_BASE, type ChatReply } from "./backend";
import { fileToDataUrl, ImageInputError } from "./imageInput";
import { markPhotoNoticeSeen, PHOTO_NOTICE, photoNoticeSeen } from "./photoNotice";
import { SpeakButton } from "./SpeakButton";
import { useDeviceSocket } from "./useDeviceSocket";
import { useDeviceTalk } from "./useDeviceTalk";
import { haptics } from "./services/haptics";
import { CameraIcon, GlobeIcon, MicIcon, StopIcon } from "./components/icons";
import { TOUCH_MIN, usePressState } from "./components/primitives";
import { useTheme } from "./theme/ThemeContext";
import { motion, radius, space, typography } from "./theme/theme";

/** What the screen says under the mic, per connection state: a title and a plain next step. */
const READY = { title: "Tap to talk", hint: "I’m ready when you are" };
const STATUS: Record<string, { title: string; hint: string }> = {
  idle: { title: "Connecting…", hint: "One moment" },
  connecting: { title: "Connecting…", hint: "One moment" },
  ready: READY,
  closed: { title: "Disconnected", hint: "Tap Reconnect below to start again" },
  error: { title: "Couldn’t connect", hint: "Check the connection, then tap Reconnect" },
};

/**
 * What the call is talked through: this screen's own microphone and speaker,
 * or the companion device in the room (see services/deviceTalk.ts).
 */
type Through = "here" | "companion";

/** Remembered per browser, as a convenience. Losing it costs one tap. */
const THROUGH_KEY = "shravaan.voiceThrough";

function storedThrough(): Through {
  try {
    return window.localStorage.getItem(THROUGH_KEY) === "companion" ? "companion" : "here";
  } catch {
    return "here";
  }
}

function storeThrough(through: Through): void {
  try {
    window.localStorage.setItem(THROUGH_KEY, through);
  } catch {
    // A private window, or blocked site data: the choice lasts as long as the page.
  }
}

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
 * TWO THINGS TO TALK THROUGH, where the server offers the second
 * (TAP_TO_TALK_ENABLED). "This device" is the call above. "Companion device"
 * hangs that call up and has the tap wake the device in the room instead (the
 * ESP32), which answers on its own speaker: see services/deviceTalk.ts. A
 * second tap, or switching back to "This device", switches its microphone off
 * at once. Never both at once, because two open ears in one room both answer,
 * and each hears the other's reply.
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
  const { colors, cardShadow } = useTheme();
  const [locale, setLocale] = useState("");
  const { status, talking, error, connect, disconnect, toggleTalk, setMicMuted } =
    useDeviceSocket();
  const [through, setThrough] = useState<Through>(storedThrough);
  const talk = useDeviceTalk(through === "companion");
  // Offered only where the server has tap to talk and admits this phone. Not
  // known yet is not "no": a remembered choice of the companion holds until
  // the first answer, rather than opening this screen's microphone meanwhile.
  const offered =
    talk.status === null ? null : talk.status.available || talk.status.reason === "unreachable";
  const mode: Through = through === "companion" && offered !== false ? "companion" : "here";
  // One conversation per visit to this tab, as the chat screen has one per
  // mount: the server closes it into an episode when it goes quiet.
  const [thread] = useState(() => crypto.randomUUID());
  const [shown, setShown] = useState<Shown | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  const [noticeSeen, setNoticeSeen] = useState(photoNoticeSeen);
  const cameraRef = useRef<HTMLInputElement>(null);
  // A newer photo supersedes one still being looked at.
  const sends = useRef(0);

  // This screen's own call is open only while it is the one talked through.
  // Two open ears in one room both answer, and each hears the other's reply.
  // On mount, and on every switch — not on `locale`: changing that takes
  // effect on the next connect, same as the dashboard's
  // disabled-while-connected select below.
  useEffect(() => {
    if (mode === "here") connect(WS_BASE, { localeHint: locale || undefined });
    else disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  function choose(next: Through) {
    if (next !== through) haptics.selection();
    // Leaving the companion switches its microphone off now, rather than
    // after its quiet pause: the screen is about to open its own, and the two
    // must never both be listening.
    if (through === "companion" && next === "here") talk.sleep();
    setThrough(next);
    storeThrough(next);
  }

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

  const busy = connected || status === "connecting";
  const companion = talk.status?.available ? talk.status : null;
  const said =
    mode === "companion"
      ? companionSays(talk.status, talk.busy)
      : connected
        ? talking
          ? { title: "Listening…", hint: "Tap the button when you’re done" }
          : READY
        : (STATUS[status] ?? { title: status, hint: "" });

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        height: "100%",
        overflowY: "auto",
        padding: `${space.x3}px ${space.x2}px`,
        gap: space.x3,
      }}
    >
      {offered && <ThroughSwitch value={mode} onChange={choose} />}

      {mode === "here" && (
        <div style={{ width: "100%", maxWidth: 360 }}>
          <label
            style={{
              ...typography.label,
              display: "flex",
              alignItems: "center",
              gap: space.x1,
              color: colors.textMuted,
            }}
          >
            <GlobeIcon size={16} />
            Language
          </label>
          <select
            value={locale}
            onChange={(e) => setLocale(e.target.value)}
            disabled={busy}
            aria-label="Language"
            style={{
              ...typography.heading,
              display: "block",
              width: "100%",
              minHeight: 48,
              marginTop: space.x1,
              padding: `0 ${space.x2}px`,
              borderRadius: radius.md,
              border: `1px solid ${colors.borderStrong}`,
              background: colors.card,
              color: colors.text,
              opacity: busy ? 0.7 : 1,
            }}
          >
            <option value="">Automatic</option>
            {SPEAKABLE_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.name}
              </option>
            ))}
          </select>
          {/* The language is sent when the call opens, so it is fixed while one
            is open. Saying how to change it beats a control that just ignores
            the tap. */}
          {connected && (
            <p
              style={{
                ...typography.caption,
                color: colors.textFaint,
                margin: `${space.half}px 0 0`,
              }}
            >
              To change it, tap Disconnect below, choose, then Reconnect.
            </p>
          )}
        </div>
      )}

      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: space.x2,
          minHeight: 260,
        }}
      >
        {mode === "here" ? (
          <MicButton connected={connected} talking={talking} onPress={toggleTalk} />
        ) : (
          // A tap while it listens is the stop: its microphone goes off now, not
          // after the quiet pause it would otherwise wait for.
          <MicButton
            // Enabled whenever the server offers it, even with no device
            // seen yet or a tap in flight: a tap with no device answers with
            // why (talk.problem), and one in flight is ignored, so the button
            // does not flicker grey between wake and stop.
            connected={companion !== null}
            talking={companion?.listening ?? false}
            onPress={() => {
              if (talk.busy) return;
              if (companion?.listening) talk.sleep();
              else talk.wake();
            }}
          />
        )}
        <div aria-live="polite" style={{ textAlign: "center" }}>
          <p style={{ ...typography.title, margin: 0, color: colors.text }}>{said.title}</p>
          {said.hint && (
            <p
              style={{
                fontSize: 16,
                lineHeight: 1.45,
                margin: `${space.half}px 0 0`,
                color: colors.textMuted,
              }}
            >
              {said.hint}
            </p>
          )}
          {mode === "companion" && talk.problem && (
            <p style={{ ...typography.body, color: colors.notice, margin: `${space.x1}px 0 0` }}>
              {talk.problem}
            </p>
          )}
        </div>
      </div>

      <div
        style={{
          width: "100%",
          maxWidth: 360,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
        }}
      >
        {shown && (
          <div
            style={{
              alignSelf: "stretch",
              display: "flex",
              gap: space.x1_5,
              marginBottom: space.x1_5,
              padding: space.x1_5,
              borderRadius: radius.lg,
              background: colors.card,
              border: `1px solid ${colors.border}`,
              boxShadow: cardShadow,
              textAlign: "left",
              // A long label must not push the call's own controls off screen.
              maxHeight: "38vh",
              overflowY: "auto",
            }}
          >
            <img
              src={shown.image}
              alt="The photo you showed"
              style={{
                width: 60,
                height: 60,
                objectFit: "cover",
                borderRadius: radius.sm,
                flexShrink: 0,
              }}
            />
            <div
              style={{
                flex: 1,
                minWidth: 0,
                color: colors.text,
                fontSize: 16,
                lineHeight: 1.5,
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
              }}
            >
              {looking && <span style={{ color: colors.textMuted }}>Looking at your picture…</span>}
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
                    <p
                      style={{
                        ...typography.body,
                        color: colors.textMuted,
                        margin: `${space.x1}px 0 0`,
                      }}
                    >
                      You can ask about it out loud, too.
                    </p>
                  )}
                </>
              )}
              {shown.error && (
                <>
                  <span style={{ color: colors.notice }}>{shown.error}</span>
                  {shown.retryable && (
                    <div style={{ marginTop: space.x1 }}>
                      <QuietButton onClick={() => void show(shown.image)}>Try again</QuietButton>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* `capture` opens the back camera directly, as the chat's camera
            button does: one tap for somebody holding a strip of tablets in the
            other hand. */}
        <input
          ref={cameraRef}
          type="file"
          accept="image/*"
          capture="environment"
          onChange={(e) => void handlePick(e)}
          style={{ display: "none" }}
        />
        <QuietButton
          onClick={() => cameraRef.current?.click()}
          disabled={looking}
          icon={<CameraIcon size={20} />}
        >
          {shown ? "Show another photo" : "Show a photo"}
        </QuietButton>
        <p
          style={{
            ...typography.caption,
            color: colors.textFaint,
            textAlign: "center",
            margin: `${space.x1}px 0 0`,
          }}
        >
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
          <p style={{ ...typography.body, color: colors.notice, margin: `${space.half}px 0 0` }}>
            {pickError}
          </p>
        )}
      </div>

      {mode === "here" && (
        <div style={{ textAlign: "center" }}>
          {error && (
            <p style={{ ...typography.body, color: colors.notice, margin: `0 0 ${space.x1}px` }}>
              {error}
            </p>
          )}
          <button
            type="button"
            onClick={() =>
              busy ? disconnect() : connect(WS_BASE, { localeHint: locale || undefined })
            }
            style={{
              ...typography.heading,
              minHeight: TOUCH_MIN,
              padding: `0 ${space.x2}px`,
              border: "none",
              background: "transparent",
              color: busy ? colors.textMuted : colors.accent,
              textDecoration: "underline",
              textUnderlineOffset: 4,
              cursor: "pointer",
            }}
          >
            {busy ? "Disconnect" : "Reconnect"}
          </button>
        </div>
      )}
    </div>
  );
}

/** The words under the mic while the companion device is the one talked through. */
function companionSays(
  status: ReturnType<typeof useDeviceTalk>["status"],
  busy: boolean,
): { title: string; hint: string } {
  if (status === null) return { title: "Connecting…", hint: "One moment" };
  if (!status.available) {
    return {
      title: "Couldn’t reach the server",
      hint: "Check the connection. It tries again by itself.",
    };
  }
  if (status.devices === 0) {
    return {
      title: "Companion device not connected",
      hint: "Check it’s switched on, and on the same Wi-Fi",
    };
  }
  // Busy is a tap on its way: a stop if it was listening, a wake if not.
  if (busy) {
    return {
      title: status.listening ? "Switching its mic off…" : "Waking it…",
      hint: "One moment",
    };
  }
  if (status.listening) {
    return {
      title: "Listening on the companion device…",
      hint: "Speak to it, and it answers on its own speaker. Tap the button to switch its mic off.",
    };
  }
  return {
    title: "Tap to talk",
    hint: "The companion device will listen, and answer on its own speaker",
  };
}

/**
 * This screen, or the companion device: one control with one answer, so a
 * radio group rather than two buttons. Only shown where the server offers the
 * companion (see `offered`), so it never presents a choice that cannot work.
 */
function ThroughSwitch({ value, onChange }: { value: Through; onChange: (next: Through) => void }) {
  const { colors } = useTheme();
  const options: Array<{ id: Through; label: string }> = [
    { id: "here", label: "This device" },
    { id: "companion", label: "Companion device" },
  ];
  return (
    <div style={{ width: "100%", maxWidth: 360 }}>
      <div
        role="radiogroup"
        aria-label="Talk through"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
          gap: 3,
          padding: 3,
          background: colors.cardSunken,
          border: `1px solid ${colors.border}`,
          borderRadius: radius.pill,
        }}
      >
        {options.map((option) => {
          const selected = option.id === value;
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(option.id)}
              style={{
                ...typography.label,
                minHeight: TOUCH_MIN - 6,
                padding: `${space.x1}px ${space.x1}px`,
                border: "none",
                borderRadius: radius.pill,
                background: selected ? colors.accent : "transparent",
                color: selected ? colors.accentInk : colors.textMuted,
                cursor: "pointer",
                transition: `background-color ${motion.fast}ms ${motion.standard}, color ${motion.fast}ms ${motion.standard}`,
              }}
            >
              {option.label}
            </button>
          );
        })}
      </div>
      <p
        style={{
          ...typography.caption,
          color: colors.textFaint,
          textAlign: "center",
          margin: `${space.half}px 0 0`,
        }}
      >
        {value === "here"
          ? "Uses this screen’s microphone and speaker."
          : "Uses the companion device’s microphone and speaker. This screen stays quiet."}
      </p>
    </div>
  );
}

/**
 * The one big control on this screen, and nothing about it is alarming.
 *
 * It used to turn red while listening. Red on a button somebody is holding a
 * conversation through reads as "error" or "recording, careful", which is the
 * opposite of what a companion should feel like. It stays in the accent; the
 * icon changes to a stop square, the words under it say "Listening…", and a
 * soft halo breathes behind it — three signals, and the colour is not one of
 * them. The halo is the only moving thing on the screen and switches off under
 * reduced motion with everything else (index.css).
 */
function MicButton({
  connected,
  talking,
  onPress,
}: {
  connected: boolean;
  talking: boolean;
  onPress: () => void;
}) {
  const { colors, raisedShadow } = useTheme();
  const { pressed, handlers } = usePressState();
  return (
    <div
      style={{
        position: "relative",
        width: 176,
        height: 176,
        display: "grid",
        placeItems: "center",
      }}
    >
      <span
        aria-hidden="true"
        style={{
          position: "absolute",
          inset: 0,
          borderRadius: radius.pill,
          background: connected ? colors.accentSoft : "transparent",
          animation: talking ? "sh-breathe 2.4s ease-in-out infinite" : undefined,
          transition: `background-color ${motion.base}ms ${motion.standard}`,
        }}
      />
      <span
        aria-hidden="true"
        style={{
          position: "absolute",
          inset: 16,
          borderRadius: radius.pill,
          background: connected ? colors.accentSoft : "transparent",
        }}
      />
      <button
        type="button"
        onClick={onPress}
        disabled={!connected}
        aria-label={talking ? "Stop talking" : "Start talking"}
        aria-pressed={talking}
        {...handlers}
        style={{
          position: "relative",
          width: 120,
          height: 120,
          borderRadius: radius.pill,
          border: "none",
          display: "grid",
          placeItems: "center",
          color: connected ? colors.accentInk : colors.textFaint,
          background: connected ? colors.accent : colors.track,
          boxShadow: connected ? raisedShadow : undefined,
          opacity: pressed && connected ? 0.88 : 1,
          cursor: connected ? "pointer" : "default",
          transition: `background-color ${motion.base}ms ${motion.standard}, opacity ${motion.fast}ms linear`,
        }}
      >
        {talking ? <StopIcon size={40} /> : <MicIcon size={48} strokeWidth={1.8} />}
      </button>
    </div>
  );
}

/** A bordered pill for the secondary actions here: show a photo, try again. */
function QuietButton({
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
        minHeight: TOUCH_MIN + 4,
        padding: `0 ${space.x2 + space.half}px`,
        borderRadius: radius.pill,
        border: `1px solid ${colors.borderStrong}`,
        background: pressed && !disabled ? colors.cardPressed : colors.card,
        color: disabled ? colors.textFaint : colors.text,
        cursor: disabled ? "default" : "pointer",
        transition: `background-color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      {icon && <span style={{ color: colors.accent }}>{icon}</span>}
      {children}
    </button>
  );
}
