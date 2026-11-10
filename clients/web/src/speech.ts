/**
 * Reading a photo's reply aloud: `POST /api/chat/speak` (see
 * backend/src/composition/chat-speech.ts), played as it arrives.
 *
 * The server reads only text it wrote, so this sends the reply back WITH the
 * signature that came with it. It answers in raw linear16 PCM — the bytes the
 * voice socket carries — and says the rate in `X-Sample-Rate`.
 */

import { ChatApiError, type ChatConfig } from "./chat.ts";

/** What a reading plays into: `PcmPlayer`, or a test's recorder. */
export type SpeechOut = {
  write(pcm: ArrayBuffer): void;
  sampleRate: number;
};

/**
 * Whole 16-bit samples out of chunks cut anywhere. A network chunk can end
 * half way through a sample; the odd byte is carried to the next chunk rather
 * than handed to a player that cannot read it.
 */
export class EvenBytes {
  #carry: Uint8Array | null = null;

  /** The whole samples available after `chunk`, or null if there are none yet. */
  push(chunk: Uint8Array): ArrayBuffer | null {
    let bytes = chunk;
    if (this.#carry) {
      bytes = new Uint8Array(this.#carry.length + chunk.length);
      bytes.set(this.#carry);
      bytes.set(chunk, this.#carry.length);
      this.#carry = null;
    }
    const whole = bytes.length - (bytes.length % 2);
    if (whole < bytes.length) this.#carry = bytes.slice(whole);
    return whole === 0 ? null : bytes.slice(0, whole).buffer;
  }
}

/**
 * Stream one reading into `player`. Resolves when the last byte has been
 * handed to it — not when it has been heard; `PcmPlayer.remainingMs()` says
 * that. Rejects with a ChatApiError whose message can be shown as it is.
 * `onAudio` is called once, when the first sound is handed over.
 */
export async function readAloud(
  config: Pick<ChatConfig, "httpBase" | "fetch">,
  text: string,
  token: string,
  player: SpeechOut,
  signal: AbortSignal,
  onAudio?: () => void,
): Promise<void> {
  const base = config.httpBase;
  let res: Response;
  try {
    res = await (config.fetch ?? fetch)(`${base}/api/chat/speak`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, token }),
    });
  } catch {
    if (signal.aborted) return;
    throw new ChatApiError(0, `Could not reach ${base} — is the backend running?`);
  }

  if (!res.ok || !res.body) {
    let detail: unknown;
    try {
      const body = (await res.json()) as { message?: unknown; error?: unknown };
      detail = body.message ?? body.error;
    } catch {
      // A status is still worth reporting without a body.
    }
    throw new ChatApiError(
      res.status,
      typeof detail === "string" ? detail : "Couldn't read that aloud. Please try again.",
    );
  }

  const rate = Number(res.headers.get("x-sample-rate"));
  if (Number.isFinite(rate) && rate > 0) player.sampleRate = rate;

  const reader = res.body.getReader();
  const samples = new EvenBytes();
  let heard = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const whole = samples.push(value);
      if (!whole) continue;
      player.write(whole);
      if (!heard) {
        heard = true;
        onAudio?.();
      }
    }
  } catch {
    if (signal.aborted) return;
    throw new ChatApiError(0, "The reading was cut off. Please try again.");
  }
}
