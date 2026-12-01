import { useEffect, useRef, useState } from "react";
import { PcmPlayer } from "@sp-i/web-client/audio.ts";
import { ChatApiError, readAloud } from "./backend";
import { SpeakerIcon, StopIcon } from "./components/icons";
import { TOUCH_MIN } from "./components/primitives";
import { useTheme } from "./theme/ThemeContext";
import { motion, radius, space, typography } from "./theme/theme";

/**
 * 🔊 on a photo's reply: somebody who photographed small print because they
 * could not read it should not be handed the answer as more print.
 *
 * One tap reads it, in the call's voice (Bulbul, via the server); a second tap
 * stops it. The player is made inside the tap — see PcmPlayer.resume — and
 * thrown away after, so nothing is left holding the phone's audio.
 *
 * `onPlaying` is for the Voice tab, which must stop the call's microphone
 * hearing this: a phone speaker playing a reading into its own open mic would
 * be the call being asked the label's questions by the label.
 */
/** One reading in progress. `timer` waits out what is still playing. */
type Reading = { player: PcmPlayer; abort: AbortController; timer?: number };

export function SpeakButton({
  text,
  token,
  onPlaying,
}: {
  text: string;
  token: string;
  onPlaying?: (playing: boolean) => void;
}) {
  const { colors } = useTheme();
  const [state, setState] = useState<"idle" | "loading" | "playing">("idle");
  const [error, setError] = useState<string | null>(null);
  const run = useRef<Reading | null>(null);
  // The latest callback, without restarting a reading when the parent re-renders.
  const onPlayingRef = useRef(onPlaying);
  onPlayingRef.current = onPlaying;

  function stop() {
    const current = run.current;
    run.current = null;
    if (!current) return;
    current.abort.abort();
    if (current.timer !== undefined) window.clearTimeout(current.timer);
    current.player.close();
    setState("idle");
    onPlayingRef.current?.(false);
  }

  useEffect(() => stop, []);

  function start() {
    setError(null);
    const player = new PcmPlayer();
    player.resume();
    const abort = new AbortController();
    const mine: Reading = { player, abort };
    run.current = mine;
    setState("loading");
    // Muted from the tap, not the first sound: the mic would otherwise catch
    // the opening words.
    onPlayingRef.current?.(true);

    readAloud(text, token, player, abort.signal, () => {
      if (run.current === mine) setState("playing");
    })
      .then(() => {
        if (run.current !== mine) return;
        // Everything has arrived; stop when it has been heard.
        mine.timer = window.setTimeout(() => {
          if (run.current === mine) stop();
        }, player.remainingMs() + 150);
      })
      .catch((err: unknown) => {
        if (run.current !== mine) return;
        stop();
        setError(err instanceof ChatApiError ? err.message : "Couldn't read that aloud.");
      });
  }

  const busy = state !== "idle";
  return (
    <div style={{ marginTop: space.x1_5 }}>
      <button
        type="button"
        onClick={() => (busy ? stop() : start())}
        aria-label={busy ? "Stop reading aloud" : "Read aloud"}
        style={{
          ...typography.heading,
          display: "inline-flex",
          alignItems: "center",
          gap: space.x1,
          minHeight: TOUCH_MIN,
          padding: `0 ${space.x2 + space.half}px 0 ${space.x2}px`,
          borderRadius: radius.pill,
          border: busy ? "none" : `1.5px solid ${colors.accent}`,
          background: busy ? colors.accent : colors.accentSoft,
          color: busy ? colors.accentInk : colors.accent,
          cursor: "pointer",
          transition: `background-color ${motion.fast}ms ${motion.standard}, color ${motion.fast}ms ${motion.standard}`,
        }}
      >
        {busy ? <StopIcon size={18} /> : <SpeakerIcon size={24} />}
        {/* What is happening AND what a tap does now, in words: the state is
            not left to the colour change alone. */}
        {state === "loading"
          ? "Getting ready… tap to stop"
          : state === "playing"
            ? "Reading aloud… tap to stop"
            : "Read it aloud"}
      </button>
      {error && (
        <p style={{ ...typography.body, color: colors.notice, margin: `${space.half}px 0 0` }}>
          {error}
        </p>
      )}
    </div>
  );
}
