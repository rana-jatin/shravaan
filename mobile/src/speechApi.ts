/**
 * Reading a photo's reply aloud: `POST /api/chat/speak` (see
 * backend/src/composition/chat-speech.ts), played as it arrives.
 *
 * The server reads only text it wrote, so this sends the reply back WITH the
 * signature that came with it. It answers in raw linear16 PCM — the bytes the
 * voice socket carries — and says the rate in `X-Sample-Rate`.
 */

import { BASE, ChatApiError } from "./chatApi";
import type { PcmPlayer } from "./pcmAudio";

/**
 * Stream one reading into `player`. Resolves when the last byte has been
 * handed to it — not when it has been heard; `player.remainingMs()` says
 * that. Rejects with a ChatApiError whose message can be shown as it is.
 * `onAudio` is called once, when the first sound is handed over.
 */
export async function readAloud(
  text: string,
  token: string,
  player: PcmPlayer,
  signal: AbortSignal,
  onAudio?: () => void,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/api/chat/speak`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, token }),
    });
  } catch {
    if (signal.aborted) return;
    throw new ChatApiError(0, `Could not reach ${BASE} — is the backend running?`);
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

  // A network chunk can end half way through a sample. Carry the odd byte to
  // the next one rather than hand the player a buffer it cannot read.
  const reader = res.body.getReader();
  let carry: Uint8Array | null = null;
  let heard = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let bytes = value;
      if (carry) {
        bytes = new Uint8Array(carry.length + value.length);
        bytes.set(carry);
        bytes.set(value, carry.length);
        carry = null;
      }
      const whole = bytes.length - (bytes.length % 2);
      if (whole < bytes.length) carry = bytes.slice(whole);
      if (whole === 0) continue;
      player.write(bytes.slice(0, whole).buffer);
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
