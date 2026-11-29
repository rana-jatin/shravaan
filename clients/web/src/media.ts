/**
 * Browser playback for `play_media`: a radio station through an <audio> element,
 * a YouTube track through YouTube's own embedded player.
 *
 * The device protocol sends a control frame, never the audio (ADR 0007), so a
 * browser that ignores `play_media` — as this one did — says "putting some music
 * on" and plays nothing. ai/scripts/device-client.ts's MediaPlayer is the
 * laptop's equivalent; this is the smaller browser one.
 *
 * WHY THE EMBED FOR YOUTUBE. The laptop turns a video id into a stream URL with
 * yt-dlp, but that URL is bound to the IP that asked for it, so one resolved on
 * the server would not play in a phone's browser. The embed needs only the id.
 * A video its owner has not allowed to be embedded fails like a dead station:
 * `onEnded` fires and the server leaves media mode.
 *
 * NO DUCKING. The laptop drops the music under every voice; neither an <audio>
 * element nor the embed is measured beside a phone's microphone. `MUSIC_VOLUME`
 * is the lever until it is.
 */

/** Where media goes. `HtmlMediaPlayer` is the browser's; a test's records. */
export type MediaOut = {
  /**
   * Try each URL in turn. `onEnded` fires once when playback ends on its own or
   * every URL has failed, and never after `stop()`. Returns false when there is
   * nothing it can play at all.
   */
  play(urls: string[], volume: number, onEnded: () => void): boolean;
  /** A YouTube track by id, in the embedded player. Same contract as `play`. */
  playYoutube(videoId: string, volume: number, onEnded: () => void): boolean;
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

/** The slice of YouTube's IFrame API this uses. */
type YtPlayer = {
  setVolume(volume: number): void;
  loadVideoById(id: string): void;
  destroy(): void;
};
type YtApi = {
  loaded?: number;
  Player: new (
    el: HTMLElement,
    opts: {
      width: number;
      height: number;
      playerVars: Record<string, number>;
      events: {
        onReady: () => void;
        onStateChange: (e: { data: number }) => void;
        onError: () => void;
      };
    },
  ) => YtPlayer;
};

const YT_ENDED = 0;
let ytApi: Promise<YtApi> | null = null;

function loadYoutubeApi(): Promise<YtApi> {
  const w = window as unknown as { YT?: YtApi; onYouTubeIframeAPIReady?: () => void };
  if (w.YT?.loaded) return Promise.resolve(w.YT);
  ytApi ??= new Promise<YtApi>((resolve, reject) => {
    w.onYouTubeIframeAPIReady = () => resolve(w.YT as YtApi);
    const tag = document.createElement("script");
    tag.src = "https://www.youtube.com/iframe_api";
    tag.onerror = () => {
      ytApi = null;
      reject(new Error("could not load the YouTube player"));
    };
    document.head.appendChild(tag);
  });
  return ytApi;
}

export class HtmlMediaPlayer implements MediaOut {
  #el: HTMLAudioElement | null = null;
  #generation = 0;
  #yt: YtPlayer | null = null;
  #ytHost: HTMLElement | null = null;
  #volume = 100;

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
    this.stop();
    const el = this.#element();
    const generation = ++this.#generation;
    this.#volume = volume;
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

  playYoutube(videoId: string, volume: number, onEnded: () => void): boolean {
    if (typeof document === "undefined") return false;
    this.stop();
    const generation = ++this.#generation;
    this.#volume = volume;
    const done = (): void => {
      if (generation === this.#generation) onEnded();
    };
    loadYoutubeApi()
      .then((YT) => {
        if (generation !== this.#generation) return;
        // Offscreen, not hidden: YouTube wants a player somebody could see, at
        // least 200x200.
        const host = document.createElement("div");
        host.style.cssText = "position:fixed;left:-9999px;top:0;width:200px;height:200px";
        const target = document.createElement("div");
        host.appendChild(target);
        document.body.appendChild(host);
        this.#ytHost = host;
        this.#yt = new YT.Player(target, {
          width: 200,
          height: 200,
          playerVars: { autoplay: 1, playsinline: 1, controls: 0 },
          events: {
            onReady: () => {
              if (generation !== this.#generation) return;
              this.#yt?.setVolume(this.#volume);
              this.#yt?.loadVideoById(videoId);
            },
            onStateChange: (e) => {
              if (e.data === YT_ENDED) done();
            },
            onError: done,
          },
        });
      })
      .catch(done);
    return true;
  }

  stop(): void {
    this.#generation++;
    this.#yt?.destroy();
    this.#yt = null;
    this.#ytHost?.remove();
    this.#ytHost = null;
    const el = this.#el;
    if (!el) return;
    el.onerror = null;
    el.onended = null;
    el.pause();
    el.removeAttribute("src");
    el.load();
  }

  setVolume(volume: number): void {
    this.#volume = volume;
    this.#yt?.setVolume(volume);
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
