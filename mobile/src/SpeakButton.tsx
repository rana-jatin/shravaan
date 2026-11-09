import { useEffect, useRef, useState } from "react";
import { ChatApiError } from "./chatApi";
import { PcmPlayer } from "./pcmAudio";
import { readAloud } from "./speechApi";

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
    <div style={{ marginTop: 8 }}>
      <button
        type="button"
        onClick={() => (busy ? stop() : start())}
        aria-label={busy ? "Stop reading aloud" : "Read aloud"}
        style={{
          padding: "6px 14px",
          borderRadius: 16,
          border: "1px solid #334155",
          background: busy ? "#334155" : "#0f172a",
          color: "#e2e8f0",
          fontSize: "0.95rem",
        }}
      >
        {state === "loading" ? "… Stop" : state === "playing" ? "■ Stop" : "🔊 Read aloud"}
      </button>
      {error && <p style={{ color: "#f87171", fontSize: "0.85rem", margin: "6px 0 0" }}>{error}</p>}
    </div>
  );
}
