import { useId } from "react";
import { useTheme } from "../theme/ThemeContext";

/**
 * The app's illustrations: the companion, the heart, a walk, and a night.
 *
 * SOFT 3D IN SVG, NOT WEBGL. Each one is a few shapes under radial gradients, a
 * highlight and a contact shadow, which is most of what reads as "3D" on a
 * screen this size. Three.js / React Three Fiber was the alternative, and it
 * would have cost several hundred KB of script and a GPU context on a phone
 * for pictures that carry no information. These are a few KB, take the theme's
 * colours, and stop moving under `prefers-reduced-motion` with everything else.
 *
 * ALL DECORATIVE. `aria-hidden` on every one: the words beside each picture say
 * what it shows, and an animation is never the only carrier of anything.
 *
 * No anatomy, nothing clinical, nothing alarming: a heart is the shape on a
 * card, not an organ.
 */

/** A gradient id that is safe inside `url(#…)`. React's ids contain colons. */
function useSvgId(): string {
  return `sh${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

/**
 * The companion: a round, soft pebble with a face, and two small arcs beside
 * it for listening (Shravaan is the one who listens). It floats, and blinks now
 * and then. `still` stops both, for a place where it is only a mark.
 */
export function Companion({ size = 168, still = false }: { size?: number; still?: boolean }) {
  const { colors, mode } = useTheme();
  const id = useSvgId();
  const light = mode === "light";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 200 200"
      aria-hidden="true"
      focusable="false"
      style={{ display: "block", overflow: "visible" }}
    >
      <defs>
        <radialGradient id={`${id}-body`} cx="38%" cy="30%" r="75%">
          <stop offset="0%" stopColor={light ? "#d8f0e8" : "#8fd6cb"} />
          <stop offset="45%" stopColor={light ? "#7cbdb3" : "#5fb0a6"} />
          <stop offset="100%" stopColor={light ? "#2f7a73" : "#2d6c65"} />
        </radialGradient>
        <radialGradient id={`${id}-shine`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.85" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}-shadow`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={light ? "#286b66" : "#000000"} stopOpacity="0.28" />
          <stop offset="100%" stopColor={light ? "#286b66" : "#000000"} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}-cheek`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#f4a99a" stopOpacity="0.75" />
          <stop offset="100%" stopColor="#f4a99a" stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* The contact shadow stays on the ground while the body floats. */}
      <ellipse cx="100" cy="182" rx="52" ry="9" fill={`url(#${id}-shadow)`} />

      <g
        style={{
          transformOrigin: "100px 100px",
          animation: still ? undefined : "sh-float 4.8s ease-in-out infinite",
        }}
      >
        {/* Listening arcs. */}
        <g fill="none" stroke={colors.primary} strokeWidth="5" strokeLinecap="round" opacity="0.55">
          <path d="M28 82 q-12 22 0 44" />
          <path d="M14 72 q-18 32 0 64" opacity="0.6" />
          <path d="M172 82 q12 22 0 44" />
          <path d="M186 72 q18 32 0 64" opacity="0.6" />
        </g>

        {/* Body: a pebble, a little wider than tall. */}
        <path
          d="M100 30c40 0 64 28 64 70s-26 66-64 66-64-24-64-66 24-70 64-70Z"
          fill={`url(#${id}-body)`}
        />
        {/* The highlight that makes it round. */}
        <ellipse
          cx="76"
          cy="62"
          rx="26"
          ry="16"
          fill={`url(#${id}-shine)`}
          transform="rotate(-24 76 62)"
        />

        {/* Face: a light visor, so the eyes read in both themes. */}
        <ellipse cx="100" cy="106" rx="44" ry="32" fill="#ffffff" opacity={light ? 0.92 : 0.9} />
        <g
          style={{
            transformOrigin: "100px 100px",
            transformBox: "fill-box",
            animation: still ? undefined : "sh-blink 5.5s ease-in-out infinite",
          }}
        >
          <ellipse cx="84" cy="100" rx="6" ry="8" fill="#22403c" />
          <ellipse cx="116" cy="100" rx="6" ry="8" fill="#22403c" />
          <circle cx="86" cy="97" r="2" fill="#ffffff" />
          <circle cx="118" cy="97" r="2" fill="#ffffff" />
        </g>
        <circle cx="70" cy="116" r="9" fill={`url(#${id}-cheek)`} />
        <circle cx="130" cy="116" r="9" fill={`url(#${id}-cheek)`} />
        <path
          d="M90 118 q10 9 20 0"
          fill="none"
          stroke="#22403c"
          strokeWidth="4"
          strokeLinecap="round"
        />

        {/* A small leaf on top: alive, growing, not a robot's antenna. */}
        <path d="M100 32 q-4 -14 8 -20 q4 14 -8 20Z" fill={light ? "#8cc9a6" : "#86d19f"} />
      </g>
    </svg>
  );
}

/**
 * The hero's heart: soft, glossy, two gentle beats and a long rest. The beat
 * is decoration — it does not follow the reading, and could not honestly.
 */
export function HeartArt({ size = 64 }: { size?: number }) {
  const { mode } = useTheme();
  const id = useSvgId();
  const light = mode === "light";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
      focusable="false"
      style={{ display: "block", overflow: "visible" }}
    >
      <defs>
        <radialGradient id={`${id}-h`} cx="35%" cy="30%" r="80%">
          <stop offset="0%" stopColor={light ? "#ffd2c4" : "#ffc2b0"} />
          <stop offset="50%" stopColor={light ? "#f08c7a" : "#e98473"} />
          <stop offset="100%" stopColor={light ? "#c9604f" : "#b75545"} />
        </radialGradient>
        <radialGradient id={`${id}-s`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.9" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="50" cy="93" rx="26" ry="4" fill="#000" opacity={light ? 0.08 : 0.25} />
      <g
        style={{
          transformOrigin: "50px 55px",
          animation: "sh-heartbeat 2.8s ease-in-out infinite",
        }}
      >
        <path
          d="M50 86C30 72 12 58 12 38a19 19 0 0 1 38-6 19 19 0 0 1 38 6c0 20-18 34-38 48Z"
          fill={`url(#${id}-h)`}
        />
        <ellipse
          cx="32"
          cy="34"
          rx="10"
          ry="6"
          fill={`url(#${id}-s)`}
          transform="rotate(-30 32 34)"
        />
      </g>
    </svg>
  );
}

/** A walk: a path over a hill, a sun, and footsteps that take turns. */
export function WalkArt({ size = 64 }: { size?: number }) {
  const { colors, mode } = useTheme();
  const id = useSvgId();
  const light = mode === "light";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
      focusable="false"
      style={{ display: "block" }}
    >
      <defs>
        <radialGradient id={`${id}-sun`} cx="40%" cy="35%" r="70%">
          <stop offset="0%" stopColor="#ffe6b8" />
          <stop offset="100%" stopColor="#f2b36f" />
        </radialGradient>
        <linearGradient id={`${id}-hill`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={light ? "#bfe3d3" : "#3c6e62"} />
          <stop offset="100%" stopColor={light ? "#8fc8b0" : "#2a4f46"} />
        </linearGradient>
      </defs>
      <circle
        cx="70"
        cy="30"
        r="14"
        fill={`url(#${id}-sun)`}
        style={{ animation: "sh-float 5s ease-in-out infinite" }}
      />
      <path d="M0 78 Q30 54 58 66 T100 62 V100 H0Z" fill={`url(#${id}-hill)`} />
      <g fill={colors.peachInk} opacity="0.85">
        <ellipse
          cx="26"
          cy="84"
          rx="4"
          ry="6"
          transform="rotate(-20 26 84)"
          style={{ animation: "sensor-pulse 2.4s ease-in-out infinite" }}
        />
        <ellipse
          cx="40"
          cy="78"
          rx="4"
          ry="6"
          transform="rotate(-20 40 78)"
          style={{ animation: "sensor-pulse 2.4s 1.2s ease-in-out infinite" }}
        />
      </g>
    </svg>
  );
}

/** A night: a crescent, two stars, and a cloud drifting past. */
export function NightArt({ size = 64 }: { size?: number }) {
  const { mode } = useTheme();
  const id = useSvgId();
  const light = mode === "light";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
      focusable="false"
      style={{ display: "block" }}
    >
      <defs>
        <radialGradient id={`${id}-moon`} cx="35%" cy="30%" r="80%">
          <stop offset="0%" stopColor="#fff6da" />
          <stop offset="100%" stopColor={light ? "#c9b8f0" : "#a99be0"} />
        </radialGradient>
        <linearGradient id={`${id}-cloud`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor={light ? "#e3ddf7" : "#bdb4e6"} />
        </linearGradient>
      </defs>
      <path d="M58 16a30 30 0 1 0 26 44A26 26 0 0 1 58 16Z" fill={`url(#${id}-moon)`} />
      <path
        d="M22 22l2 5 5 2-5 2-2 5-2-5-5-2 5-2Z"
        fill={light ? "#9b8fd9" : "#cfc8f5"}
        style={{ animation: "sensor-pulse 3s ease-in-out infinite" }}
      />
      <circle cx="84" cy="18" r="2.4" fill={light ? "#9b8fd9" : "#cfc8f5"} />
      <g style={{ animation: "sh-drift 6s ease-in-out infinite" }}>
        <path
          d="M30 84h40a12 12 0 0 0 0-24 16 16 0 0 0-30-4 12 12 0 0 0-10 28Z"
          fill={`url(#${id}-cloud)`}
          opacity="0.95"
        />
      </g>
    </svg>
  );
}
