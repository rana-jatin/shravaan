# ADR 0015 — Wake word and speaker verification: nothing leaves the house until it is spoken to, and "help" never waits for a wake

**Status:** Accepted for W-1 and W-3a, which are built (2026-09-19) · W-2 and W-3b built on
**provisional, unmeasured models**, because the owner chose to skip W-0 for now (2026-09-19) ·
W-0 still Proposed, and still the way to measure them · Proposed for W-4 ·
**Date:** 2026-09-19
**Builds** the wake word [ADR 0007](0007-audio-front-end.md) placed on the device and nobody
built. **Changes** what the wake word gates, from the session ([01 §4](../01-architecture.md#4-turn-state-machine),
`Idle → Listening: wake word`) to the ASR socket. **Revisits**
[ADR 0011](0011-offline-on-a-pi-5.md)'s rejection of a keyword model for "help", for a reason
that ADR did not face. **Narrows** the non-goal "No diarization. Single-user device"
([01 §8](../01-architecture.md#8-non-goals)): nothing here tells speakers apart, but it does
ask whether the speaker is the person the device belongs to.

## Context

### What the device does today

It streams. From `hello` until the socket closes, every frame the microphone hears goes to
our server and on to Sarvam, and the session holds a Sarvam ASR socket for the whole of it.
That is every word spoken in the house, all day, transcribed in India. It is also the reason
three things in the code work, and a wake word breaks all three if it is built the obvious
way.

**1. Reminders need a live session.** The sweep speaks through `SessionRegistry`, and
[medication.ts](../../ai/src/capabilities/medication.ts) answers `no_session` when there is
none. The ladder treats never reaching the person as more urgent than reaching them and
getting no answer. A wake word that gates `hello` would leave the device sessionless most of
the day, and every dose would become an email to the family saying the device never spoke.

**2. Opening a session opened the ASR socket.** `Session.start()` called `#openAsr()`, so
keeping the session for reminders while gating only the audio would still hold a Sarvam socket
all day. That socket is what ADR 0007 said a wake word was for.

**3. Spoken "help" works because everything is sent.**
[emergency-intent.ts](../../ai/src/copy/emergency-intent.ts) is checked first on every final
transcript, before the language gate and before any network call. It never misses a "bachao"
spoken anywhere in range, because the device never stops sending. Put a wake word in front
of it and somebody on the floor who cannot say the phrase is not heard.

### Two decisions from the owner

Made while planning this, and everything below follows from them:

- **Nothing goes to Sarvam before the wake.** The wake word decides what leaves the house,
  not just what the companion answers. After it, the device behaves as though
  `npm run device` had just started.
- **Spoken "help" keeps working without the wake phrase.**

These pull against each other. If nothing is sent before the wake, the server cannot hear
"help". So the device has to hear it, which means a model on the device.

## Decision

### 1. The session opens at hello. The ASR socket waits for the wake

A device that sends `listen: "on_wake"` in its `hello` gets a session and a TTS socket
straight away, so a reminder is sayable at any moment. It gets **no ASR socket** until it is
woken. The ASR goes back to sleep when the conversation has been quiet for `LISTEN_IDLE_MS`.
Only the ASR sleeps: the session, the voice and the turn phase do not.

A device that does not send the field streams all day, exactly as before, and none of the
rest applies. That is every device this server had before this ADR, and the default.

### 2. The device holds the microphone; the server decides when to listen

```
device -> server   { type: "wake", trigger }   woken; streaming from now
server -> device   { type: "listen" }          stream the microphone
server -> device   { type: "sleep" }           stop streaming it
```

- **The server says `listen` whenever it opens an ASR, including when the device asked.** A
  `wake` can cross a `sleep` on the wire. A device that believed the `sleep` would hold its
  microphone shut against a socket that had just opened. Whatever the server said last is
  what the device does.
- **After any unprompted speech, the server opens the microphone itself.** Nobody answers
  "time for your BP tablet" by saying the wake word first. `speakProactively` wakes the ASR
  as it claims the gap, so the answer is heard, and so is talking over the reminder.
- **The quiet time counts from the end of our reply, not from the wake.** A long answer must
  not use up the time the person has to respond. Default 10 s. That figure is a guess, and
  W-0 should replace it.
- **It never sleeps while music plays.** "Band karo" has always worked without a wake word.
  Shouting at a radio that will not stop is the worst moment this product can produce (see
  `#onFinal`). It also never sleeps while our own voice is playing.
- **Audio is not a wake.** Frames that arrive after a `sleep` are ones the device sent before
  it saw it. If audio woke the ASR, those frames would reopen the socket the moment it
  closed.

### 3. The first word after a wake is not lost

A socket opened on demand is not open when the person starts talking, and
[sarvam-asr.ts](../../ai/src/providers/sarvam-asr.ts) drops a frame sent to a socket that is
not open, without a word. The first word is the one that is "bachao", so it is caught at
both ends:

- **Server (built):** audio that arrives while a woken socket is connecting is held and handed
  over on `open`, in order. Only the newest 3 s are kept (`ASR_CONNECT_BUFFER_MS`). That is a
  limit on how stale held audio can be, not a measurement of Sarvam's connect time, which W-0
  measures.
- **Device (W-2):** a ring buffer ahead of the detector, because detection fires after the
  phrase has ended. On a wake it sends the audio from the **end** of the phrase, so the wake
  phrase itself never leaves the device, but "Suno Shravaan, time kya hai" keeps "time". On a
  help detection it sends about 2 s **including** the phrase, because that phrase is what the
  reviewed table has to read.

### 4. Going to sleep is not an outage

A socket closed because nobody was talking closes like any other. Fed to `#onAsrDown`, a quiet
afternoon would walk the reopen ladder, and three idle spells in, the failover would move
somebody's voice to Deepgram, out of the country, over nothing. A socket put to sleep is
marked as such, and its `close` never reaches the ladder. A session that had already failed
over stays on the standby when it wakes, because sleeping is not a recovery.

### 5. "Help" without the wake phrase: a detector that opens the stream, and a table that decides

The wake-word detector on the device listens for two sets of phrases: the wake phrase, and
the help phrases. A help detection does exactly what a wake does, and sends the phrase
along with it. Everything after that is today's code: the final transcript goes through
`matchEmergency` first, and the reviewed table decides whether anybody is emailed.

- **Tuned to miss nothing.** A false detection costs one short ASR window. It does not cost
  an email, because the table decides that, and the table already hears TV "bachao"s today,
  because today the device sends everything. The alarm's false-positive rate does not change.
- **Hindi and English first.** Those are the only reviewed rows in the table. The boot log
  names the languages in which help works without the wake phrase, and families are told the
  same at setup.
- **It fails open.** If the detector dies, the device sends everything, as it does today, and
  logs it loudly. This breaks "nothing leaves the house" rather than breaking "help". It is
  the one place where the owner's two decisions conflict, and help wins.
- **The SOS button and the band are unchanged**, and are still the only paths that work
  whatever anybody says.

**Why this is not what ADR 0011 rejected.** ADR 0011 rejected a keyword model for "help"
because it would have been the authority, *a new model per language to train and review*.
Here it is only a gate in front of the authority. The model decides nothing, so it needs no
review, and the table it feeds already had one.

**What this costs, plainly.** Until W-2 meets its exit criterion, help without the wake
phrase is **weaker than today's always-on device**. Its recall is a number to be measured,
not a guarantee.

### 6. One detector, written once, in Python

`pi/pi_client/wake/`, on [openWakeWord](https://github.com/dscripka/openWakeWord) unless W-0
says otherwise. It takes 16 kHz, 16-bit audio in 80 ms frames. That is exactly what
`ASR_SAMPLE_RATE` and `DEVICE_FRAME_MS` already produce, so the frames that feed the
detector are the frames that get sent, with no resampling. The Pi client imports it. The
laptop client runs it as a child process, the way it already runs ffmpeg and ffplay: audio in
on stdin, events out on stdout. No native binding in Node and no build step: the rule in
CLAUDE.md, kept.

The dependencies (`onnxruntime`, `numpy`) go in a `wake` extra in `pi/pyproject.toml`, beside
the `fall` extra. A device without them still talks, streams all day, and says so at boot.

### 7. The phrase is two words, and not "Shravaan" alone

श्रावण is the month of Shravan, and श्रवण means *hearing*. The panchang capability talks about
Shravan, and so do bhajans and festival talk on television. A false wake cannot break
anything in this design, but it makes the companion answer the TV, which is the sort of
annoyance that gets a device unplugged.

**The owner named the candidates on 2026-09-19: "Hey Shravaan" and "Okay Shravaan".** W-0
measures each one, and both together in case both stay on, against recordings of people
talking about the month ([w0-wake-phrase.md](../w0-wake-phrase.md)). The owner chooses on
the result. The risk they share is the first word: "okay" and "hey" are everywhere in
Hinglish, so the measurement includes real people saying "okay, theek hai" and "hey Bhagwan",
not only the month.

### 8. Speaker verification is attribution, not authentication

An eighty-year-old's voice moves with a cold, the time of day, a bad night, dentures out. A
device that treats "not a match" as "refuse" will, on exactly the worst days, refuse the
person it exists for. So a non-match never refuses anything, and never withholds help. It
only withholds a **write**:

| What | On a non-match |
|---|---|
| `raise_alarm`, the emergency table, stop, volume, media, panchang, weather, games, conversation | **Unaffected.** Anyone in the room saying "help" is heard |
| `confirm_medication` | **Not confirmed.** ADR 0011's asymmetry: a missed confirmation costs the family a text message, a false one switches off the safety net |
| `log_vital`, `set_preference`, `set_language`, `set_speaking_pace` | Take effect for the conversation, and are not written down. The existing `remembered: false` shape |
| Long-term memory | The turn does not reach the distiller. A visitor's words are not facts about the person |

- **Text-dependent, on the wake clip, on the device.** It uses the same 1.5 s the detector
  already has, which is the most accuracy available per unit of CPU. The verdict travels on
  `wake` as data, `{ match, score, model }`, and the server decides what it means.
- **The voiceprint is a file on the device and nowhere else.** Not on `elderguard-backend`:
  biometric data beside a health record is the consent problem ADR 0009 §6 describes, one
  step further. It is personal data under the DPDP Act 2023: enrolment is spoken and
  explicit, `forget_my_voice` deletes the file, and a device swap loses it. That loss is
  accepted and stated, the same shape as the facts that do not survive a restart
  (CLAUDE.md).
- **The operating point is chosen for a very low false-reject rate,** and the false-accept
  rate that comes with it is reported, not chosen.
- **No third-party voice biometrics.** A voiceprint that leaves the country is the residency
  question (docs/05 Q14) about the most personal data this product could hold.

**The hole, stated.** The person wakes the device and hands it to a grandchild. Everything
after the wake is attributed to the person. Only per-utterance verification closes that (W-4),
and it waits until the hand-over is seen happening in real use.

### 9. Found on the way: the conversation could get stuck with somebody "speaking"

Building the sleep showed that the phase could stay in `user_speaking` or `interrupted` for
good: after a cough, after "help", after "band karo", and after any interruption at all. Every
reminder was refused as `busy` until the person spoke again. That happened on today's
always-on device too. A woken device would never have gone back to sleep. Fixed and recorded as
[D14](../07-defect-register.md#d14--somebody-coughs-and-the-companion-cannot-remind-them-of-anything).

## Slices

Each one can be demonstrated on its own, each says what it leaves out, and the unmeasured
risks come first ([04](../04-milestones.md)).

### W-0 — Measure, and choose the phrase (no product code; one trained candidate)

> **Skipped for now, at the owner's request (2026-09-19: "Bypass W0").** W-2 and W-3b were
> built without it. What that costs is every number below: the detection rate, the false wakes
> per day, help recall against today's always-on path, the speaker check's error rates on the
> household. None is known. The models on the device are trained on synthetic speech and set
> to default thresholds, and say so at boot. The protocol and tooling here are unchanged, and
> are still how to replace those defaults with measurements. Item 6 now has its own tool,
> `pi/w0/voice_eval.py`.

On the laptop and on a Pi 5, with the backend running beside it. **Item 2 goes first:** it is
the one result that can change the plan, and it is the only one with its own protocol,
[w0-help-detection.md](../w0-help-detection.md).

"No product code" needs one qualification. No stock model knows "bachao", so answering item 2
means training a candidate: a small head on openWakeWord's frozen features, trained on
synthetic Bulbul speech and scored on real people. The tooling to record, baseline, render,
train and score it is built and checked (`ai/scripts/w0-*.ts`, `pi/w0/`), for item 2 and for
item 1. None of it ships.

1. The phrase: detection rate, and false wakes per 24 h, against a household recording that
   includes the radio capability playing for four hours, a television, speech about the month
   of Shravan, and **the companion's own voice**. The candidates are "Hey Shravaan" and "Okay
   Shravaan", and the protocol is [w0-wake-phrase.md](../w0-wake-phrase.md). They are recorded
   in the same sitting as item 2, and those clips are item 6's data too.
2. Help-phrase recall in `hi-IN` and `en-IN` from across the room, from the floor, and from the
   next room, **against today's always-on path on the same recordings**. It passes only if it
   is no worse in any `language · position` group.
3. Sarvam's ASR connect time. That sets `ASR_CONNECT_BUFFER_MS`.
4. How long a person takes to answer a reminder. That sets `LISTEN_IDLE_MS`.
5. The detector's CPU and resident memory, with two new rows in ADR 0011's memory budget.
6. Speaker verification: equal error rate for the household plus about ten other speakers,
   including the same person with a cold, first thing in the morning.

**Deliverable:** a findings note. No public benchmark exists for elderly Indian speakers in a
noisy home, so this has to be our own.

### W-1 — The server side of a wake, with a key for a wake word — **built**

**Demo:** `npm run device -w ai -- --mic="…" --push-to-talk`. Nothing is sent until Enter is
pressed. It answers, sleeps after the quiet time, and a reminder due while it is asleep is
spoken and its answer heard without a key.

**Built:** `hello.listen`, `wake`, `listen`, `sleep` · the ASR opened on a wake and closed
when quiet ([session.ts](../../ai/src/orchestrator/session.ts), `Session.wake`) · audio held
while connecting · sleeping excluded from the reopen ladder · the microphone opened for the
answer to a reminder · `--push-to-talk` in the laptop client · `LISTEN_IDLE_MS` · D14.

**Verified:** 30 tests in `ai/test/listening.test.ts` and `ai/test/utterance-deadline.test.ts`.
Each property was removed in turn, and a test failed each time. The real server was also
driven over the protocol against a fake Sarvam on localhost, 14 of 14 checks: audio sent
before the wake never left, frames sent mid-connect all arrived, it slept at the configured
time, and nothing was logged as an outage.

**Against live Sarvam (2026-09-19), it did not sleep.** A wake, a spoken question and a reply
all worked, and then the ASR stayed open until the device left. The cause predated W-1: Bulbul
never reported a reply finished, so no session ever left `speaking` after its first reply
([D15](../07-defect-register.md#d15--after-its-first-reply-the-companion-never-finishes-speaking)).
After the fix, the same run slept 10.0 s after the reply finished playing. That run used a
recorded voice sent over the protocol. **The demo above, with a real microphone, is still to
do.**

**Does not:** detect a wake word, verify anybody, or change the Pi client. `pi/` does not
send `listen`, so it streams as before.

### W-2 — The detector — **built on provisional models** (2026-09-19)

**Scope:** `pi/pi_client/wake/` with a mock fallback off-device, matching the sensors · both
phrase sets · the ring buffer · fail-open · `--wake` in both clients · pytest in `pi/`.

**Does not:** verify who spoke. Anyone in the room can wake it.

**Exit:** the W-0 thresholds over a continuous 24 h run in a real room with the radio on.
**And, in the style of slice 2's ten-turn criterion: with the wake word on, ten out of ten
Hindi help phrases from across the room raise the alarm without the wake phrase.** If this
cannot be met, see the first alternative below. That is a decision, not a tuning change.

**Demo:** `npm run device -w ai -- --mic="…" --wake`, or `python -m pi_client.main --wake` on
the Pi. Setup is in [pi/README.md](../../pi/README.md). Say "Hey Shravaan" or "Okay
Shravaan": it streams from the end of the phrase. Say "help": it streams with the phrase in
it, and the reviewed table decides.

**Built:**
- **The engine** (`pi/pi_client/wake/`): openWakeWord's own streaming features (the path
  W-0 trains on, imported rather than copied) and three heads, `wake-hey-shravaan`,
  `wake-okay-shravaan` and `help`, run with numpy from `.npz` files that
  `pi/w0/export.py` writes and checks against the scikit-learn originals. No pickle is
  opened on the device.
- **The detector:** a crossing is followed to its peak (up to 240 ms), then 1 s refractory
  across every phrase of its kind, so two candidates on one utterance are one wake.
- **The ring:** 6 s of numbered frames. A wake sends from the end of the phrase, inferred
  from how train.py labels positives; the phrase itself does not leave. Help sends 2 s
  ending at its peak, which includes the phrase.
- **The device's own voice is not a wake:** wakes are dropped while the device is playing
  speech and for 0.5 s after (the playout laid end to end, as the server estimates it).
  Otherwise the companion saying "Shravan" would wake it, and with W-3a's attribution, a
  wake in its own voice would make the person a stranger mid-conversation. Help is never
  dropped.
- **The gate** (`gate.py`, pure and tested; the laptop client follows it in TypeScript):
  shut until a wake or help, then the server's `listen`/`sleep` are final.
- **Fail-open:** no extra, no models, or the wrong frame size: the device says why and
  streams all day. The engine crashing mid-run: `wake {trigger: "detector_down"}`, stream
  everything, and answer every `sleep` with another wake.
- **`--wake` in both clients.** The laptop runs `python -m pi_client.wake` as a child
  process, the way it runs ffmpeg: frames in on a framed stdin, events out as JSON lines, and
  frame numbers instead of audio coming back.

**The models, and what "provisional" means:** trained by `pi/w0/train.py` on synthetic
Bulbul speech only, 32 voices (Sarvam's credit ran out before the other 5): 784 wake clips
(401 "Hey Shravaan", 383 "Okay Shravaan"), 364 wake negatives, 131 help clips, 76 help
negatives. Each set trains against the other's positives as well, so "bachao" is not a wake
and "Hey Shravaan" is not help. No household background audio was used. Thresholds: 0.5 for
a wake, 0.3 for help, both defaults. Checked only on two voices it never trained on,
Windows' SAPI David and Zira (US English), never on a person:
  - **Wake:** "Hey Shravaan" scored 0.99 for both voices, and "Hey, Shravaan" with a pause
    0.70. A sentence about the month of Shravan peaked at 0.045. "What time is it?" and
    "Good morning…" stayed under 0.02.
  - **Help:** the weak head, with 131 clips. It scored 1.0 on "Help! Help me!", but it also
    fired on ordinary speech: 0.84 to 0.93 on one voice's "Hey Shravaan", 0.50 on "Hey,"
    alone, and 0.41 on "What time is it?", all over its 0.3.

  Each false help opens a short ASR window and sends what was said. **So the wake and help
  detectors are now arbitrated** (engine.py): a wake waits 320 ms for a help on the same
  words, and a help waits 1.6 s for a wake that follows it. A pair is one wake that keeps its
  verdict and sends from the help pre-roll, so the table still reads the words. That keeps a
  false help from costing a wake its verdict. It does not stop false helps. There is no
  false-wake-per-day or recall figure.

**Verified:** 
- **79 Pi tests** (`cd pi && python -m pytest`) cover the detector's arithmetic, the
  engine, the arbitration, the gate and the voiceprint file. Each W-2 and W-3b property was
  removed in turn (21 in all, with the server half below), and a test failed each time.
- **End to end on this laptop, 8 of 8 checks.** The real client, the child engine and the
  models replayed a SAPI track as the microphone into a capture server:
  - nothing was sent before the wake;
  - the sentence about Shravan did not wake it;
  - "Hey Shravaan" opened the stream, with the phrase included because the help head also
    fired;
  - nothing was sent between a sleep and the next wake;
  - "Help!" opened the stream with the phrase in it.
- **What it costs on this laptop** (an Intel Raptor Lake):
  - 2.7 ms of CPU per 80 ms frame for the features and three heads, which is 3.3% of a core;
  - 29 ms per verification;
  - 250 MB resident with the speaker model loaded.

  That is not a Pi 5 figure, and 250 MB is a real share of ADR 0011's budget.

**Not done, and not claimed:** the exit criterion above (neither the 24 h run nor ten of ten
Hindi help phrases across a room); CPU and memory on a Pi 5 (item 5, and ADR 0011's budget);
any real voice, room or microphone.

### W-3 — Enrolment, and verification on the wake phrase

**Scope:** spoken enrolment, re-enrolment and `forget_my_voice` · the verdict on `wake` · the
write gating in §8. Each new spoken line is a `MessageKey`, and each costs eleven
translations. That is this slice's real budget.

**Does not:** verify turn by turn.

Split in two, like W-1 and W-2. The server half needs neither a model nor a wake clip, so
it was built first.

#### W-3a — The server side of a verdict — **built** (2026-09-19)

**Demo:** `npm run device -w ai -- --mic="…" --push-to-talk --voice=nomatch`. Ask it to speak
slower, and it does, but the change isn't kept for the next conversation. Ask it to remember
something, and it says it can't this time. Say "bachao" and the family is emailed as always.
`--voice` is a stand-in, the way push-to-talk stands in for the wake word. Its verdicts are
labelled `model: "stand-in"`.

**Built:**
- **`wake.voice`,** `{ match, score, model }`, parsed at the server
  ([attribution.ts](../../ai/src/domain/attribution.ts)). Anything malformed is **no verdict**,
  never a non-match.
- **Each device wake attributes the listening that follows it:** `person`, `someone_else` or
  `unknown`. It goes back to `unknown` when the ASR sleeps. A reminder's own wake doesn't
  change it.
- **The §8 gating,** one of two ways per write:
  - **Tools whose whole effect is a write** stop, with `reason: "voice_not_matched"` for the
    model to narrate: `confirm_medication`, `log_vital`, `remember_this` and `forget_this`.
  - **The language and pace tools** still change the voice for the conversation, and the
    change isn't written down. `remembered` comes back false, and `set_preference` is
    refused.
- **Long-term memory:** a visitor's turns never reach the distiller, so they reach no fact,
  no episode summary and no mood signal. The episode itself is still closed.

**Verified:**
- 26 tests in `ai/test/attribution.test.ts`. Each of 14 properties was removed in turn, and a
  test failed each time.
- The real server with the live model: the verdict parsed off the socket, the pace changed
  for the conversation, and the write was declined. With a match, the write was attempted.

**`unknown` withholds nothing, and that is the gap to know about.** Every device today sends
no verdict. So does every answer to a reminder, because nobody says the wake phrase to
answer "time for your BP tablet", so there is no clip to check. That answer is the main way a
dose gets confirmed, and it is unverified until W-4. W-3 gates only what is said in a stretch
of listening that somebody woke with the phrase. Treating `unknown` as a non-match instead
would send every dose to the family.

**Not in §8's table, and so not gated:**
- setting or cancelling a medication reminder or a daily check-in;
- `add_appointment`;
- a check-in closed by a visitor saying anything.

Each is the owner's to decide (open question 6).

#### W-3b — On the device — **built on a provisional threshold** (2026-09-19)

Planned for after W-2 and W-0 item 6. Built after W-2, with item 6 skipped.

**Demo:** with `VOICE_ENROLMENT_ENABLED=true` on the server and the speaker model in
`pi/models/`: `npm run device -w ai -- --mic="…" --wake`, then "Hey Shravaan… meri awaaz
pehchaan lo". It says to repeat the wake phrase three times once it finishes speaking, and
says when it is done. Every later wake carries a real verdict. "Meri awaaz bhool jao" deletes
the file.

**Built:**
- **The model:** 3D-Speaker's CAM++ (`campplus_sv_zh_en_16k-common_advanced`, the export
  sherpa-onnx publishes), on onnxruntime with kaldi-native-fbank features, on the 1.5 s wake
  clip. Not sherpa-onnx itself, which would load a second onnxruntime into a process that
  openWakeWord already loads one into. Our embedding does not match sherpa-onnx's exactly
  (cosine 0.87 to 0.97 on three clips; cause not found; a strict xfail in
  `pi/tests/test_voice.py`).
- **The voiceprint:** the mean of three wake clips, in `~/.shravaan/voiceprint.npz`, mode 600,
  written atomically. It is replaced only when an enrolment completes. A print made by another
  model is ignored, not compared.
- **The verdict** on each wake: `{ match, score, model }`. It is `null` when nobody is
  enrolled. A check that crashes gives no verdict, never a non-match.
- **Spoken enrolment**, over the protocol: `enrol_my_voice` and `forget_my_voice` tools,
  offered only to a device whose hello says `voice_id`
  (`requires_device`, a new per-device gate beside entitlement). The device starts listening
  only when the reply giving the instructions has finished playing, and the ASR sleeps first:
  the takes are the wake phrase, which never leaves the device, and the companion reading the
  instructions must not be what it learns. A help phrase or the server opening the
  microphone ends an enrolment. A visitor (`someone_else`) cannot enrol; anyone can forget.
- **The copy:** two lines, `voice.enrolled` and `voice.enrol_failed`, all eleven `draft`,
  Hindi and English included. The instructions are the model's, narrated from the tool
  result, because they carry the phrase and the count.
- **Consent is a switch, and it is off:** `VOICE_ENROLMENT_ENABLED=false` by default. Open
  question 3 is not answered by this; a deployment answers it before turning this on.

**The threshold: 0.30, from synthetic voices.** It was measured with `pi/w0/voice_eval.py` on 22 synthetic
Bulbul voices, each enrolled from three wake clips (450 genuine and 10,836 impostor trials).
At 0.30:
  - it rejects 0.2% of a voice's own wakes;
  - it accepts 30% of other voices;
  - the equal error rate is 5.8%, at 0.415.

**As built, this is weak attribution: a visitor saying the phrase is taken for the person
about one time in three.** That is the operating point §8 asks for (a very low false-reject
rate), and this is the false-accept rate that comes with it, reported rather than chosen.
Bulbul voices are not people. A real person with a cold is harder than a synthesis engine
at another pace, and measuring it on the household is still W-0 item 6.

**Verified:** 
- **15 server tests** (`ai/test/voice-id.test.ts`), which check that:
  - the tools are offered only to a verifying device, on a wake-gated session, where
    enrolment is configured;
  - the device is asked only after the instructions have played, and after the ASR has
    slept;
  - the result is spoken, and the microphone is opened again;
  - a failure the person caused is not apologised for;
  - a visitor is refused, anyone can make it forget, and forgetting clears "enrolled".

  Each property was removed in turn, and a test failed each time.
- **The server survives the new messages.** `hello.voice_id`, `voice_enrolment` and
  `voice_forgotten`, malformed or unasked-for, are routed without it falling over
  (`backend/test/server.test.ts`).
- **End to end, 8 of 8 checks,** with the real client and the real CAM++:
  - three takes, then done, with no audio leaving the device;
  - the enrolled voice matched (0.97);
  - another voice did not (0.19);
  - forget deleted the file.
- **Not run against the live server and model.** Sarvam's credit ran out during this work,
  so the spoken enrolment conversation (the model calling `enrol_my_voice` and narrating
  the instructions) has only been run with a scripted model.

### W-4 — Turn-by-turn verification · **gated on evidence that the hand-over happens**

Per-utterance, text-independent embeddings. If this needs alignment with turn boundaries,
which only the server has, it runs as a Python sidecar on the same host behind the existing
`HttpFetch` seam, like `elderguard-backend`. It is not `onnxruntime-node` inside a package
that has no build step.

## Why not the alternatives

**Starting the device client when the wake word fires.** This was the first picture: hear
the wake word, then run `npm run device`. Every wake would pay for process start, a
WebSocket, `hello` and an ASR connect before hearing a word. Between wakes there would be no
session, and so no reminders. The persistent connection with a gate gives the same result on
the wire, which is that nothing is sent before the wake, without either cost.

**Gating the session, as 01 §4 drew it.** The same reminder failure, without the start-up
cost.

**Streaming whenever the local VAD hears speech, with the wake word deciding only whether
the companion replies.** This keeps "help" working by construction: every word reaches the
reviewed table, with no new model in the path. It was the first recommendation, and it is
rejected by the owner's first decision, because all household speech would still go to
Sarvam. **It is the fallback if W-2 cannot meet its help criterion.** Taking it would reverse
"nothing leaves the house", and that is the owner's decision to make, not an engineer's.

**Letting a help detection raise the alarm itself.** The Pi already has a path for this, the
MQTT SOS event. But Hindi serials shout "bachao" all evening, and a detector tuned to miss
nothing would email the family through every episode. The table decides.

**Speaker verification in Node.** `onnxruntime-node` is a native binary in a package whose
defining constraint is that it has no build step. It is also unnecessary: the device already
has the clip.

**Picovoice Porcupine.** It is accurate, but its licensing is per user, which is a problem
for a fleet, and its support for custom Indic keywords is thin.

## Consequences

- **What families are told at setup:** nothing is sent until the device is spoken to, with
  two exceptions, both deliberate: a help phrase, and a detector failure.
- **The TTS socket stays open all day, on a wake-gated device too,** kept alive the way it
  already is ([sarvam-tts.ts](../../ai/src/providers/sarvam-tts.ts) pings inside Bulbul's
  idle close). A reminder needs a voice ready. The ASR is the socket that sleeps.
- **The protocol list at the top of `backend/src/server.ts` is now complete**, and it is the
  one to trust. The one in `ai/scripts/device-client.ts` points to it.
- **A tool that writes has one more reason to decline** (W-3a): `voice_not_matched`, returned
  as data. A new tool that writes something about the person must ask `ctx.host.speaker()`,
  or its write is not gated. Nothing enforces that, so it is a review item. The long-term
  memory path is the exception: the session gates it where it writes, so no call site can
  miss it.
- **Documents that change when W-2 lands:** the 01 §2 diagram and §3.1 (the wake word no
  longer gates the session) · 01 §4 (`Idle → Listening` is session open) · 01 §8 (attribution
  is not diarization) · a note on ADR 0007 · the ADR 0011 memory budget · CLAUDE.md's list of
  surprises. **Done with W-2:** CLAUDE.md and pi/README.md. **Not yet:** 01 and ADR 0007,
  which should change when the models are measured and W-2 is accepted rather than
  provisional, and ADR 0011's budget, which needs a Pi 5 to measure on.
- **A tool can need a device feature** (`requires_device`), beside an entitlement. The first
  is `voice_id`. A model is never offered a tool the device on the table cannot run.

## Open questions

1. **The phrase.** The candidates are named: "Hey Shravaan" and "Okay Shravaan". W-0 measures
   them, and the owner chooses one or both.
2. **Does the microphone stay open after an alarm?** Today a woken device sleeps once the
   acknowledgement has played, the utterance deadline (8 s) has passed and the quiet time
   (10 s) has run. The proposal is that it stays open until the alarm is resolved or some
   minutes have passed. Somebody who has just called for help may keep talking, and should not
   have to wake the device to do it.
3. **Who may enrol a voice,** and what consent looks like when the person has dementia. The
   same question as a caregiver editing preferences
   ([08 §1](../08-follow-ups.md#1-product-decisions-nobody-has-made)). **Still open.** W-3b
   ships with enrolment switched off (`VOICE_ENROLMENT_ENABLED`) so that answering it comes
   before turning it on. As built, the person asks by voice, a visitor's voice is refused,
   and anyone can make it forget.
4. **Does verification gate reading, as well as writing?** A visitor asking "what did she tell
   you about her son" is served by `recall` today. Gating that is a privacy protection with a
   real cost: the person with a cold asks and is not answered.
5. **Fail-open on a detector crash,** so that "help" wins over "nothing leaves the house".
   Proposed here, and reversible if the owner decides the other way.
6. **The writes §8 does not name.** W-3a gates exactly the table.
   - **Setting a medication reminder, a daily check-in or an appointment:** a visitor doing it
     for the person is often a caregiver being helpful.
   - **Cancelling one:** a visitor doing it switches a safety net off, the same harm §8 gives
     as its reason for gating `confirm_medication`.
   - **A check-in:** it is closed by anyone saying anything, so a visitor's "she's fine"
     closes it.

   §8's reading of attribution argues for gating the cancellations and leaving the rest. That
   is a proposal, not a decision.
7. **A relative reading out the person's numbers.** §8 withholds `log_vital` on a non-match.
   So "her BP is 150 over 90", said by a daughter, is not stored. That is the rule as written,
   and it may not be the one wanted. The alternative is to store it and mark who said it. That
   needs a field the safety service does not have.

## Candidates

Licences are as published. None has been run on a Pi 5 by us. Following ADR 0011's rule,
anything marked *check* has not been read in full and must be before anything ships.

| Role | Candidate | Licence | Note |
|---|---|---|---|
| Wake word | [openWakeWord](https://github.com/dscripka/openWakeWord) | Apache 2.0 · *check* the bundled speech-embedding model | Custom phrases trained from synthetic speech. Indic clips can come from Bulbul, through the same pipeline as `render:holding` |
| Wake word | [microWakeWord](https://github.com/kahrendt/microWakeWord) | MIT · *check* | Smallest and cheapest to run. Least headroom |
| Verification | [WeSpeaker](https://github.com/wenet-e2e/wespeaker) / [3D-Speaker](https://github.com/modelscope/3D-Speaker) CAM++ | Apache 2.0 · *check* | ONNX, efficient on CPU. Starting point |
| Verification | [SpeechBrain ECAPA-TDNN](https://huggingface.co/speechbrain/spkrec-ecapa-voxceleb) | Apache 2.0 · *check* | Well-understood baseline, trained on VoxCeleb: celebrity English, not an elderly speaker in a kitchen |
