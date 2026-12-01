import type { ReactNode } from "react";
import { useTheme } from "../theme/ThemeContext";
import { motion } from "../theme/theme";

/**
 * The voice tab's centrepiece: a soft glowing sphere that shows what the call
 * is doing.
 *
 *  - ready:        breathing slowly, the mic in its middle
 *  - connecting /
 *    reconnecting: small lights going round it
 *  - listening:    rings leaving it, like sound arriving
 *  - working:      the same lights, for a tap on its way to the companion device
 *  - speaking:     a waveform across it
 *  - disconnected: grey and still
 *
 * Each state differs in SHAPE AND MOTION, not only in colour, and none of them
 * is the only signal: the button around it has a label, and the words under it
 * say the same thing in a live region. Under reduced motion every state is
 * still told apart by its static shape (the rings, the lights, the bars are
 * drawn, just not moving).
 *
 * WHAT IT DOES NOT CLAIM. There is no "thinking" state for a call on this
 * phone, because nothing tells the client the server is thinking: the mic
 * streams the whole time and the server decides where a turn ends. "Speaking"
 * is real — reply audio reaching this phone's player (DeviceSocket's
 * `speaking`). The waveform is a drawing, not the reply's actual level.
 */

export type OrbState =
  "ready" | "connecting" | "reconnecting" | "listening" | "working" | "speaking" | "disconnected";

export function VoiceOrb({
  state,
  size = 200,
  children,
}: {
  state: OrbState;
  size?: number;
  /** The icon in the middle. Hidden while the waveform is drawn. */
  children?: ReactNode;
}) {
  const { mode, colors } = useTheme();
  const light = mode === "light";
  const off = state === "disconnected";
  const busy = state === "connecting" || state === "reconnecting" || state === "working";

  const sphere = off
    ? light
      ? "radial-gradient(circle at 35% 28%, #ffffff 0%, #e4e6e0 38%, #c4c8c1 100%)"
      : "radial-gradient(circle at 35% 28%, #56605c 0%, #3a433f 45%, #262d2a 100%)"
    : light
      ? "radial-gradient(circle at 35% 28%, #e8f7f1 0%, #8dcbc1 28%, #438f87 62%, #23605b 100%)"
      : "radial-gradient(circle at 35% 28%, #c4efe7 0%, #7cc9be 30%, #3e8c83 65%, #1d4b46 100%)";

  const glow = off
    ? "transparent"
    : light
      ? "rgba(67, 143, 135, 0.28)"
      : "rgba(124, 201, 190, 0.22)";
  const ring = light ? colors.primary : colors.accent;

  return (
    <div
      aria-hidden="true"
      style={{
        position: "relative",
        width: size * 1.4,
        height: size * 1.4,
        display: "grid",
        placeItems: "center",
        pointerEvents: "none",
      }}
    >
      {/* Ambient glow under everything. */}
      <span
        style={{
          position: "absolute",
          width: size * 1.25,
          height: size * 1.25,
          borderRadius: "50%",
          background: `radial-gradient(circle, ${glow} 0%, transparent 68%)`,
          transition: `opacity ${motion.slow}ms ${motion.standard}`,
          opacity: off ? 0 : 1,
        }}
      />

      {/* Listening: three rings, offset in time. Drawn still under reduced motion. */}
      {state === "listening" &&
        [0, 1, 2].map((i) => (
          <span
            key={i}
            style={{
              position: "absolute",
              width: size,
              height: size,
              borderRadius: "50%",
              border: `2px solid ${ring}`,
              opacity: 0.35 - i * 0.1,
              transform: `scale(${1.08 + i * 0.12})`,
              animation: `sh-ring 2.4s ${i * 0.8}s ${motion.standard} infinite`,
            }}
          />
        ))}

      {/* Connecting, or a tap on its way: lights going round. */}
      {busy && (
        <span
          style={{
            position: "absolute",
            width: size * 1.18,
            height: size * 1.18,
            animation: `sh-orbit ${state === "working" ? 2.2 : 3.2}s linear infinite`,
          }}
        >
          {[0, 1, 2, 3, 4, 5].map((i) => {
            const angle = (i / 6) * Math.PI * 2;
            const r = size * 0.59;
            const dot = 6 + (i % 3) * 2;
            return (
              <span
                key={i}
                style={{
                  position: "absolute",
                  left: `calc(50% + ${Math.cos(angle) * r}px - ${dot / 2}px)`,
                  top: `calc(50% + ${Math.sin(angle) * r}px - ${dot / 2}px)`,
                  width: dot,
                  height: dot,
                  borderRadius: "50%",
                  background: ring,
                  opacity: 0.3 + (i / 6) * 0.6,
                }}
              />
            );
          })}
        </span>
      )}

      {/* Contact shadow: grounds the sphere so it reads as an object. */}
      <span
        style={{
          position: "absolute",
          bottom: size * 0.04,
          width: size * 0.7,
          height: size * 0.1,
          borderRadius: "50%",
          background: `radial-gradient(ellipse, rgba(20, 50, 46, ${light ? 0.22 : 0.5}) 0%, transparent 70%)`,
        }}
      />

      {/* The sphere. */}
      <span
        style={{
          position: "relative",
          width: size,
          height: size,
          borderRadius: "50%",
          background: sphere,
          boxShadow: off
            ? "inset 0 -10px 24px rgba(0,0,0,0.08)"
            : `inset 0 -14px 30px rgba(10, 50, 46, 0.35), inset 0 10px 24px rgba(255,255,255,0.25), 0 18px 40px ${glow}`,
          display: "grid",
          placeItems: "center",
          color: off ? colors.textMuted : "#ffffff",
          animation:
            state === "ready"
              ? "sh-orb-breathe 4.2s ease-in-out infinite"
              : state === "speaking"
                ? "sh-orb-breathe 1.6s ease-in-out infinite"
                : undefined,
          transition: `background ${motion.slow}ms ${motion.standard}, color ${motion.base}ms linear`,
        }}
      >
        {/* The specular highlight. */}
        <span
          style={{
            position: "absolute",
            top: "11%",
            left: "20%",
            width: "34%",
            height: "22%",
            borderRadius: "50%",
            background:
              "radial-gradient(ellipse, rgba(255,255,255,0.75) 0%, rgba(255,255,255,0) 70%)",
            transform: "rotate(-24deg)",
          }}
        />
        {state === "speaking" ? <Waveform height={size * 0.3} /> : children}
      </span>
    </div>
  );
}

/** Seven bars, each on its own beat. A drawing of speech, not its level. */
function Waveform({ height }: { height: number }) {
  const beats = [0.9, 0.55, 1, 0.7, 0.95, 0.6, 0.8];
  return (
    <span style={{ display: "flex", alignItems: "center", gap: 6, height, position: "relative" }}>
      {beats.map((scale, i) => (
        <span
          key={i}
          style={{
            width: 7,
            height: height * scale,
            borderRadius: 999,
            background: "#ffffff",
            transformOrigin: "center",
            animation: `sh-wave ${0.9 + (i % 3) * 0.2}s ${i * 0.09}s ease-in-out infinite`,
          }}
        />
      ))}
    </span>
  );
}
