# W-0 — Can the device hear "help" without the wake phrase?

**Status:** tooling built and checked, 2026-09-19 · no recordings yet · **Findings:** at the
end, once there are any.

The first measurement in [ADR 0015](adr/0015-wake-word-and-speaker-verification.md)'s W-0,
and the one the rest of the plan stands on. The owner decided that nothing reaches Sarvam
before the wake word, **and** that spoken "help" keeps working without it. Both can be true
only if a small detector on the device hears "bachao" about as well as today's always-on path
does. If it cannot, the plan falls back to sending everything the microphone hears as speech.
That reverses the first decision, and it is the owner's call to make.

This document covers that one question. The wake phrase itself, Sarvam's connect time, how
long people take to answer, CPU on a Pi and speaker verification are W-0's other
measurements, and they come after it.

---

## The question, and the rule that answers it

**Today's path** is the device sending everything, the ASR transcribing it, and the reviewed
table in [emergency-intent.ts](../ai/src/copy/emergency-intent.ts) matching it. The
**baseline** is the share of recorded calls for help that path catches, per language and
position.

**The candidate** is a small head on openWakeWord's frozen speech-embedding features. That is
the same shape W-2 would run on the device. It is trained only on synthetic Bulbul speech,
made to sound far away, and it is **scored only on real people**.

**It passes if it catches at least as many as today in every `language · position` group,** at
no more than one false wake an hour. Every group, because an average hides the floor, and the
floor (somebody in the next room) is the case the whole requirement is about. A false wake
opens the stream for about ten seconds of household audio and nothing else, since the table
still decides whether anyone is alerted. So the false-wake budget is about privacy and ASR
cost, not safety.

**Reading small numbers.** A group of about 36 clips moves three points per clip. If a group
comes out one clip below today, record more takes for that group before deciding. Don't
round a one-clip gap into a pass or a fail.

---

## What to record

Everything lands in `w0-data/` at the repo root, which git ignores. Mic names:
`npm run device -w ai -- --list-devices`.

### Calls for help: the test set

- **At least four people, two or more over sixty.** The product's users do not speak like the
  people who build it. Both men and women.
- **Everyone who records agrees to it**, knowing the files stay on this machine and are
  deleted after W-0.
- **Four positions:**

  | Position | Where |
  |---|---|
  | `1m` | At the table with the device |
  | `3m` | Across the room |
  | `floor` | **Sitting** on the floor 2–3 m away, facing away from the device. Nobody elderly lies down for this |
  | `next-room` | The next room, door open |

- **Say it the way you would.** Loud is fine; shaky is better. Six phrases: *Bachao!*, *Madad
  karo!*, *Koi hai?*, *Help!*, *Help me!*, *Somebody help!* They are listed in
  [w0-phrases.ts](../ai/scripts/w0-phrases.ts), and every one of them is checked against the
  reviewed table on each run.
- **The microphone the device will use,** if you have it: the USB array
  [ADR 0011](adr/0011-offline-on-a-pi-5.md) names. Otherwise the laptop's, and write down which.
  The microphone changes the result.

```bash
npm run w0:record -w ai -- --speaker=s1 --position=1m --mic="<name>"
npm run w0:record -w ai -- --speaker=s1 --position=3m --mic="<name>"
npm run w0:record -w ai -- --speaker=s1 --position=floor --mic="<name>"
npm run w0:record -w ai -- --speaker=s1 --position=next-room --mic="<name>"
```

That is 6 phrases × 3 takes × 4 positions = 72 clips, about fifteen minutes a person. Enter
records a 3-second clip, `r` redoes the last one, and `q` stops. A clip already on disk is
skipped, so a session can be resumed. Use speaker ids, not names, and keep a private note of
who is who.

**Record the wake phrase candidates in the same sitting,** at each position, straight after
the help phrases: `--set=wake` on the same command, about three more minutes. See
[w0-wake-phrase.md](w0-wake-phrase.md). It saves asking the same people back.

### Household sound: what must not wake it

- **`test`, at least two hours:** evening television (a serial, the news), the radio, bhajans,
  ordinary conversation, and the companion itself talking if you can. **Nobody calls for help
  in it.** If somebody does, delete that file: a real call in the background would count as a
  false wake.
- **`train`, at least one hour, on different days and different programmes** from `test`. A
  detector trained on this evening's serial and tested on it has learned the serial.

```bash
npm run w0:record -w ai -- --background=tv-evening --split=test --minutes=60 --mic="<name>"
npm run w0:record -w ai -- --background=radio-morning --split=test --minutes=60 --mic="<name>"
npm run w0:record -w ai -- --background=kitchen-talk --split=train --minutes=60 --mic="<name>"
```

Ctrl+C stops early and still leaves a playable file.

---

## What to run, in order

**0. Once.** ffmpeg on PATH (the device client needs it anyway), then the Python side:

```bash
python -m venv .venv
.venv\Scripts\python -m pip install -e "pi[fall,test]" -r pi\w0\requirements.txt
```

This is the same `.venv` that [pi/README.md](../pi/README.md) installs the device client into,
so the two are installed together. They share a scikit-learn pin: the fall detector's model
and every W-0 model are saved in a format tied to one version. Check the result with
`.venv\Scripts\python -m pip check`, and with `cd pi && ..\.venv\Scripts\python -m pytest`.

The first run downloads openWakeWord's two feature models from its GitHub releases. That is
the only network call on the Python side.

**1. Record**, as above.

**2. Today's path.** This needs `SARVAM_API_KEY`, and **nobody is alerted**: the table is
called directly, with no session and no email.

```bash
npm run w0:baseline -w ai                        # the help clips
npm run w0:baseline -w ai -- --set=background    # optional: today's false alarms, real time
```

**3. Training audio from Bulbul.** List every bulbul:v3 voice your account has. The number of
voices is the biggest lever on how well the detector generalises. A voice the API refuses is
reported once and skipped. Listen to a few clips before training on them.

```bash
npm run w0:render -w ai -- --speakers=shubh,<voice>,<voice>,<voice>
```

**4. Train**, and **5. score against today:**

```bash
.venv\Scripts\python pi\w0\train.py --data w0-data
.venv\Scripts\python pi\w0\evaluate.py --data w0-data
```

The evaluator prints recall and false wakes per hour across thresholds. It picks the lowest
threshold at which false wakes stay within budget from there upward, and sets each group
beside the baseline with a verdict. Every run writes a report to `w0-data/reports/`.

---

## Cost

| Step | Time | Cost |
|---|---|---|
| Baseline, help clips | ~9 s of ASR a clip; 300 clips ≈ 45 min | ≈ ₹23 at ₹30/hour ([00](00-provider-research.md)) |
| Baseline, background | Real time: 2 h ≈ 2 h | ≈ ₹60 |
| Bulbul training audio | ~1,200 characters a voice at three paces | ≈ ₹4 a voice at ₹30 per 10k characters |

---

## Privacy

These are people's voices, recorded in their homes. `w0-data/` is ignored by git, and nothing
in W-0 uploads it, **except the baseline**, which streams the help clips (and, if asked, the
background test files) to Sarvam's ASR in India. That is what the device does today with
everything it hears. Delete `w0-data/` once the findings below are written.

---

## How the tooling was checked (2026-09-19)

Checked without a key, a room or a word of Hindi, so it proves the tools and nothing about
the answer:

- **Recorder:** a test tone in place of a microphone gave 16 kHz mono clips with the 300 ms
  pre-roll. `r` re-recorded the previous clip. A missing microphone stopped with the
  device-list hint instead of prompting somebody to speak into nothing.
- **Baseline and renderer**, against a fake Sarvam on localhost:
  - the expected alarms and misses, from the real table;
  - one socket per clip, streamed at wall-clock pace;
  - Devanagari sent for Hindi, and clips resampled to 16 kHz;
  - a refused voice skipped after one request, and a second run that renders nothing.
- **Evaluator, on Windows' English voices:**
  - openWakeWord's own "hey jarvis", near and far: **12/12 caught, no false wakes** on reading.
  - A detector trained on one voice and a minute of background: **correctly failed**, with no
    threshold within budget. The lesson for the real run is negatives. Record the household
    hours, and render every Bulbul voice there is.
- **A bug found in the evaluator and fixed before it counted anything:** it measured a false
  wake's hold time from the *last* crossing, so a detector that fires without pause counted
  as one wake and looked best at its worst threshold. The hold time is now measured from the
  wake itself, as on the device.

**Not checked:** anything in Hindi, anything against live Sarvam, any real room.

---

## Findings

*None yet.* When there are:

| Group | Today | Detector | |
|---|---|---|---|
| hi-IN · 1m | | | |
| hi-IN · 3m | | | |
| hi-IN · floor | | | |
| hi-IN · next-room | | | |
| en-IN · … | | | |

With the false wakes per hour at the chosen threshold, the microphone used, the number and
ages of the speakers, and the hours of household sound. **Then the decision:** W-2 as planned,
or the fallback.
