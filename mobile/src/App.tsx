import { useEffect, useState } from "react";
import { ThemeProvider, useTheme } from "./theme/ThemeContext";
import { motion, radius, space, typography } from "./theme/theme";
import { ChatIcon, HeartPulseIcon, MicIcon } from "./components/icons";
import { TOUCH_MIN, usePressState } from "./components/primitives";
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
 * WHY THE CHROME IS THEMED PER TAB. The health tab supports light and dark; chat
 * and voice were asked to stay exactly as they were, and they still draw their own
 * dark literals. A light shell around a dark chat panel would be a worse outcome
 * than either theme alone, so the header and tab bar follow the theme only where
 * the theme actually reaches. When the chat and voice panels are taken through the
 * tokens, `LEGACY_DARK` and this comment both go.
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

/** The literals `ChatPanel` and `VoicePanel` were written against. */
const LEGACY_DARK = {
  background: "#0f172a",
  border: "#1e293b",
  text: "#e2e8f0",
  textMuted: "#64748b",
  accent: "#3b82f6",
};

export function App() {
  return (
    <ThemeProvider>
      <Shell />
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

  const chrome =
    tab === "health"
      ? {
          background: colors.background,
          border: colors.border,
          text: colors.text,
          textMuted: colors.textMuted,
          accent: colors.accent,
        }
      : LEGACY_DARK;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100dvh",
        background: chrome.background,
      }}
    >
      {/* The health tab draws its own safe-area header, with the greeting and the
          connection state in it, so the shell's header would be a second title
          bar above it. */}
      {tab !== "health" && (
        <header
          style={{
            padding: "14px 16px 10px",
            borderBottom: `1px solid ${chrome.border}`,
            color: chrome.text,
          }}
        >
          <h1 style={{ margin: 0, fontSize: "1.15rem" }}>Shravaan</h1>
          <p style={{ margin: "2px 0 0", fontSize: "0.8rem", color: chrome.textMuted }}>
            {tab === "chat" ? "Text chat, powered by Groq" : "Voice mode, powered by Sarvam"}
          </p>
        </header>
      )}

      <main style={{ flex: 1, minHeight: 0 }}>
        {tab === "chat" && <ChatScreen />}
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
          gap: space.half,
          padding: `${space.half}px ${space.x1}px`,
          paddingBottom: `calc(${space.half}px + env(safe-area-inset-bottom, 0px))`,
          borderTop: `1px solid ${chrome.border}`,
          background: chrome.background,
        }}
      >
        <TabButton
          active={tab === "chat"}
          onClick={() => openTab("chat")}
          label="Chat"
          hint="Typed conversation with Shravaan"
          icon={<ChatIcon size={21} />}
          chrome={chrome}
        />
        <TabButton
          active={tab === "health"}
          onClick={() => openTab("health")}
          label="Health"
          hint="Your vitals, activity and sleep"
          icon={<HeartPulseIcon size={21} />}
          chrome={chrome}
        />
        <TabButton
          active={tab === "voice"}
          onClick={() => openTab("voice")}
          label="Voice"
          hint="Talk to Shravaan out loud"
          icon={<MicIcon size={21} />}
          chrome={chrome}
        />
      </nav>
    </div>
  );
}

/**
 * One tab.
 *
 * THREE SIGNALS FOR THE ACTIVE STATE, AND COLOUR IS ONLY ONE (§25). The open tab
 * gets the accent, a slightly heavier label, and a short indicator bar above the
 * icon. Anyone who cannot separate the accent from the muted grey still has the
 * bar, and a screen reader has `aria-current="page"`, which is the fact the
 * colour is only a picture of.
 *
 * THE INDICATOR IS ALWAYS IN THE LAYOUT. It is rendered on every tab and made
 * transparent on the inactive ones, rather than mounted only on the active one —
 * so switching tabs does not shift the icons by 3px, and the bar can transition
 * its own colour and width instead of appearing from nothing.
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
  chrome,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  hint: string;
  icon: React.ReactNode;
  chrome: typeof LEGACY_DARK;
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
        minHeight: TOUCH_MIN,
        padding: `${space.half}px 0 ${space.x1}px`,
        border: "none",
        borderRadius: radius.md,
        background: pressed ? colors.cardPressed : "transparent",
        color: active ? chrome.accent : chrome.textMuted,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 3,
        ...typography.caption,
        fontWeight: active ? 650 : 500,
        cursor: "pointer",
        transition: `color ${motion.fast}ms ${motion.standard}, background-color ${motion.fast}ms ${motion.standard}`,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: active ? 18 : 6,
          height: 3,
          borderRadius: radius.pill,
          background: active ? chrome.accent : "transparent",
          marginBottom: 3,
          transition: `width ${motion.base}ms ${motion.standard}, background-color ${motion.fast}ms ${motion.standard}`,
        }}
      />
      {icon}
      {label}
    </button>
  );
}
