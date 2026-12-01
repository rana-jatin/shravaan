# ADR 0019 — Deepgram Flux TTS as a standby voice, off by default

**Status:** Proposed · **Date:** 2026-12-01
**Amends [ADR 0005](0005-tts-provider-split.md)**, whose "no TTS failover exists, for any
language" was a fact about the market when written and is now a choice.

## Context

ADR 0005 made Bulbul the only voice because Deepgram had none in an Indian language. Its
watch item fired: Flux TTS (`/v2/speak`) now lists Hindi, and Bengali, Tamil, Telugu,
Gujarati, Kannada and Marathi in Early Access
([voices](https://developers.deepgram.com/docs/flux-tts/voices)). With English that is eight
of our eleven. Malayalam, Punjabi and Odia have no Deepgram voice.

Until now a Bulbul outage ended every session: SarvamTts spends its reconnects, emits
`unavailable`, the pre-rendered apology plays, the device hangs up.

`npm run verify:tts` (2026-12-01, a live key, `hi`, `ta`, `en`) established what the client
is written against:

| | Measured |
|---|---|
| Audio | linear16 at our 24 kHz; byte count equals the server's `audio_duration_ms` |
| Order | `SpeechStarted` and `Flushed` together, **then** audio, **then** `SpeechMetadata` (~1.2 s later in the capture) |
| Barge-in | `Interrupt` → `SpeechInterrupted`, no audio after it — but 320 ms of audio already on the wire arrived *before* it, which the client now drops. All characters still billed |
| Pace | `Configure {speed}` accepted mid-stream, Early Access Tamil included |
| Region | `api.in.deepgram.com` serves the same voices: first audio ~150 ms against ~430 ms global |
| `Interrupt` with nothing in flight | Replays the previous `SpeechInterrupted` |

## Decision

**When Bulbul is gone, a session whose language is enabled fails over to a Deepgram voice
for the rest of that session.** Off by default (`TTS_FAILOVER_ENABLED`).

- **Enabled languages are named, not inferred.** `TTS_FAILOVER_LANGUAGES` defaults to Hindi
  and English, the two with Deepgram's number normalisation. The six Early Access languages
  are documented to need digits written as words, and a model's reply hands them digits.
  One is added after a native speaker has listened (`npm run verify:tts -- --render`), not
  before.
- **Male voices by default**, because every line in `ai/src/copy/` is written for Shubh and
  Hindi, Marathi and Gujarati verbs agree with the speaker. A female voice in
  `DEEPGRAM_TTS_VOICES` boots with a warning. The defaults are Deepgram's first male voice
  per language and are provisional until the listening review picks one.
- **India by default** (`DEEPGRAM_TTS_BASE=wss://api.in.deepgram.com`).
- **Never back to Bulbul within a session.** A voice that changed twice in one conversation
  is worse than one that changed once. The next session starts on Bulbul.
- **Silent to the person** (`tts_failover_active` is `shallow`): the ledger's rule is that
  only what ends a session is announced.
- **The plan is checked at boot, even while disabled.** A language with no voice, an
  unknown voice, or a voice for a language left out refuses to start the server.

## What it costs, stated plainly

1. **The companion becomes somebody else, mid-conversation, unannounced.** ADR 0005 rejected
   a second TTS vendor partly because "the fallback would sound like a different person".
   That is still true. The trade is now made against silence and a closed session, not
   against a clean limitation, and it is a deployment's to make — hence off by default.
2. **The reply in flight when Bulbul failed is lost**, not replayed. SarvamTts drops queued
   text past three seconds, and its reconnects take longer. The phase is put back to
   listening once what reached the device has played.
3. **The companion's replies leave Sarvam.** Text, not the person's voice — but a reply can
   name a medicine. The India endpoint is the default; whether it keeps the text in India is
   for Deepgram's data-processing terms (docs/05 Q14), which nobody has read yet.
4. **A language switch on the standby to a language it lacks ends the session**, as an
   outage in that language always did.

## Options considered

### Fail over every covered language by default — rejected
Six of the eight are Early Access without number normalisation, and none has been heard
by a speaker of it. A standby that reads "120/80" wrongly to somebody's grandmother is not
obviously better than an apology.

### Announce the switch ("my voice will sound different for a while") — deferred
Honest, and probably right. It is a new spoken line in eleven languages, and nine of
eleven are still unreviewed drafts. Revisit with the copy review.

### Pre-warm the Deepgram socket — rejected for now
Saves one connect (~0.5 s) once per outage, at the cost of an idle second socket on every
session. The outage is rare; the socket would not be.

## Consequences

| Session language | ASR redundancy | TTS redundancy (enabled) |
|---|---|---|
| Hindi, English | Yes (Flux, if `ASR_FAILOVER_ENABLED`) | **Yes**, by default once the flag is on |
| Bengali, Tamil, Telugu, Gujarati, Kannada, Marathi | None | Available, not enabled until reviewed |
| Malayalam, Punjabi, Odia | None | **None** |

`clearQueue()` sends `Interrupt` on this client, ready for when barge-in calls it (D2).
Bulbul's client still does nothing on the socket for it.

## Open

- The listening review: which languages, which voice each.
- Deepgram's terms for `api.in.deepgram.com`.
- Urdu: Flux lists it. ADR 0005 named it the largest loss among the twelve heard-but-unspeakable
  languages. Speaking it only through a standby would make it a language that works only during
  an outage; making it a first-class language is a different decision from this one.
