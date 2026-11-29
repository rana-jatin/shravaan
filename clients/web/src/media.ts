/**
 * Browser playback for `play_media`: a radio station through an <audio> element.
 *
 * The device protocol sends a control frame, never the audio (ADR 0007), so a
 * browser that ignores `play_media` — as this one did — says "putting some music
 * on" and plays nothing. ai/scripts/device-client.ts's MediaPlayer is the
 * laptop's equivalent; this is the smaller browser one.
 *
 * WHAT IT CANNOT DO: a `youtube` request. The laptop turns a video id into a
 * stream URL with yt-dlp, and that URL is bound to the IP that asked for it, so
 * a URL resolved on the server would not play in a phone's browser either. The
 * caller is told it did not start, and says so to the server (`media_ended`) so
 * the session does not wait on music that is not coming.
 *
 * NO DUCKING. The laptop drops the music under every voice; an <audio> element
 * has `volume` and nothing finer, and it is not measured on a phone speaker
 * beside the microphone. `MUSIC_VOLUME` is the lever until it is.
 */

/** Where media goes. `HtmlMediaPlayer` is the browser's; a test's records. */
export type MediaOut = {
  /**
   * Try each URL in turn. `onEnded` fires once when playback ends on its own or
   * every URL has failed, and never after `stop()`. Returns false when there is
   * nothing it can play at all.
   */
  play(urls: string[], volume: number, onEnded: () => void): boolean;
  stop(): void;
  /** 0-100. */
  setVolume(volume: number): void;
  /** Call inside a tap, so a later `play` is not refused as unprompted. */
  unlock(): void;
  close(): void;
};

// A silent one-sample WAV, enough to satisfy the browser's "user started this".
const SILENCE =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";

export class HtmlMediaPlayer implements MediaOut {
  #el: HTMLAudioElement | null = null;
  #generation = 0;

  #element(): HTMLAudioElement {
    this.#el ??= new Audio();
    return this.#el;
  }

  unlock(): void {
    const el = this.#element();
    if (!el.paused || el.src !== "") return;
    el.src = SILENCE;
    el.play().catch(() => {});
  }

  play(urls: string[], volume: number, onEnded: () => void): boolean {
    if (urls.length === 0) return false;
    const el = this.#element();
    const generation = ++this.#generation;
    el.pause();
    el.volume = clamp(volume);

    let index = 0;
    const next = (): void => {
      if (generation !== this.#generation) return;
      const url = urls[index++];
      if (url === undefined) {
        onEnded();
        return;
      }
      // Stations die constantly; the next one is tried rather than failing in
      // front of the person.
      el.onerror = next;
      el.onended = () => {
        if (generation === this.#generation) onEnded();
      };
      el.src = url;
      el.play().catch(next);
    };
    next();
    return true;
  }

  stop(): void {
    this.#generation++;
    const el = this.#el;
    if (!el) return;
    el.onerror = null;
    el.onended = null;
    el.pause();
    el.removeAttribute("src");
    el.load();
  }

  setVolume(volume: number): void {
    if (this.#el) this.#el.volume = clamp(volume);
  }

  close(): void {
    this.stop();
    this.#el = null;
  }
}

function clamp(volume: number): number {
  return Math.max(0, Math.min(100, volume)) / 100;
}
