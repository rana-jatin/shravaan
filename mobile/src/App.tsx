import { useEffect, useState } from "react";
import { ThemeProvider, useTheme } from "./theme/ThemeContext";
import { motion, radius, space, typography } from "./theme/theme";
import { ChatIcon, HeartPulseIcon, MicIcon } from "./components/icons";
import { Companion } from "./components/illustrations";
import { TOUCH_MIN, usePressState } from "./components/primitives";
import { ToastProvider } from "./components/Toast";
import { haptics } from "./services/haptics";
import { ChatScreen } from "./screens/ChatScreen";
import { HealthDashboardScreen } from "./screens/HealthDashboardScreen";
import { VoicePanel } from "./VoicePanel";

/**
 * The mobile shell: one of three tabs, and the bar that switches them.
 *
 * THREE MODES, THREE DIFFERENT BACKENDS, ON PURPOSE. Chat is Groq — fast and
 * typed — because that is what typing wants. Voice is unchanged Sarvam, because
 * ADR 0003 chose it for residency and nothing about that changes just because
 * the client is a phone browser instead of a dedicated device. Health is
 * neither: it reads a sensor feed, which is a local mock, or this phone's own
 * motion sensor with VITE_SENSORS=phone (see `services/sensorSource.ts`).
 *
 * Chat and voice are two models but ONE COMPANION: both send the same id
 * (`identity.ts`), and a server running with CHAT_SHARED_MEMORY gives them one
 * memory, so what is typed — or photographed — in one is known in the other.
 * Health shares nothing with either, which is the honest reflection of it
 * being a different source.
 *
 * ONE THEME FOR ALL THREE TABS. Chat and voice used to draw their own dark
 * literals while health followed the theme, and the shell switched its chrome
 * per tab to match. All three now read the same tokens (`theme/theme.ts`), so
 * the header and tab bar simply follow the theme too.
 *
 * THE BAR IS THE ONE PIECE OF NAVIGATION, AND IT NEVER MOVES. Three tabs, each
 * an icon AND a word, at the bottom where a thumb already is, the open one on a
 * mint pill in the deep teal and set bold. Nothing hides it on scroll and
 * nothing is nested under it: somebody who is lost can always see the way back.
 */

type Tab = "chat" | "health" | "voice";

const TABS: Tab[] = ["chat", "health", "voice"];

/**
 * The open tab is in the URL.
 *
 * This is a web app on a phone, where a reload is one accidental pull away and
 * the browser's own back button is the one people reach for. Without the hash a
 * reload drops somebody back on Chat, and Back leaves the app entirely. It also
 * means a tab can be linked to — `#health` opens the dashboard — which is what
 * makes the screen reachable from a headless browser, and from a shortcut on a
 * home screen.
 */
function tabFromHash(): Tab {
  const hash = window.location.hash.replace("#", "");
  return TABS.find((tab) => tab === hash) ?? "chat";
}

/**
 * What the header says under the name: what Shravaan is, in one line.
 *
 * It used to say what each tab was for ("Talk with me out loud"), which told
 * somebody opening the link for the first time — a recruiter, a relative —
 * nothing about the product. Each screen already says how to use it (the chat
 * welcome, the words under the voice orb), so the header says what it is.
 */
const PITCH = "Voice companion for older adults · 11 Indian languages · fall detection";

export function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <Shell />
      </ToastProvider>
    </ThemeProvider>
  );
}

function Shell() {
  const { colors } = useTheme();
  const [tab, setTab] = useState<Tab>(tabFromHash);

  // Back and forward move between tabs rather than out of the app.
  useEffect(() => {
    const onHashChange = () => setTab(tabFromHash());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  function openTab(next: Tab) {
    window.location.hash = next;
    setTab(next);
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100dvh",
        background: colors.background,
      }}
    >
      {/* The health tab draws its own safe-area header, with the greeting and the
          connection state in it, so the shell's header would be a second title
          bar above it. */}
      {tab !== "health" && (
        <header
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.x1_5,
            padding: `calc(${space.x1_5}px + env(safe-area-inset-top, 0px)) ${space.x2}px ${space.x1_5}px`,
            borderBottom: `1px solid ${colors.border}`,
            background: colors.background,
          }}
        >
          <AppMark />
          <div style={{ minWidth: 0 }}>
            <h1 style={{ ...typography.section, margin: 0, color: colors.text }}>Shravaan</h1>
            <p style={{ ...typography.caption, margin: "1px 0 0", color: colors.textMuted }}>
              {PITCH}
            </p>
          </div>
        </header>
      )}

      {/* Keyed on the tab, so each opening plays one short fade. The screens
          were already mounted per tab (leaving Voice hangs up its call), so
          the key adds the entrance and changes nothing about their lives. */}
      <main
        key={tab}
        data-motion="enter"
        style={{
          flex: 1,
          minHeight: 0,
          animation: `sh-tab-in ${motion.base}ms ${motion.standard} both`,
        }}
      >
        {tab === "chat" && (
          <ChatScreen onOpenVoice={() => openTab("voice")} onOpenHealth={() => openTab("health")} />
        )}
        {tab === "health" && <HealthDashboardScreen />}
        {tab === "voice" && <VoicePanel />}
      </main>

      {/* The bar is safe-area aware and the padding is on the <nav>, not on the
          buttons — so the tab targets stay 44px+ tall on a phone with a home
          indicator instead of being pushed into it. */}
      <nav
        aria-label="Sections"
        style={{
          display: "flex",
          gap: space.x1,
          padding: `${space.x1}px ${space.x1_5}px`,
          paddingBottom: `calc(${space.x1}px + env(safe-area-inset-bottom, 0px))`,
          borderTop: `1px solid ${colors.border}`,
          background: colors.card,
          boxShadow: "0 -6px 20px rgba(39, 53, 50, 0.04)",
        }}
      >
        <TabButton
          active={tab === "chat"}
          onClick={() => openTab("chat")}
          label="Chat"
          hint="Typed conversation with Shravaan"
          icon={<ChatIcon size={26} />}
        />
        <TabButton
          active={tab === "health"}
          onClick={() => openTab("health")}
          label="Health"
          hint="Your vitals, activity and sleep"
          icon={<HeartPulseIcon size={26} />}
        />
        <TabButton
          active={tab === "voice"}
          onClick={() => openTab("voice")}
          label="Voice"
          hint="Talk to Shravaan out loud"
          icon={<MicIcon size={26} />}
        />
      </nav>
    </div>
  );
}

/**
 * The app's mark beside its name: the companion from the chat welcome, small
 * and still. One face for the product, so the voice tab and the chat tab are
 * visibly the same someone. Decorative — the name next to it is the heading.
 */
function AppMark() {
  const { colors } = useTheme();
  return (
    <span
      aria-hidden="true"
      style={{
        width: 48,
        height: 48,
        flex: "0 0 auto",
        borderRadius: radius.pill,
        background: colors.accentSoft,
        display: "grid",
        placeItems: "center",
      }}
    >
      <Companion size={40} still />
    </span>
  );
}

/**
 * One tab.
 *
 * THREE SIGNALS FOR THE ACTIVE STATE, AND COLOUR IS ONLY ONE (§25). The open tab
 * gets the accent, a heavier label, and a soft pill behind its icon. Anyone who
 * cannot separate the accent from the muted grey still has the pill, and a
 * screen reader has `aria-current="page"`, which is the fact the colour is only
 * a picture of.
 *
 * THE PILL IS ALWAYS IN THE LAYOUT. It is rendered on every tab and made
 * transparent on the inactive ones, rather than mounted only on the active one —
 * so switching tabs does not shift the icons, and the pill can transition its
 * own colour instead of appearing from nothing.
 *
 * THE PRESS IS A SURFACE, NOT A SCALE, for the same reason `PressableCard` says
 * so: a tab bar that rubber-bands under the thumb is the first thing to feel
 * cheap on a slow phone, where the scale lands a frame late.
 */
function TabButton({
  active,
  onClick,
  label,
  hint,
  icon,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  hint: string;
  icon: React.ReactNode;
}) {
  const { colors } = useTheme();
  const { pressed, handlers } = usePressState();

  return (
    <button
      type="button"
      onClick={() => {
        // Only on an actual change of tab. Re-tapping the open one is a no-op
        // and should feel like one.
        if (!active) haptics.selection();
        onClick();
      }}
      // The tab that is open is announced as the current one rather than being
      // signalled only by the accent colour.
      aria-current={active ? "page" : undefined}
      aria-label={`${label}. ${hint}`}
      {...handlers}
      style={{
        flex: 1,
        minHeight: TOUCH_MIN + 12,
        padding: `${space.half}px 0`,
        border: "none",
        borderRadius: radius.md,
        background: "transparent",
        color: active ? colors.accent : colors.textMuted,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: space.half,
        ...typography.label,
        fontWeight: active ? 750 : 550,
        cursor: "pointer",
        transition: `color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 72,
          height: 38,
          borderRadius: radius.pill,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: active ? colors.accentSoft : pressed ? colors.cardPressed : "transparent",
          transform: active ? "translateY(-1px)" : undefined,
          transition: `background-color ${motion.base}ms ${motion.standard}, transform ${motion.base}ms ${motion.standard}`,
        }}
      >
        {icon}
      </span>
      {label}
    </button>
  );
}
