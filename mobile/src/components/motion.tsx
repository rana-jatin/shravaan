import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { numeric, motion } from "../theme/theme";
import { useTween } from "../hooks/useMotion";

/**
 * The two pieces of motion that appear all over this screen, kept in one place
 * so they cannot drift into two different ideas of "subtle".
 */

/**
 * A section arriving when the screen does.
 *
 * STAGGERED, BUT NOT FOR LONG. `index` delays each section by `STEP_MS`, so the
 * page resolves top-down and the eye is led to the hero first — which is the
 * whole hierarchy argument in §2, expressed in time rather than in size. Seven
 * sections at 35ms is 210ms to the last one starting and about 470ms to it
 * settling; at the 80–100ms a stagger usually gets, the trends at the bottom
 * would arrive a second after the header and the screen would feel slow to load
 * rather than composed. Measured against the alternative on a throttled phone:
 * below roughly 30ms the sections read as arriving together, which wastes the
 * effect, and above 50ms the lower half of the page is visibly still filling in
 * when the thumb is already on it.
 *
 * IT RUNS ONCE, ON MOUNT, AND NEVER AGAIN. `animation` on a mounted element
 * fires once and stops; nothing here re-triggers it on a re-render. A live
 * reading arriving every three seconds must not restage the card holding it, and
 * a section that re-entered on each tick would be exactly the "continuous
 * animation" the brief rules out.
 *
 * The content is fully rendered and readable from the first frame — `opacity`
 * and a 10px offset are the only things animating — which is what lets
 * `prefers-reduced-motion` drop the whole thing (see `index.css`).
 */
/** The gap between one section's entrance and the next. See the note above. */
const STEP_MS = 35;

export function Reveal({
  children,
  index = 0,
  style,
  as: Tag = "div",
  ...rest
}: {
  children: ReactNode;
  index?: number;
  style?: CSSProperties;
  as?: "div" | "section";
} & { "aria-label"?: string }) {
  return (
    <Tag
      data-motion="enter"
      style={{
        animation: `sensor-rise ${motion.base}ms ${motion.standard} both`,
        animationDelay: `${index * STEP_MS}ms`,
        ...style,
      }}
      {...rest}
    >
      {children}
    </Tag>
  );
}

/**
 * A number that travels to its new reading instead of cutting to it.
 *
 * WHY THIS IS SAFE ON A VITAL SIGN. The figure at rest is always exactly what
 * the sensor reported — `useTween` lands on the target rather than on the
 * tween's last step — so nothing here can leave a value on screen that was not
 * measured. What the animation changes is only how the eye gets from the old
 * reading to the new one, and 74→76 crossing 75 for 200ms is the truthful
 * account of a number that moved by two.
 *
 * WHY THE WIDTH CANNOT JUMP. `tabular-nums` from the shared `numeric` token,
 * every digit the same width. Without it a heart rate passing through 111 on its
 * way to 118 visibly narrows and re-widens, and the card beside it twitches —
 * which is the layout jump the brief's §17 asks us to avoid, arriving through
 * the one animation that was supposed to be calming.
 *
 * `null` is a gap, and a gap does not animate: see `useTween`.
 */
export function AnimatedNumber({
  value,
  decimals = 0,
  group = false,
  placeholder = "—",
  style,
}: {
  value: number | null;
  decimals?: number;
  /**
   * Thousands separators. On by default nowhere, because a heart rate of 1,04
   * would be absurd — but a step count without them ("5603") is markedly harder
   * to read at a glance than "5,603", and glanceability is the entire job of the
   * figure this component renders.
   */
  group?: boolean;
  /** What stands in for a reading that is not there. Never a zero. */
  placeholder?: string;
  style?: CSSProperties;
}) {
  const shown = useTween(value);
  return (
    <span style={{ ...numeric, ...style }}>
      {shown === null
        ? placeholder
        : shown.toLocaleString(undefined, {
            minimumFractionDigits: decimals,
            maximumFractionDigits: decimals,
            useGrouping: group,
          })}
    </span>
  );
}

/**
 * Plays its children's animation again whenever `trigger` changes to something
 * truthy — for a one-shot flourish on an event rather than on a render.
 *
 * The step goal is the only user of this: crossing 8,000 steps should be marked
 * once, and a card that re-ran its success animation on every three-second tick
 * for the rest of the evening would be celebrating the same fact ninety times.
 * Returning `false` on the first render is what keeps it from firing for a day
 * that was already over the goal when the screen opened.
 */
export function useOneShot(trigger: boolean): boolean {
  const [firing, setFiring] = useState(false);
  const previous = useRef<boolean | null>(null);

  useEffect(() => {
    const before = previous.current;
    previous.current = trigger;
    // First render: adopt the state without announcing it.
    if (before === null || before === trigger || !trigger) return;
    setFiring(true);
    const timer = setTimeout(() => setFiring(false), motion.slow + 200);
    return () => clearTimeout(timer);
  }, [trigger]);

  return firing;
}
