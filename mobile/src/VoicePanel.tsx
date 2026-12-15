import { useEffect, useRef, useState } from "react";
import { SPEAKABLE_LANGUAGES } from "@sp-i/web-client/languages.ts";
import { ChatApiError, sendChatMessage, WS_BASE, type ChatReply } from "./backend";
import { fileToDataUrl, ImageInputError } from "./imageInput";
import { markPhotoNoticeSeen, PHOTO_NOTICE, photoNoticeSeen } from "./photoNotice";
import { SpeakButton } from "./SpeakButton";
import { useDeviceSocket } from "./useDeviceSocket";
import { useDeviceTalk } from "./useDeviceTalk";
import { haptics } from "./services/haptics";
import {
  CameraIcon,
  CheckIcon,
  CompanionDeviceIcon,
  GlobeIcon,
  MicIcon,
  PhoneIcon,
  RefreshIcon,
  StopIcon,
} from "./components/icons";
import { Button, IconBadge, TOUCH_MIN, usePressState } from "./components/primitives";
import { useToast } from "./components/Toast";
import { VoiceOrb, type OrbState } from "./components/VoiceOrb";
import { useTheme } from "./theme/ThemeContext";
import { motion, radius, space, typography } from "./theme/theme";

/** What the screen says under the mic, per connection state: a title and a plain next step. */
const READY = { title: "Ready when you are", hint: "Tap Start talking, and say hello" };
const STATUS: Record<string, { title: string; hint: string }> = {
  idle: { title: "Connecting…", hint: "One moment" },
  connecting: { title: "Connecting…", hint: "One moment" },
  ready: READY,
  closed: { title: "Disconnected", hint: "Tap Reconnect below to start again" },
  error: { title: "Couldn’t connect", hint: "Check the connection, then tap Reconnect" },
};

/**
 * The eleven languages in their own script, for the picker. Display only: the
 * code sent is the server's (`SPEAKABLE_LANGUAGES`), and a code missing here
 * falls back to its English name, so a twelfth language on the server cannot
 * break the picker. Somebody looking for their language looks for it written
 * the way they read it.
 */
const NATIVE_NAME: Record<string, string> = {
  "hi-IN": "हिन्दी",
  "bn-IN": "বাংলা",
  "ta-IN": "தமிழ்",
  "te-IN": "తెలుగు",
  "gu-IN": "ગુજરાતી",
  "kn-IN": "ಕನ್ನಡ",
  "ml-IN": "മലയാളം",
  "mr-IN": "मराठी",
  "pa-IN": "ਪੰਜਾਬੀ",
  "or-IN": "ଓଡ଼ିଆ",
  "en-IN": "English",
};

function languageName(code: string): { native: string; english: string } {
  if (!code) return { native: "Automatic", english: "I’ll follow your language" };
  const english = SPEAKABLE_LANGUAGES.find((l) => l.code === code)?.name ?? code;
  return { native: NATIVE_NAME[code] ?? english, english };
}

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
 * (TAP_TO_TALK_ENABLED). "This phone" is the call above. "My companion device"
 * hangs that call up and has the tap wake the device in the room instead (the
 * ESP32), which answers on its own speaker: see services/deviceTalk.ts. A
 * second tap, or switching back to "This phone", switches its microphone off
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
 *
 * THE ORB IS THE BUTTON. One large control in the middle of the screen, with
 * its action written on it ("Start talking", "Stop"), and the state in words
 * under it in a live region. The orb's motion repeats what the words say; see
 * VoiceOrb for which states it can honestly show.
 *
 * A LANGUAGE IS CHOSEN BEFORE A CALL, OR BY RESTARTING ONE. The language rides
 * on the hello, so it cannot change inside a call. It used to be a select that
 * went grey while connected, with a note saying to disconnect first; now a
 * choice made during a call says, on the button itself, that it restarts the
 * call in that language — the person's own tap, never a silent hang-up.
 */
export function VoicePanel() {
  const { colors, gradients } = useTheme();
  const toast = useToast();
  const [locale, setLocale] = useState("");
  const {
    status,
    talking,
    speaking,
    lastSid,
    error,
    connect,
    disconnect,
    toggleTalk,
    setMicMuted,
  } = useDeviceSocket();
  const [through, setThrough] = useState<Through>(storedThrough);
  const talk = useDeviceTalk(through === "companion");
  // Offered only where the server has tap to talk and admits this phone. Not
  // known yet is not "no": a remembered choice of the companion holds until
  // the first answer, rather than opening this screen's microphone meanwhile.
  const offered =
    talk.status === null ? null : talk.status.available || talk.status.reason === "unreachable";
  const mode: Through = through === "companion" && offered !== false ? "companion" : "here";
  const companionReady = talk.status !== null && talk.status.available && talk.status.devices > 0;
  // One conversation per visit to this tab, as the chat screen has one per
  // mount: the server closes it into an episode when it goes quiet.
  const [thread] = useState(() => crypto.randomUUID());
  const [shown, setShown] = useState<Shown | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  const [noticeSeen, setNoticeSeen] = useState(photoNoticeSeen);
  const cameraRef = useRef<HTMLInputElement>(null);
  // A newer photo supersedes one still being looked at.
  const sends = useRef(0);

  // Not shown on screen (see the words under the orb); kept for debugging.
  useEffect(() => {
    if (error) console.warn("voice:", error);
  }, [error]);

  // This screen's own call is open only while it is the one talked through.
  // Two open ears in one room both answer, and each hears the other's reply.
  // On mount, and on every switch — not on `locale`: changing that takes
  // effect on the next connect (see `chooseLanguage`).
  useEffect(() => {
    if (mode === "here") connect(WS_BASE, { localeHint: locale || undefined });
    else disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  function choose(next: Through) {
    if (next !== through) {
      haptics.selection();
      // Said only when it is true: with no device connected, "now talking
      // through your companion device" contradicted the card beside it, which
      // said Offline (review, 2026-12-15).
      toast(
        next === "here"
          ? "Now talking through this phone"
          : companionReady
            ? "Now talking through your companion device"
            : "Your companion device is offline. Switch it on to talk through it.",
      );
    }
    // Leaving the companion switches its microphone off now, rather than
    // after its quiet pause: the screen is about to open its own, and the two
    // must never both be listening.
    if (through === "companion" && next === "here") talk.sleep();
    setThrough(next);
    storeThrough(next);
  }

  const connected = status === "ready";
  const looking = shown !== null && shown.answer === null && shown.error === null;
  const busy = connected || status === "connecting";
  // A conversation is happening only once somebody has pressed Start talking
  // or the companion is answering. The socket opens by itself when this tab
  // does, and calling that "In a call", with an End call button under it,
  // before anybody had said a word, was one of the contradictions on the
  // demo (review, 2026-12-15).
  const inConversation = connected && (talking || speaking);
  const micProblem = connected && !talking && !speaking && error ? micMessage(error) : null;

  /**
   * A language chosen while a call is open restarts the call in it: the
   * language is sent in the hello, and the hello has been sent. Chosen with
   * no call open, it waits for the next connect, as the old select did.
   */
  function chooseLanguage(code: string) {
    if (code === locale) return;
    haptics.selection();
    setLocale(code);
    const named = code ? languageName(code).english : "Automatic";
    if (busy) {
      disconnect();
      connect(WS_BASE, { localeHint: code || undefined });
      toast(code ? `Restarting the call in ${named}` : "Restarting the call in your language");
    } else {
      toast(`Language set to ${named}`);
    }
  }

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

  const companion = talk.status?.available ? talk.status : null;
  const said =
    mode === "companion"
      ? companionSays(talk.status, talk.busy)
      : connected
        ? speaking
          ? {
              title: "Speaking…",
              hint: talking ? "You can talk over me at any time" : "Tap Start talking to answer",
            }
          : talking
            ? { title: "Listening…", hint: "Take your time. Tap Stop when you’re done." }
            : (micProblem ?? READY)
        : status === "connecting" && lastSid !== null
          ? { title: "Reconnecting…", hint: "One moment" }
          : (STATUS[status] ?? { title: status, hint: "" });

  const orb: OrbState =
    mode === "companion"
      ? companionOrb(talk.status, talk.busy)
      : status === "ready"
        ? speaking
          ? "speaking"
          : talking
            ? "listening"
            : "ready"
        : status === "closed" || status === "error"
          ? "disconnected"
          : lastSid !== null
            ? "reconnecting"
            : "connecting";

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        height: "100%",
        overflowY: "auto",
        padding: `${space.x2}px ${space.x2}px ${space.x4}px`,
        gap: space.x2,
        background: gradients.glow,
      }}
    >
      {offered && (
        <DeviceChoice
          value={mode}
          onChange={choose}
          phoneState={
            mode !== "here"
              ? "Not in use"
              : inConversation
                ? "In a call"
                : connected
                  ? "Ready"
                  : status === "connecting" || status === "idle"
                    ? "Connecting…"
                    : "Not connected"
          }
          phoneOn={mode === "here" && connected}
          companionState={
            talk.status === null
              ? "Checking…"
              : !talk.status.available
                ? "Can’t reach the server"
                : talk.status.devices === 0
                  ? "Offline"
                  : talk.status.listening
                    ? "Listening"
                    : "Switched on"
          }
          companionOn={companion !== null && companion.devices > 0}
        />
      )}

      {mode === "here" && <LanguagePicker value={locale} onChange={chooseLanguage} inCall={busy} />}

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: space.x1,
          minHeight: 300,
          justifyContent: "center",
          // Grows into spare height, never shrinks below its content: in a
          // scrolling flex column a shrinking child overlaps the next one.
          flex: "1 0 auto",
        }}
      >
        {mode === "here" ? (
          <OrbButton
            state={orb}
            enabled={connected}
            talking={talking}
            onPress={() => {
              haptics.impact();
              toggleTalk();
            }}
          />
        ) : (
          // A tap while it listens is the stop: its microphone goes off now, not
          // after the quiet pause it would otherwise wait for.
          <OrbButton
            state={orb}
            // Enabled whenever the server offers it, even with no device
            // seen yet or a tap in flight: a tap with no device answers with
            // why (talk.problem), and one in flight is ignored, so the button
            // does not flicker grey between wake and stop.
            enabled={companion !== null}
            talking={companion?.listening ?? false}
            onPress={() => {
              if (talk.busy) return;
              haptics.impact();
              if (companion?.listening) talk.sleep();
              else talk.wake();
            }}
          />
        )}
        <div aria-live="polite" style={{ textAlign: "center", maxWidth: 340 }}>
          <p style={{ ...typography.title, margin: 0, color: colors.text }}>{said.title}</p>
          {said.hint && (
            <p
              style={{ ...typography.body, margin: `${space.half}px 0 0`, color: colors.textMuted }}
            >
              {said.hint}
            </p>
          )}
          {mode === "companion" && talk.problem && (
            <p style={{ ...typography.body, color: colors.notice, margin: `${space.x1}px 0 0` }}>
              {talk.problem}
            </p>
          )}
          {/* The raw error stays out of sight: a microphone's ("Requested device
              not found") is said in plain words as the title above, right under
              the Start button, and a lost connection already has its own title
              ("Couldn't connect"). Logged for whoever is debugging. */}
        </div>
      </div>

      {mode === "here" && (
        <div
          style={{
            width: "100%",
            maxWidth: 400,
            display: "flex",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          {busy ? (
            <Button
              onPress={() => {
                haptics.selection();
                disconnect();
              }}
              hint={
                inConversation
                  ? "Hangs up this phone's call. You can reconnect at any time."
                  : status === "connecting"
                    ? "Stops connecting. You can reconnect at any time."
                    : "Disconnects this phone. You can reconnect at any time."
              }
            >
              {inConversation ? "End call" : status === "connecting" ? "Cancel" : "Disconnect"}
            </Button>
          ) : (
            <Button
              variant="accent"
              size="lg"
              fullWidth
              icon={<RefreshIcon size={22} />}
              onPress={() => {
                haptics.impact();
                connect(WS_BASE, { localeHint: locale || undefined });
              }}
              hint="Starts the call again"
            >
              Reconnect
            </Button>
          )}
        </div>
      )}

      <section
        aria-label="Show a photo"
        style={{
          width: "100%",
          maxWidth: 400,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          marginTop: space.x1,
          flexShrink: 0,
        }}
      >
        {shown && (
          <div
            data-motion="enter"
            style={{
              alignSelf: "stretch",
              display: "flex",
              gap: space.x1_5,
              marginBottom: space.x1_5,
              padding: space.x2,
              borderRadius: radius.lg,
              background: colors.card,
              border: `1px solid ${colors.border}`,
              textAlign: "left",
              // A long label must not push the call's own controls off screen.
              maxHeight: "42vh",
              overflowY: "auto",
              animation: `sh-bubble-in ${motion.base}ms ${motion.standard} both`,
            }}
          >
            <img
              src={shown.image}
              alt="The photo you showed"
              style={{
                width: 76,
                height: 76,
                objectFit: "cover",
                borderRadius: radius.md,
                flexShrink: 0,
              }}
            />
            <div
              style={{
                ...typography.body,
                flex: 1,
                minWidth: 0,
                color: colors.text,
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
              }}
            >
              {looking && (
                <span role="status" style={{ color: colors.textMuted }}>
                  Looking at your picture…
                </span>
              )}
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
                        ...typography.label,
                        fontWeight: 500,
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
                  <span role="alert" style={{ color: colors.notice }}>
                    {shown.error}
                  </span>
                  {shown.retryable && (
                    <div style={{ marginTop: space.x1 }}>
                      <Button
                        variant="soft"
                        icon={<RefreshIcon size={20} />}
                        onPress={() => void show(shown.image)}
                      >
                        Try again
                      </Button>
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
        <Button
          variant="soft"
          onPress={() => cameraRef.current?.click()}
          disabled={looking}
          icon={<CameraIcon size={22} />}
          hint="Opens the camera. I'll tell you what I see."
        >
          {shown ? "Show another photo" : "Show me a photo"}
        </Button>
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
          <p
            role="alert"
            style={{ ...typography.body, color: colors.notice, margin: `${space.half}px 0 0` }}
          >
            {pickError}
          </p>
        )}
      </section>
    </div>
  );
}

/** The orb's state while the companion device is the one talked through. */
function companionOrb(status: ReturnType<typeof useDeviceTalk>["status"], busy: boolean): OrbState {
  if (status === null) return "connecting";
  if (!status.available || status.devices === 0) return "disconnected";
  if (busy) return "working";
  return status.listening ? "listening" : "ready";
}

/**
 * A microphone that could not be opened, in plain words.
 *
 * The browser's own message ("Requested device not found", "Permission
 * denied") used to be printed under the fold while the heading still said
 * "Ready when you are" (review, 2026-12-15). Now it is the heading, under the
 * Start button, and says what to do. The browser's text is matched by name and
 * message, because a DOMException's name is not passed through this far.
 */
function micMessage(error: string): { title: string; hint: string } {
  if (/not ?found|no (audio|input|microphone)/i.test(error)) {
    return {
      title: "No microphone found",
      hint: "Connect a microphone and tap Start talking again, or type to me in Chat.",
    };
  }
  if (/permission|denied|not ?allowed|blocked/i.test(error)) {
    return {
      title: "Microphone is blocked",
      hint: "Allow the microphone for this site in your browser, then tap Start talking again.",
    };
  }
  return {
    title: "Couldn’t use the microphone",
    hint: "Check it is connected and not in use by another app, then tap Start talking again.",
  };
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
      hint: "Speak to it, and it answers on its own speaker. Tap Stop to switch its mic off.",
    };
  }
  return {
    title: "Ready when you are",
    hint: "Tap Start talking. The companion device will listen, and answer on its own speaker.",
  };
}

/**
 * The orb as a button: one large target with its action written on it. The
 * label is the action a tap takes now; the words under it (in VoicePanel) are
 * the state. Disabled while there is no call to talk into, and then the
 * screen's Reconnect is the thing to press.
 */
function OrbButton({
  state,
  enabled,
  talking,
  onPress,
}: {
  state: OrbState;
  enabled: boolean;
  talking: boolean;
  onPress: () => void;
}) {
  const { colors, gradients } = useTheme();
  const { pressed, handlers } = usePressState();
  return (
    <button
      type="button"
      onClick={onPress}
      disabled={!enabled}
      aria-label={talking ? "Stop talking" : "Start talking"}
      aria-pressed={talking}
      {...handlers}
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 0,
        padding: 0,
        border: "none",
        background: "transparent",
        borderRadius: radius.xl,
        cursor: enabled ? "pointer" : "default",
        transform: pressed && enabled ? "scale(0.97)" : undefined,
        transition: `transform ${motion.fast}ms ${motion.standard}`,
      }}
    >
      <VoiceOrb state={state} size={164}>
        {talking ? <StopIcon size={44} /> : <MicIcon size={56} strokeWidth={1.8} />}
      </VoiceOrb>
      <span
        aria-hidden="true"
        style={{
          ...typography.heading,
          marginTop: -space.x2,
          minHeight: TOUCH_MIN,
          minWidth: 180,
          padding: `0 ${space.x3}px`,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          gap: space.x1,
          borderRadius: radius.pill,
          background: enabled ? (talking ? colors.card : gradients.primary) : colors.track,
          color: enabled ? (talking ? colors.accent : colors.accentInk) : colors.textMuted,
          border: talking && enabled ? `2px solid ${colors.accent}` : "2px solid transparent",
          boxShadow: enabled ? "0 6px 18px rgba(40, 107, 102, 0.18)" : undefined,
        }}
      >
        {enabled ? (
          talking ? (
            <>
              <StopIcon size={16} /> Stop
            </>
          ) : (
            <>
              <MicIcon size={20} /> Start talking
            </>
          )
        ) : (
          "Not connected"
        )}
      </span>
    </button>
  );
}

/**
 * This phone, or the companion device: one control with one answer, so a
 * radio group — of two cards, each saying what it is and whether it is on.
 * Only shown where the server offers the companion (see `offered`), so it
 * never presents a choice that cannot work.
 */
function DeviceChoice({
  value,
  onChange,
  phoneState,
  phoneOn,
  companionState,
  companionOn,
}: {
  value: Through;
  onChange: (next: Through) => void;
  phoneState: string;
  /** This phone's call is open: the same dot the companion gets when it is on. */
  phoneOn: boolean;
  companionState: string;
  companionOn: boolean;
}) {
  const { colors } = useTheme();
  return (
    <div style={{ width: "100%", maxWidth: 400, flexShrink: 0 }}>
      <div
        role="radiogroup"
        aria-label="Talk through"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
          gap: space.x1_5,
        }}
      >
        <DeviceCard
          selected={value === "here"}
          onSelect={() => onChange("here")}
          icon={<PhoneIcon size={24} />}
          title="This phone"
          state={phoneState}
          on={phoneOn}
        />
        <DeviceCard
          selected={value === "companion"}
          onSelect={() => onChange("companion")}
          icon={<CompanionDeviceIcon size={24} />}
          title="My companion device"
          state={companionState}
          on={companionOn}
        />
      </div>
      <p
        style={{
          ...typography.caption,
          color: colors.textMuted,
          textAlign: "center",
          margin: `${space.x1}px 0 0`,
        }}
      >
        {value === "here"
          ? "You talk into this phone, and I answer on its speaker."
          : "You talk to the device in the room, and it answers on its own speaker. This phone stays quiet."}
      </p>
    </div>
  );
}

function DeviceCard({
  selected,
  onSelect,
  icon,
  title,
  state,
  on,
}: {
  selected: boolean;
  onSelect: () => void;
  icon: React.ReactNode;
  title: string;
  state: string;
  on: boolean;
}) {
  const { colors, cardShadow } = useTheme();
  const { pressed, handlers } = usePressState();
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={`${title}. ${state}`}
      onClick={onSelect}
      {...handlers}
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        gap: space.x1,
        minHeight: 120,
        padding: space.x1_5,
        borderRadius: radius.lg,
        border: `2px solid ${selected ? colors.accent : colors.border}`,
        background: pressed ? colors.cardPressed : selected ? colors.accentSoft : colors.card,
        boxShadow: selected ? undefined : cardShadow,
        color: colors.text,
        textAlign: "left",
        cursor: "pointer",
        transition: `background-color ${motion.fast}ms ${motion.standard}, border-color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      <IconBadge tint={selected ? "accent" : "neutral"} size={40}>
        {icon}
      </IconBadge>
      {selected && (
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            top: space.x1_5,
            right: space.x1_5,
            width: 26,
            height: 26,
            borderRadius: radius.pill,
            background: colors.accent,
            color: colors.accentInk,
            display: "grid",
            placeItems: "center",
          }}
        >
          <CheckIcon size={16} strokeWidth={2.6} />
        </span>
      )}
      <span style={{ ...typography.heading, lineHeight: 1.25 }}>{title}</span>
      <span
        style={{
          ...typography.caption,
          display: "inline-flex",
          alignItems: "center",
          gap: space.half + 2,
          color: colors.textMuted,
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 9,
            height: 9,
            borderRadius: radius.pill,
            background: on ? colors.live : colors.textFaint,
            flex: "0 0 auto",
          }}
        />
        {state}
      </span>
    </button>
  );
}

/**
 * The language: what it is now, written in its own script, and a button to
 * change it that opens every choice as a large button. Closed by default —
 * eleven buttons above the microphone would push the one control that matters
 * below the fold for a choice most people make once.
 */
function LanguagePicker({
  value,
  onChange,
  inCall,
}: {
  value: string;
  onChange: (code: string) => void;
  inCall: boolean;
}) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const current = languageName(value);
  const options = ["", ...SPEAKABLE_LANGUAGES.map((l) => l.code)];
  return (
    <div style={{ width: "100%", maxWidth: 400, flexShrink: 0 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.x1_5,
          padding: `${space.x1}px ${space.x1}px ${space.x1}px ${space.x1_5}px`,
          borderRadius: radius.lg,
          background: colors.card,
          border: `1px solid ${colors.border}`,
        }}
      >
        <IconBadge tint="lavender" size={40}>
          <GlobeIcon size={22} />
        </IconBadge>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ ...typography.caption, color: colors.textMuted }}>Language</div>
          <div style={{ ...typography.heading, color: colors.text }}>
            {current.native}
            {value && current.native !== current.english && (
              <span style={{ ...typography.label, fontWeight: 500, color: colors.textMuted }}>
                {" "}
                · {current.english}
              </span>
            )}
          </div>
        </div>
        <Button
          variant="soft"
          onPress={() => setOpen((cur) => !cur)}
          label={open ? "Close language list" : "Change language"}
        >
          {open ? "Done" : "Change"}
        </Button>
      </div>

      {open && (
        <div
          data-motion="enter"
          style={{ animation: `sensor-rise ${motion.base}ms ${motion.standard} both` }}
        >
          <p
            style={{
              ...typography.caption,
              color: colors.textMuted,
              margin: `${space.x1_5}px ${space.half}px ${space.x1}px`,
            }}
          >
            {inCall
              ? "Choosing a language restarts the call in it."
              : "The call will start in the language you choose."}
          </p>
          <div
            role="radiogroup"
            aria-label="Language"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
              gap: space.x1,
            }}
          >
            {options.map((code) => {
              const name = languageName(code);
              const selected = code === value;
              return (
                <button
                  key={code || "auto"}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  lang={code || undefined}
                  aria-label={code ? `${name.english} (${name.native})` : "Automatic"}
                  onClick={() => {
                    onChange(code);
                    setOpen(false);
                  }}
                  style={{
                    gridColumn: code ? undefined : "1 / -1",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "flex-start",
                    justifyContent: "center",
                    minHeight: 64,
                    padding: `${space.x1}px ${space.x1_5}px`,
                    borderRadius: radius.md,
                    border: `2px solid ${selected ? colors.accent : colors.border}`,
                    background: selected ? colors.accentSoft : colors.card,
                    color: colors.text,
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                >
                  <span
                    style={{
                      ...typography.heading,
                      display: "flex",
                      alignItems: "center",
                      gap: space.x1,
                    }}
                  >
                    {name.native}
                    {selected && (
                      <span aria-hidden="true" style={{ color: colors.accent }}>
                        <CheckIcon size={18} strokeWidth={2.6} />
                      </span>
                    )}
                  </span>
                  {name.native !== name.english && (
                    <span style={{ ...typography.caption, color: colors.textMuted }}>
                      {name.english}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
