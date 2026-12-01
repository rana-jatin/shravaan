/**
 * The shared TTS surface.
 *
 * It was written when there was one provider and was expected to stay one: no
 * Indic TTS failover existed (docs/adr/0005-tts-provider-split.md). There are two
 * now — Bulbul, and Deepgram Flux as a standby voice that is off by default
 * (docs/adr/0019-deepgram-tts-standby.md, providers/deepgram-tts.ts).
 *
 * It exists first so the orchestrator can be constructed against something other than a
 * live WebSocket. `Session` owns the barge-in path, the filler policy and the
 * echo-guard lifecycle, and until this interface existed none of that could be
 * tested without opening a socket to Sarvam — see docs/07-defect-register.md §9.
 *
 * Scope is deliberately the orchestrator's vocabulary, not Bulbul's. `connected`
 * and the reconnect budget stay inside the concrete client, because a fake that
 * had to model them would be modelling the wrong thing.
 */

import type { EventEmitter } from "node:events";

export type TtsOptions = {
  languageCode: string;
  speaker: string;
  pace?: number;
};

export interface TtsEvents {
  open: [];
  audio: [Buffer];
  /**
   * Emitted when the server signals the current utterance is complete — once
   * per flush. SYNTHESIS, NOT PLAYBACK: Bulbul finishes a five-second reply in
   * under one, and the device is still playing it. Session waits out the
   * difference before calling the reply over (Session.#drainWhenPlayed).
   */
  done: [];
  error: [Error];
  close: [{ code: number; reason: string }];
  /** A transparent reconnect is under way. Informational — not yet a failure. */
  reconnecting: [{ attempt: number; delayMs: number }];
  /** Reconnect exhausted its budget. The system now has no voice at all. */
  unavailable: [Error];
  /** Speech was queued during an outage and discarded for being too old. */
  dropped: [{ chars: number; ageMs: number }];
}

export interface TtsClient extends EventEmitter<TtsEvents> {
  connect(): void;
  speak(text: string): void;
  /** Force synthesis of whatever is buffered, ignoring min_buffer_size. */
  flush(): void;
  /** Switch voice/language without reconnecting. */
  reconfigure(opts: Partial<TtsOptions>): void;
  /**
   * Abandon queued speech — barge-in, or a turn the orchestrator gave up on.
   *
   * On the interface rather than only on the concrete client on purpose: it is
   * currently called from nowhere, and D2 (audio from an interrupted reply still
   * reaching the device) is the defect that needs it.
   */
  clearQueue(): void;
  close(): void;
}
