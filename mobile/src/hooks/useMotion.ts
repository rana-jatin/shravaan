import { useEffect, useRef, useState } from "react";

/**
 * The two hooks that keep motion honest.
 *
 * `usePrefersReducedMotion` is here rather than left to the CSS media query for
 * one reason: the CSS rule can stop an animation, but it cannot stop us
 * *scheduling* one. `useTween` below runs a requestAnimationFrame loop, and a
 * loop that is cancelled by CSS is a loop still burning a frame budget on a
 * phone — so it reads the preference and jumps straight to the target instead.
 */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    try {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      return false;
    }
  });

  useEffect(() => {
    let query: MediaQueryList;
    try {
      query = window.matchMedia("(prefers-reduced-motion: reduce)");
    } catch {
      return;
    }
    const onChange = () => setReduced(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  return reduced;
}

/** Ease-out cubic: fast, then settling. The same shape as `motion.standard`. */
function easeOut(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

/**
 * Follow a number to its new value over `durationMs`.
 *
 * WHY A TWEEN AND NOT A CSS TRANSITION. The thing changing is text content, and
 * CSS cannot transition that. So the interpolation happens in JS and the DOM
 * gets the intermediate figures.
 *
 * WHY IT CANNOT LIE. Two rules hold this to being decoration rather than
 * fiction. It always lands exactly on `target` — the final frame assigns the
 * target rather than the tween's last step, so the number on screen at rest is
 * the number the sensor reported and never a rounding of the animation. And it
 * refuses to animate to or from `null`: a reading appearing after a gap counts
 * up from nowhere, which would draw values that were never measured, so a
 * transition into or out of "no reading" is a cut.
 *
 * 460ms is longer than the `motion.base` used for entrances, deliberately: at
 * 260ms a three-digit figure flickers through its intermediate values rather
 * than reading as one number travelling to another.
 */
export function useTween(target: number | null, durationMs = 460): number | null {
  const reduced = usePrefersReducedMotion();
  const [shown, setShown] = useState<number | null>(target);
  const frame = useRef<number | null>(null);
  const from = useRef<number | null>(target);

  useEffect(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);

    const start = from.current;
    // A gap opening or closing is a cut, not a count. See above.
    if (reduced || target === null || start === null || start === target) {
      from.current = target;
      setShown(target);
      return;
    }

    const began = performance.now();
    const step = (at: number) => {
      const t = Math.min(1, (at - began) / durationMs);
      if (t >= 1) {
        from.current = target;
        setShown(target);
        frame.current = null;
        return;
      }
      setShown(start + (target - start) * easeOut(t));
      frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);

    return () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      // An unmount mid-tween leaves the next mount starting from the target
      // rather than from a half-travelled figure.
      from.current = target;
    };
  }, [target, durationMs, reduced]);

  return shown;
}
