# ADR 0020 — Nova-3 as the standby's ear for the nine languages Flux cannot hear

**Status:** Proposed · **Date:** 2026-12-01
**Amends [ADR 0006](0006-asr-provider-under-free-switching.md)** (failover "exists for exactly
one language") and closes the "Nova-3 as the standby" item in
[ADR 0008](0008-degradation-policy.md).

## Context

The ASR standby was Flux (`flux-general-multi`), which hears Hindi and English among our
eleven. ADR 0008 named Nova-3 as "the lever" at eight languages and left it undecided because
it has no turn-taking of its own. Deepgram's catalogue now lists Nova-3 for **all eleven**
([models](https://developers.deepgram.com/docs/models-languages-overview), read 2026-12-01):
Bengali, Gujarati, Kannada, Marathi, Tamil and Telugu in its multilingual group, and
Malayalam, Punjabi and Odia monolingual only.

Measured on a live socket, 2026-12-01 (speech from Deepgram's own Flux TTS, because the
Sarvam key had no credit):

| | Result |
|---|---|
| Tamil, pinned and `multi`; Bengali and Hindi, `multi` | Transcribed correctly; `multi` labels every word with its language |
| Malayalam, Odia, pinned | Socket accepted. A Tamil clip came back in Malayalam / Odia script: a pinned socket never says "other language" |
| `speech_final` | Split "मुझे आज थोड़ा सरदर्द है, लेकिन मैंने दवा ले ली है" at the comma in one run, not in another |
| `UtteranceEnd` (1000 ms) | ~1.4 s after the last final |
| Language of a partial | Wrong twice: Hindi labelled `fa`, then `tr` in Latin letters. Every final was right |
| Same Hindi clip, Flux vs Nova-3 (`npm run verify:asr -- --hi [--nova]`) | Flux dropped the last clause; Nova-3 kept it and missed the first word |
| `api.in.deepgram.com` | Serves Nova-3 too |

## Decision

**Nova-3 hears a session whose language Flux cannot, when Sarvam's ASR is gone and that
language is enabled.** Flux keeps Hindi and English, unchanged.

- **Which ear is not a choice per deployment.** `multi` for bn, gu, kn, mr, ta, te, so a
  switch to another language is still heard; pinned for ml, pa, or, which Nova's multilingual
  mode does not include.
- **A turn ends at `UtteranceEnd`**, never `speech_final`. Every `is_final` segment since the
  last turn is joined into one `final`. `DEEPGRAM_NOVA_UTTERANCE_END_MS`, default and minimum
  1000.
- **A turn's language is counted from the words of its finals**, never taken from a partial.
- **Opt-in per language** (`ASR_FAILOVER_LANGUAGES`, Hindi and English by default), so the
  default behaviour of every deployment is unchanged. A Nova language boots with a warning; a
  language Deepgram cannot hear refuses to boot.
- `provider` stays `"deepgram"` for both ears: it is what session state records and what
  "already failed over" means. `AsrSpec.model` says which.

## Costs

1. **Slower turns.** ~1.4 s more before a reply than Flux's end-of-turn, on top of the
   degraded path. Lowering it below 1000 ms is not offered by Deepgram.
2. **Untuned.** `UtteranceEnd` is word-gap based. A person who pauses for over a second
   mid-thought is answered mid-thought. Nobody has tried it with a person; that is why each
   language is opt-in.
3. **A pinned socket is deaf to a switch.** A Malayalam session that moves to Hindi on the
   standby is transcribed as Malayalam-script nonsense. Today's Flux standby has the same
   blindness in reverse (D4).
4. **Residency is unchanged by this ADR**: audio goes to `DEEPGRAM_WS_BASE`, global by default.
   `api.in.deepgram.com` works for both ears; whether it keeps audio in India is docs/05 Q14.

## Consequences

| Session language | ASR standby (once enabled) | TTS standby (ADR 0019, once enabled) |
|---|---|---|
| Hindi, English | Flux | Flux TTS |
| Bengali, Gujarati, Kannada, Marathi, Tamil, Telugu | Nova-3 `multi` | Flux TTS, Early Access |
| Malayalam, Punjabi, Odia | Nova-3, pinned | **None** |

`DeepgramNovaAsr.updateLanguage()` reopens a pinned socket in the new language; Session does
not call it on the standby yet (D4), so fixing D4 is a change to Session alone.

## Verified by

`ai/test/deepgram-nova-asr.test.ts` (live frames), the ASR failover tests in
`ai/test/session.test.ts` and `ai/test/degradation.test.ts`, and
`npm run verify:asr -- --hi --nova` against the global and India hosts.
