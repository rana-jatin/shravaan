/**
 * Browser-side mic capture and PCM playback, matching the rates the server
 * defaults to (ASR_SAMPLE_RATE=16000, TTS_SAMPLE_RATE=24000,
 * DEVICE_FRAME_MS=80 — see .env.example). If a deployment overrides those,
 * override the constants below to match: the server decodes what it's told
 * to expect, not what actually arrives.
 *
 * This is the browser equivalent of ai/scripts/device-client.ts's ffmpeg
 * capture / Player class — same framing and barge-in-by-flush behaviour,
 * done with Web Audio instead of a subprocess.
 *
 * ONE COPY. frontend/ and mobile/ each had one, and they had drifted: only
 * mobile's player could change its rate, resume inside a tap for iOS, or say
 * how much was left to hear (docs/09 F11). This is mobile's, which was the
 * superset.
 */

export const ASR_SAMPLE_RATE = 16000;
export const TTS_SAMPLE_RATE = 24000;
export const DEVICE_FRAME_MS = 80;

const CAPTURE_BUFFER_SAMPLES = 2048;

/** Where the server's speech goes. `PcmPlayer` is the browser's; a test's records. */
export type AudioOut = {
  write(pcm: ArrayBuffer): void;
  /** Barge-in: drop whatever is queued or playing. */
  flush(): void;
  close(): void;
  /**
   * How long until everything written so far has been heard. Optional: a
   * player without it is taken to have finished a moment after each write,
   * which is what `DeviceSocket#speaking` falls back to.
   */
  remainingMs?(): number;
};

/** Where the person's voice comes from, in DEVICE_FRAME_MS frames. */
export type AudioIn = {
  start(onFrame: (frame: ArrayBuffer) => void): Promise<void>;
  stop(): void;
};

/** Web Audio's floats to the linear16 the server expects, little-endian. */
export function floatTo16BitPcm(input: Float32Array): ArrayBuffer {
  const out = new ArrayBuffer(input.length * 2);
  const view = new DataView(out);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i] ?? 0));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return out;
}

/** The server's linear16 back to Web Audio's floats. */
export function pcm16ToFloat32(pcm: ArrayBuffer): Float32Array<ArrayBuffer> {
  const int16 = new Int16Array(pcm);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    float32[i] = (int16[i] ?? 0) / 0x8000;
  }
  return float32;
}

/**
 * Re-cuts whatever sizes the browser hands over into frames of exactly
 * `samplesPerFrame`, carrying the remainder to the next call. Same reason as
 * the TS device client: a server fed ragged frames reports timings that
 * belong to the browser's buffer size, not the speaker.
 */
export class FrameCutter {
  #pending: Int16Array = new Int16Array(0);
  readonly #samplesPerFrame: number;

  constructor(samplesPerFrame: number) {
    this.#samplesPerFrame = samplesPerFrame;
  }

  /** Every whole frame `pcm` completes, in order. */
  push(pcm: Int16Array): ArrayBuffer[] {
    const merged = new Int16Array(this.#pending.length + pcm.length);
    merged.set(this.#pending);
    merged.set(pcm, this.#pending.length);

    const frames: ArrayBuffer[] = [];
    let offset = 0;
    while (merged.length - offset >= this.#samplesPerFrame) {
      frames.push(merged.slice(offset, offset + this.#samplesPerFrame).buffer);
      offset += this.#samplesPerFrame;
    }
    this.#pending = merged.slice(offset);
    return frames;
  }

  reset(): void {
    this.#pending = new Int16Array(0);
  }
}

/** Captures the mic and calls onFrame for each DEVICE_FRAME_MS frame. */
export class MicStreamer implements AudioIn {
  #audioCtx: AudioContext | null = null;
  #stream: MediaStream | null = null;
  #processor: ScriptProcessorNode | null = null;
  readonly #frames = new FrameCutter(Math.round((ASR_SAMPLE_RATE * DEVICE_FRAME_MS) / 1000));

  async start(onFrame: (frame: ArrayBuffer) => void): Promise<void> {
    this.#stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const audioCtx = new AudioContext({ sampleRate: ASR_SAMPLE_RATE });
    this.#audioCtx = audioCtx;

    const source = audioCtx.createMediaStreamSource(this.#stream);
    const processor = audioCtx.createScriptProcessor(CAPTURE_BUFFER_SAMPLES, 1, 1);
    this.#processor = processor;

    processor.onaudioprocess = (event) => {
      const pcm = new Int16Array(floatTo16BitPcm(event.inputBuffer.getChannelData(0)));
      for (const frame of this.#frames.push(pcm)) onFrame(frame);
    };

    // Some browsers only fire onaudioprocess while the node is in the graph
    // reaching a destination. Route through a silent gain so capture doesn't
    // also play the mic back and cause feedback.
    const silence = audioCtx.createGain();
    silence.gain.value = 0;
    source.connect(processor);
    processor.connect(silence);
    silence.connect(audioCtx.destination);
  }

  stop(): void {
    this.#processor?.disconnect();
    this.#processor = null;
    this.#stream?.getTracks().forEach((t) => t.stop());
    this.#stream = null;
    void this.#audioCtx?.close();
    this.#audioCtx = null;
    this.#frames.reset();
  }
}

/** Queues incoming PCM16 chunks back-to-back so playback has no gaps. */
export class PcmPlayer implements AudioOut {
  #audioCtx: AudioContext | null = null;
  #nextStartTime = 0;
  #activeSources: AudioBufferSourceNode[] = [];

  /**
   * The rate the incoming PCM was synthesised at. Settable, because a reply
   * read aloud (speech.ts) says its rate in a header that arrives after
   * the player had to exist — see `resume`. Web Audio resamples a buffer to
   * its context's rate, so a mismatch plays at the right pitch.
   */
  sampleRate: number = TTS_SAMPLE_RATE;

  #ctx(): AudioContext {
    if (!this.#audioCtx) {
      this.#audioCtx = new AudioContext({ sampleRate: TTS_SAMPLE_RATE });
      this.#nextStartTime = this.#audioCtx.currentTime;
    }
    return this.#audioCtx;
  }

  /**
   * Make the audio context now, inside the tap that asked for sound. Safari
   * on iOS leaves a context created later — after a fetch, say — suspended,
   * and plays nothing. The call never needed this: its first audio follows
   * the mic permission prompt, which counts.
   */
  resume(): void {
    void this.#ctx().resume();
  }

  /** How long until everything written so far has been heard. */
  remainingMs(): number {
    if (!this.#audioCtx) return 0;
    return Math.max(0, (this.#nextStartTime - this.#audioCtx.currentTime) * 1000);
  }

  write(pcm: ArrayBuffer): void {
    // createBuffer throws on a length of zero.
    if (pcm.byteLength < 2) return;
    const ctx = this.#ctx();
    const float32 = pcm16ToFloat32(pcm);
    const buffer = ctx.createBuffer(1, float32.length, this.sampleRate);
    buffer.copyToChannel(float32, 0);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime, this.#nextStartTime);
    source.start(startAt);
    this.#nextStartTime = startAt + buffer.duration;

    this.#activeSources.push(source);
    source.onended = () => {
      this.#activeSources = this.#activeSources.filter((s) => s !== source);
    };
  }

  /** Barge-in: drop whatever is queued or playing, same as Player.flush() in
   * ai/scripts/device-client.ts. */
  flush(): void {
    for (const source of this.#activeSources) {
      try {
        source.stop();
      } catch {
        // Already finished — fine.
      }
    }
    this.#activeSources = [];
    if (this.#audioCtx) this.#nextStartTime = this.#audioCtx.currentTime;
  }

  close(): void {
    this.flush();
    void this.#audioCtx?.close();
    this.#audioCtx = null;
  }
}
