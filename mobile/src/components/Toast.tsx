import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useTheme } from "../theme/ThemeContext";
import { motion, radius, space, typography } from "../theme/theme";
import { CheckIcon, InfoIcon } from "./icons";

/**
 * A short line that confirms something happened: "Name saved", "Switched to
 * your companion device".
 *
 * CONFIRMATION, NEVER THE ONLY ERROR. An error that matters stays on the screen
 * it happened on, next to what failed, with its own way to try again — a toast
 * that leaves after four seconds is not somewhere a person can go back and
 * read. So this carries the feedback the brief asks for after an action, and
 * nothing a person needs to act on.
 *
 * ONE AT A TIME, IN ONE LIVE REGION. A newer toast replaces the older rather
 * than stacking: two lines arriving together are two things to read when one
 * would do. The region is always mounted, so a screen reader is already
 * listening when the words arrive; mounting it with them is how an
 * announcement gets lost.
 *
 * It sits above the tab bar, in the thumb's view but clear of the controls.
 */

type Tone = "success" | "info";
type ToastItem = { id: number; text: string; tone: Tone };

type ToastApi = (text: string, tone?: Tone) => void;

const ToastContext = createContext<ToastApi>(() => {});

/** Long enough to read twice at a slow pace; a reader's own speed is not ours to set. */
const SHOW_MS = 4000;

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toast, setToast] = useState<ToastItem | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const seq = useRef(0);

  const show = useCallback<ToastApi>((text, tone = "success") => {
    window.clearTimeout(timer.current);
    seq.current += 1;
    setToast({ id: seq.current, text, tone });
    timer.current = window.setTimeout(() => setToast(null), SHOW_MS);
  }, []);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <ToastContext.Provider value={show}>
      {children}
      <ToastRegion toast={toast} onDismiss={() => setToast(null)} />
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  return useContext(ToastContext);
}

function ToastRegion({ toast, onDismiss }: { toast: ToastItem | null; onDismiss: () => void }) {
  const { colors, mode } = useTheme();
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        position: "fixed",
        left: space.x2,
        right: space.x2,
        // Above the tab bar (about 84px plus the home indicator).
        bottom: `calc(100px + env(safe-area-inset-bottom, 0px))`,
        zIndex: 50,
        display: "flex",
        justifyContent: "center",
        pointerEvents: "none",
      }}
    >
      {toast && (
        <button
          key={toast.id}
          type="button"
          onClick={onDismiss}
          aria-label={`${toast.text}. Dismiss`}
          data-motion="enter"
          style={{
            ...typography.heading,
            pointerEvents: "auto",
            display: "flex",
            alignItems: "center",
            gap: space.x1_5,
            maxWidth: 440,
            minHeight: 56,
            padding: `${space.x1_5}px ${space.x2 + space.half}px`,
            borderRadius: radius.pill,
            border: "none",
            // Inverted against the page, so it reads as separate from the cards.
            background: mode === "light" ? colors.text : colors.cardRaised,
            color: mode === "light" ? colors.background : colors.text,
            boxShadow: "0 12px 32px rgba(20, 30, 28, 0.22)",
            textAlign: "left",
            cursor: "pointer",
            animation: `sh-toast-in ${motion.base}ms ${motion.standard} both`,
          }}
        >
          <span
            aria-hidden="true"
            style={{
              width: 28,
              height: 28,
              flex: "0 0 auto",
              display: "grid",
              placeItems: "center",
              borderRadius: radius.pill,
              background: colors.primary,
              color: "#ffffff",
            }}
          >
            {toast.tone === "success" ? (
              <CheckIcon size={16} strokeWidth={2.4} />
            ) : (
              <InfoIcon size={16} />
            )}
          </span>
          {toast.text}
        </button>
      )}
    </div>
  );
}
