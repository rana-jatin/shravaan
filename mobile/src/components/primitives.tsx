import { useCallback, useId, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { useTheme } from "../theme/ThemeContext";
import { motion, numeric, radius, space, typography } from "../theme/theme";

/**
 * The shapes every card on this screen is made of.
 *
 * ONE CARD GEOMETRY. A dashboard reads as a product rather than a pile of
 * widgets when the corner radius, the padding and the border are decided once.
 * They are decided here, and a screen that wants a different card is a
 * conversation about the design rather than a local override.
 *
 * THE ACCESSIBILITY CONTRACT LIVES IN `PressableCard`. Every tappable card on
 * this screen routes through it, which is how the label/role/hint trio and the
 * 44px minimum stay true across five screens instead of being remembered five
 * times. The brief is written in React Native's vocabulary; the web equivalents
 * are `aria-label`, the element's own role, and `aria-describedby` pointing at a
 * hidden node — `aria-description` is still not carried by enough screen readers
 * to rely on.
 *
 * SO DOES THE PRESS STATE. A phone has no hover, so the only confirmation that a
 * tap registered is what happens while the finger is down — and `:active` in a
 * stylesheet cannot reach inline styles, which is what this file is written in.
 * `usePressState` below is that press, in one place, so a card cannot ship
 * without one. It tracks pointer and keyboard both, because a card driven by the
 * space bar should look pressed for the same reason a tapped one does.
 */

/** Off-screen but readable: the hint text, chart summaries, unit spell-outs. */
export const visuallyHidden: CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  margin: -1,
  padding: 0,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
  border: 0,
};

/**
 * The floor for anything you can tap: 52px, inside the brief's 48–56. A tremor,
 * a thick fingertip or a phone held at arm's length all miss a 44px target more
 * often than the guidelines that chose 44 assumed.
 */
export const TOUCH_MIN = 52;

/**
 * The four surfaces a card can sit on. `raised` is the step above an ordinary
 * card, for the one element in a group that carries the most weight — the hero,
 * and the heart-rate card at the top of the vitals. `notice` is the warm tint
 * for "different from your usual", and it is the only tinted surface on the
 * screen.
 */
export type CardTone = "default" | "raised" | "sunken" | "notice" | "hero";

/**
 * The three soft tints a card or a badge can wear, and the plain accent. One per
 * KIND of thing (mint: the companion and the heart; peach: movement; lavender:
 * night), never per reading.
 */
export type Tint = "mint" | "peach" | "lavender" | "accent" | "neutral";

export function useTint(tint: Tint): { fill: string; ink: string } {
  const { colors } = useTheme();
  switch (tint) {
    case "mint":
      return { fill: colors.mint, ink: colors.mintInk };
    case "peach":
      return { fill: colors.peach, ink: colors.peachInk };
    case "lavender":
      return { fill: colors.lavender, ink: colors.lavenderInk };
    case "accent":
      return { fill: colors.accentSoft, ink: colors.accent };
    case "neutral":
      return { fill: colors.cardSunken, ink: colors.textMuted };
  }
}

/**
 * An icon on a soft tinted tile. Decorative: whatever it sits beside says the
 * same thing in words, so it is hidden from a screen reader.
 */
export function IconBadge({
  children,
  tint = "mint",
  size = 44,
}: {
  children: ReactNode;
  tint?: Tint;
  size?: number;
}) {
  const { fill, ink } = useTint(tint);
  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        flex: "0 0 auto",
        borderRadius: Math.round(size * 0.34),
        background: fill,
        color: ink,
        display: "grid",
        placeItems: "center",
      }}
    >
      {children}
    </span>
  );
}

type Surface = { background: string; border: string; shadow: string | undefined };

function useSurface(tone: CardTone, pressed: boolean): Surface {
  const { colors, cardShadow, raisedShadow, gradients } = useTheme();
  return useMemo(() => {
    if (tone === "hero") {
      return {
        background: pressed ? colors.cardPressed : gradients.hero,
        border: colors.border,
        shadow: raisedShadow,
      };
    }
    if (tone === "notice") {
      return {
        background: pressed ? colors.cardPressed : colors.noticeSoft,
        border: colors.notice,
        shadow: cardShadow,
      };
    }
    if (tone === "sunken") {
      return {
        background: pressed ? colors.cardPressed : colors.cardSunken,
        border: colors.border,
        shadow: undefined,
      };
    }
    if (tone === "raised") {
      return {
        background: pressed ? colors.cardPressed : colors.cardRaised,
        border: colors.border,
        shadow: raisedShadow,
      };
    }
    return {
      background: pressed ? colors.cardPressed : colors.card,
      border: colors.border,
      shadow: cardShadow,
    };
  }, [tone, pressed, colors, cardShadow, raisedShadow, gradients]);
}

/**
 * Pointer-and-keyboard press tracking for an element styled inline.
 *
 * `onPointerCancel` and `onPointerLeave` both release it, and they are not
 * redundant: a finger that slides off a card fires leave, and one the browser
 * takes away to start a scroll fires cancel. Miss either and a card stays lit
 * after the finger has gone — which on a scrolling list means every card the
 * thumb passed over is left looking pressed.
 */
export function usePressState(): {
  pressed: boolean;
  handlers: {
    onPointerDown: () => void;
    onPointerUp: () => void;
    onPointerLeave: () => void;
    onPointerCancel: () => void;
    onKeyDown: (event: React.KeyboardEvent) => void;
    onKeyUp: () => void;
    onBlur: () => void;
  };
} {
  const [pressed, setPressed] = useState(false);
  const release = useCallback(() => setPressed(false), []);
  return {
    pressed,
    handlers: {
      onPointerDown: () => setPressed(true),
      onPointerUp: release,
      onPointerLeave: release,
      onPointerCancel: release,
      onKeyDown: (event: React.KeyboardEvent) => {
        if (event.key === " " || event.key === "Enter") setPressed(true);
      },
      onKeyUp: release,
      onBlur: release,
    },
  };
}

export function Card({
  children,
  style,
  tone = "default",
}: {
  children: ReactNode;
  style?: CSSProperties;
  tone?: CardTone;
}) {
  const surface = useSurface(tone, false);
  return (
    <div
      style={{
        background: surface.background,
        border: `1px solid ${surface.border}`,
        borderRadius: radius.lg,
        padding: space.x2 + space.half,
        boxShadow: surface.shadow,
        ...style,
      }}
    >
      {children}
    </div>
  );
}

/**
 * A card you can open. Renders a real `<button>`, so keyboard, focus ring and
 * role come from the platform rather than from us re-implementing them.
 *
 * THE PRESS IS A SURFACE CHANGE, NOT A SCALE. A card that shrinks under the
 * thumb is the flourish every prototype reaches for, and on a screen holding
 * live numbers it reads as the reading itself moving. Stepping the background up
 * one rung of the surface ramp says the same thing — I registered that — and
 * says it without touching the layout, so a press during a live update cannot
 * collide with the value changing behind it.
 *
 * `disabled` is a real state here rather than a styling flag: the button gets
 * the attribute, so it leaves the tab order and stops announcing a hint that no
 * longer applies.
 */
export function PressableCard({
  children,
  onPress,
  label,
  hint,
  style,
  tone = "default",
  disabled = false,
}: {
  children: ReactNode;
  onPress: () => void;
  /** What a screen reader announces instead of the card's visual contents. */
  label: string;
  /** What happens if you activate it. */
  hint: string;
  style?: CSSProperties;
  tone?: CardTone;
  disabled?: boolean;
}) {
  const { colors } = useTheme();
  const hintId = useId();
  const { pressed, handlers } = usePressState();
  const surface = useSurface(tone, pressed && !disabled);

  return (
    <button
      type="button"
      onClick={onPress}
      disabled={disabled}
      aria-label={label}
      aria-describedby={hintId}
      {...handlers}
      style={{
        appearance: "none",
        textAlign: "left",
        font: "inherit",
        color: colors.text,
        background: surface.background,
        border: `1px solid ${surface.border}`,
        borderRadius: radius.lg,
        padding: space.x2 + space.half,
        boxShadow: surface.shadow,
        minHeight: TOUCH_MIN,
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.55 : 1,
        display: "block",
        width: "100%",
        transition: `background-color ${motion.fast}ms ${motion.standard}, opacity ${motion.fast}ms linear`,
        ...style,
      }}
    >
      {children}
      <span id={hintId} style={visuallyHidden}>
        {hint}
      </span>
    </button>
  );
}

/**
 * The heading above a group.
 *
 * IT USED TO BE A 12.5px UPPERCASE EYEBROW AND IT IS NOW A 17px TITLE. The
 * eyebrow treatment reads as a caption — it sits at the same weight as the
 * footnotes inside the cards below it, so on a screen with six groups there was
 * nothing telling the eye where one section ended and the next began, and the
 * page scanned as an undifferentiated column of cards. A real heading is the
 * cheapest hierarchy available (brief §2, §19), and it costs one line of type
 * per section rather than another card.
 *
 * `right` is for the one piece of status that belongs beside a heading rather
 * than inside the group — "Live", above the vitals.
 */
export function SectionLabel({
  children,
  right,
  icon,
  tint = "mint",
}: {
  children: ReactNode;
  right?: ReactNode;
  /** A small icon on a tinted tile before the heading. Decorative. */
  icon?: ReactNode;
  tint?: Tint;
}) {
  const { colors } = useTheme();
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.x1,
        marginBottom: space.x1_5,
        minHeight: 32,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: space.x1_5, minWidth: 0 }}>
        {icon !== undefined && (
          <IconBadge tint={tint} size={36}>
            {icon}
          </IconBadge>
        )}
        <h2 style={{ ...typography.section, margin: 0, color: colors.text }}>{children}</h2>
      </div>
      {right}
    </div>
  );
}

/**
 * A value and its unit, set so the unit never competes with the number. The
 * number carries the hierarchy; the unit is there to be believed, not read.
 */
export function ValueUnit({
  value,
  unit,
  size = "metric",
  colour,
}: {
  /** A string, or an `AnimatedNumber` for a reading that updates live. */
  value: ReactNode;
  unit?: string;
  size?: "metric" | "display" | "hero";
  colour?: string;
}) {
  const { colors } = useTheme();
  const scale =
    size === "hero" ? typography.hero : size === "display" ? typography.display : typography.metric;
  return (
    <div style={{ display: "flex", alignItems: "baseline", gap: size === "hero" ? 7 : 5 }}>
      <span style={{ ...scale, ...numeric, color: colour ?? colors.text }}>{value}</span>
      {unit !== undefined && (
        <span
          style={{
            ...(size === "hero" ? typography.section : typography.heading),
            color: colors.textMuted,
          }}
        >
          {unit}
        </span>
      )}
    </div>
  );
}

/**
 * A small pill: a dot, a word, and optionally something to tap.
 *
 * This is the shape the connection state takes in the header (§10) and the one
 * the vitals' "Live" marker takes above the grid. One component so the two
 * cannot end up two different sizes of the same idea — and because a chip that
 * does something has to clear 44px while one that only reports has no business
 * being that tall, the padding is a function of `onPress` rather than a prop
 * somebody remembers to pass.
 */
/** A chip's drawn height. Its tap target, when it has one, is TOUCH_MIN around it. */
const CHIP_HEIGHT = 32;

export function Chip({
  children,
  leading,
  tone = "muted",
  onPress,
  label,
  hint,
  expanded,
}: {
  children: ReactNode;
  leading?: ReactNode;
  tone?: "muted" | "live" | "notice" | "accent";
  onPress?: () => void;
  label?: string;
  hint?: string;
  /** Present makes this the trigger for a disclosure, and says so. */
  expanded?: boolean;
}) {
  const { colors } = useTheme();
  const hintId = useId();
  const { pressed, handlers } = usePressState();

  const ink =
    tone === "live"
      ? colors.live
      : tone === "notice"
        ? colors.notice
        : tone === "accent"
          ? colors.accent
          : colors.textMuted;
  const fill =
    tone === "live"
      ? colors.liveSoft
      : tone === "notice"
        ? colors.noticeSoft
        : tone === "accent"
          ? colors.accentSoft
          : colors.cardSunken;

  const inner = (
    <>
      {leading}
      <span style={{ whiteSpace: "nowrap" }}>{children}</span>
    </>
  );

  const base: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: space.half + 2,
    ...typography.caption,
    color: tone === "muted" ? colors.textMuted : ink,
    background: fill,
    border: `1px solid ${tone === "muted" ? colors.border : ink}`,
    borderRadius: radius.pill,
    padding: `0 ${space.x1_5}px`,
    minHeight: CHIP_HEIGHT,
  };

  if (onPress === undefined) {
    return <span style={base}>{inner}</span>;
  }

  return (
    <>
      {/*
        The pill is 32px tall and a 52px pill would push the header out of shape,
        so the button is a transparent 52px box and the pill is drawn inside it.
        The negative margin pulls the surrounding layout back to the pill's own
        height. Touch target ≥44 (§33), visible chrome unchanged.
      */}
      <button
        type="button"
        onClick={onPress}
        aria-label={label}
        aria-describedby={hint === undefined ? undefined : hintId}
        aria-expanded={expanded}
        {...handlers}
        style={{
          display: "inline-flex",
          alignItems: "center",
          minHeight: TOUCH_MIN,
          margin: `${-(TOUCH_MIN - CHIP_HEIGHT) / 2}px 0`,
          padding: 0,
          background: "transparent",
          border: "none",
          borderRadius: radius.pill,
          cursor: "pointer",
        }}
      >
        <span
          style={{
            ...base,
            background: pressed ? colors.cardPressed : fill,
            transition: `background-color ${motion.fast}ms ${motion.standard}`,
          }}
        >
          {inner}
        </span>
      </button>
      {hint !== undefined && (
        <span id={hintId} style={visuallyHidden}>
          {hint}
        </span>
      )}
    </>
  );
}

/** One figure with its name under it — min/max/average rows, sleep totals. */
export function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  const { colors } = useTheme();
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ ...typography.caption, color: colors.textMuted, marginBottom: 2 }}>{label}</div>
      <div style={{ ...typography.heading, ...numeric, color: colors.text }}>{value}</div>
      {sub !== undefined && (
        <div style={{ ...typography.caption, color: colors.textFaint, marginTop: 1 }}>{sub}</div>
      )}
    </div>
  );
}

export function StatRow({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
        gap: space.x1_5,
        paddingTop: space.x1_5,
        borderTop: `1px solid ${colors.border}`,
      }}
    >
      {children}
    </div>
  );
}

/**
 * Progress towards a goal. `aria-valuetext` rather than a bare percentage,
 * because "6,842 of 8,000 steps" is the fact and "86%" is our arithmetic.
 */
export function ProgressBar({
  fraction,
  label,
  valueText,
  height = 8,
  colour,
}: {
  fraction: number;
  label: string;
  valueText: string;
  height?: number;
  colour?: string;
}) {
  const { colors } = useTheme();
  const clamped = Math.max(0, Math.min(1, fraction));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(clamped * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={valueText}
      style={{
        height,
        borderRadius: radius.pill,
        background: colors.track,
        overflow: "hidden",
      }}
    >
      <div
        style={{
          width: `${clamped * 100}%`,
          height: "100%",
          borderRadius: radius.pill,
          background: colour ?? colors.accent,
          // Long enough to read as movement, short enough not to be a feature.
          transition: `width ${motion.slow}ms ${motion.standard}`,
        }}
      />
    </div>
  );
}

/** The dot beside a status word. Decorative — the word beside it carries it. */
export function StatusDot({ colour, pulse = false }: { colour: string; pulse?: boolean }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: 9,
        height: 9,
        borderRadius: radius.pill,
        background: colour,
        flex: "0 0 auto",
        // One small thing moves on this screen, and only while it is live.
        animation: pulse ? "sensor-pulse 2.4s ease-in-out infinite" : undefined,
      }}
    />
  );
}

/** A quiet row of label → value, for the data-sources list. */
export function KeyValueRow({ label, value }: { label: string; value: ReactNode }) {
  const { colors } = useTheme();
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        gap: space.x1,
        minHeight: 26,
      }}
    >
      <span style={{ ...typography.body, color: colors.textMuted }}>{label}</span>
      <span style={{ ...typography.body, color: colors.text }}>{value}</span>
    </div>
  );
}

/**
 * What a card says when there is nothing to show. It says what is missing and
 * what would fix it, and it never shows a zero standing in for a reading.
 */
export function EmptyState({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action?: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: space.half }}>
      <div style={{ ...typography.heading, color: colors.textMuted }}>{title}</div>
      <p style={{ ...typography.body, color: colors.textFaint, margin: 0, maxWidth: "30ch" }}>
        {body}
      </p>
      {action !== undefined && <div style={{ marginTop: space.x1 }}>{action}</div>}
    </div>
  );
}

/**
 * The one button style on this screen: quiet, bordered, 44px tall.
 *
 * FIVE STATES, NOT ONE (§27). Default, pressed, disabled, loading, and the
 * accent variant. `loading` is the interesting one: it keeps the button
 * mounted, keeps its width, swaps the label for what is happening and sets
 * `aria-busy`, so a reconnect in flight cannot be tapped twice and the layout
 * around it does not reflow when it resolves. A button replaced by a spinner
 * loses all three of those.
 */
export function Button({
  children,
  onPress,
  label,
  hint,
  variant = "quiet",
  size = "md",
  icon,
  fullWidth = false,
  disabled = false,
  loading = false,
  loadingLabel = "Working…",
}: {
  children: ReactNode;
  onPress: () => void;
  label?: string;
  hint?: string;
  /**
   * `accent` is the primary action, on the brand gradient: one per view. `soft`
   * is a mint secondary that still reads as a button; `quiet` is bordered.
   */
  variant?: "quiet" | "accent" | "soft";
  /** `lg` is 60px and heading type: for the one thing a screen is for. */
  size?: "md" | "lg";
  icon?: ReactNode;
  fullWidth?: boolean;
  disabled?: boolean;
  loading?: boolean;
  /** What the button says while it is busy. Shown, not just announced. */
  loadingLabel?: string;
}) {
  const { colors, gradients } = useTheme();
  const hintId = useId();
  const { pressed, handlers } = usePressState();
  const inert = disabled || loading;
  const down = pressed && !inert;

  const background =
    variant === "accent"
      ? gradients.primary
      : variant === "soft"
        ? colors.accentSoft
        : down
          ? colors.cardPressed
          : colors.card;
  const ink =
    variant === "accent" ? colors.accentInk : variant === "soft" ? colors.accent : colors.text;

  return (
    <>
      <button
        type="button"
        onClick={onPress}
        disabled={inert}
        aria-label={label}
        aria-describedby={hint === undefined ? undefined : hintId}
        aria-busy={loading || undefined}
        {...handlers}
        style={{
          ...(size === "lg" ? typography.heading : typography.label),
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          gap: space.x1,
          width: fullWidth ? "100%" : undefined,
          minHeight: size === "lg" ? 60 : TOUCH_MIN,
          padding: `0 ${size === "lg" ? space.x3 : space.x2 + space.half}px`,
          borderRadius: radius.pill,
          border: variant === "quiet" ? `1.5px solid ${colors.borderStrong}` : "none",
          background,
          color: ink,
          cursor: inert ? "default" : "pointer",
          opacity: disabled ? 0.45 : 1,
          whiteSpace: "nowrap",
          // A button may give under the thumb; a card holding a reading may not
          // (see PressableCard). 2% is felt rather than watched.
          transform: down ? "scale(0.98)" : undefined,
          filter: down && variant !== "quiet" ? "brightness(0.94)" : undefined,
          transition: `background-color ${motion.fast}ms ${motion.standard}, transform ${motion.fast}ms ${motion.standard}, filter ${motion.fast}ms linear, opacity ${motion.fast}ms linear`,
        }}
      >
        {icon !== undefined && !loading && (
          <span aria-hidden="true" style={{ display: "inline-grid", placeItems: "center" }}>
            {icon}
          </span>
        )}
        {loading ? loadingLabel : children}
      </button>
      {hint !== undefined && (
        <span id={hintId} style={visuallyHidden}>
          {hint}
        </span>
      )}
    </>
  );
}

/**
 * One supporting figure, set small: the Level-2 strip under the vitals (§2).
 *
 * The whole point of this component is that it is NOT a card. Distance, active
 * minutes, pulse and temperature are context for the four readings above them,
 * and giving each its own bordered surface is what turns a dashboard into the
 * grid of eleven identical tiles the brief opens by ruling out. A label, a
 * figure, and the dividers between them — that is the entire treatment.
 */
export function MetaFigure({
  label,
  value,
  unit,
}: {
  label: string;
  /** `null` prints a dash. A supporting figure is not exempt from the zero rule. */
  value: string | null;
  unit?: string;
}) {
  const { colors } = useTheme();
  return (
    <div style={{ minWidth: 0, flex: 1 }}>
      <div
        style={{
          ...typography.heading,
          ...numeric,
          color: value === null ? colors.textFaint : colors.text,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {value ?? "—"}
        {value !== null && unit !== undefined && (
          <span style={{ ...typography.caption, color: colors.textMuted }}> {unit}</span>
        )}
      </div>
      <div style={{ ...typography.caption, color: colors.textMuted, marginTop: 1 }}>{label}</div>
    </div>
  );
}
