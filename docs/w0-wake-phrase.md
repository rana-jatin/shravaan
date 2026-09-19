# W-0 — Which wake phrase: "Hey Shravaan" or "Okay Shravaan"?

**Status:** candidates named by the owner and tooling built, 2026-09-19 · no recordings yet ·
**skipped for now, at the owner's request (2026-09-19): W-2 was built on synthetic data alone** ·
**Findings:** at the end, once there are any.

Item 1 of [ADR 0015](adr/0015-wake-word-and-speaker-verification.md)'s W-0. The owner named two
candidates. This measures each one, and both together in case both stay switched on. It does
not choose: the owner does, on the numbers below.

> **W-2 did not wait for this.** The detector (`pi/pi_client/wake/`) runs today with BOTH
> phrases on, heads trained on synthetic Bulbul speech only, and openWakeWord's customary
> threshold of 0.5. Nothing below has been measured, so its false-wake rate in a real
> household, and its detection rate for a real person across a room, are unknown. This
> protocol is still how to find out, and nothing in it changed: record, then
> `pi/w0/train.py`, `pi/w0/evaluate.py --set wake`, and `pi/w0/export.py` to put the result
> on the device. Item 6, the speaker check, has its own tool: `pi/w0/voice_eval.py`.

The recordings share a sitting, a folder and most of their commands with
[w0-help-detection.md](w0-help-detection.md). Read that first.

---

## What can go wrong

- **A missed wake.** The person says it and nothing happens. They say it louder, then give up.
- **A false wake.** The companion answers the television. It breaks nothing, because the
  emergency table still decides every alarm, but it is how a device gets unplugged.

**Both candidates share the same risk.**
- **"Okay" and "hey"** are everywhere in Hinglish.
- **"Shravan"** is many things besides the device's name:
  - a month, also called Sawan;
  - a Monday fast;
  - Shravan Kumar, a story every child knows;
  - a name (Shravani);
  - a word the companion itself says when asked about the panchang.

That is what the near misses and the household audio are for.

## What it reports

For each candidate, at the lowest threshold that keeps false wakes within budget, it reports:
- **how many of its clips it caught,** per position;
- **how many near misses woke it.** These are real people reading "Shravan ka mahina…",
  "Okay, theek hai…", "Hey Bhagwan…", "Okay Google…" and the others in `W0_WAKE_CONFUSABLES`
  ([w0-phrases.ts](../ai/scripts/w0-phrases.ts));
- **false wakes per 24 h** on the household audio, **with the 95% upper bound** beside it.

Then it reports both candidates switched on together.

The budget defaults to one false wake a day. That is a proposal, and it is the owner's to set,
with `--max-fa-per-day`.

**The hours decide what the false-wake number can say.** No false wakes in two hours is
consistent with up to 36 a day. To show "at most one a day" takes about three days of
household audio with none in it. The recorder splits long recordings into hourly files, so
leave it running overnight.

---

## What to record

### People: in the same sitting as the help phrases

Use the same people, the same positions and the same consent as
[w0-help-detection.md](w0-help-detection.md#what-to-record). Straight after each help
recording, at the same position:

```bash
npm run w0:record -w ai -- --set=wake --speaker=s1 --position=1m --mic="<name>"
```

- **12 clips, about three minutes:** each candidate three times, then the six near misses once
  each.
- **Say the candidates the way you would to the device,** in an ordinary voice. There is no
  need to shout.
- **A second sitting on another day, if you can.** `--takes=6` records takes 4–6 and skips
  what is already on disk. The same voice on a different day, tired or with a cold, is what
  speaker verification (W-0 item 6) will be measured on later. Recording it now saves asking the
  same people back.

### The household: what must not wake it

This is the same `background/` as the help set, and both detectors are scored on it. For the
wake phrase, `test` should also include (ADR 0015, W-0 item 1):

- **the radio, for about four hours;**
- **the television in the evening;**
- **people talking about the month of Shravan,** or telling the Shravan Kumar story, if you can
  arrange it;
- **the companion's own voice.** During a recording, ask it about the panchang ("Shravan maas
  kab hai?") on laptop speakers.

To record a whole day unattended:

```bash
npm run w0:record -w ai -- --background=day1 --split=test --minutes=1440 --mic="<name>"
```

That makes 24 hourly files, about 2.7 GB. `train` stays as it is for the help set: at least
an hour, on other days and other programmes.

---

## What to run

The setup and the household recordings are shared with the help set. After those:

```bash
npm run w0:render -w ai -- --set=wake --speakers=<every Bulbul voice>
.venv\Scripts\python pi\w0\train.py --data w0-data --set wake
.venv\Scripts\python pi\w0\evaluate.py --data w0-data --set wake
```

- **One detector per candidate,** so the two can be compared on the same recordings. Neither is
  trained against the other. They share every negative: the household hours, the help set's
  everyday sentences and the wake set's near misses.
- **Accents:** `--langs=hi-IN,en-IN` is the default. Add `ta-IN`, `bn-IN` and so on for
  households that speak those languages.
- **Listen before training.** Bulbul was given "Shravaan" in Latin letters. If it does not say
  it the way the family will, add a Devanagari spelling to `W0_WAKE_PHRASES` in
  [w0-phrases.ts](../ai/scripts/w0-phrases.ts) and render again.
- **Cost:** about 1,100 characters a voice (36 short positives and 17 negatives), so about ₹3 a
  voice at ₹30 per 10k characters.

---

## How the tooling was checked (2026-09-19)

These checks prove the tools, and nothing about the answer:

- **Evaluator.** openWakeWord's own "hey jarvis" stood in for a candidate:
  - 12 of 12 clips caught;
  - of 14 near misses, the 2 planted traps woke it, and nothing else did;
  - on 0.04 h of household audio, the upper bound came out at 1,939 false wakes a day. That is
    the reason to print it.
- **Training through scoring, on both candidates,** with Windows' voices:
  - it runs end to end, and "both switched on" counts the union of the two lists;
  - the toy detector was trained on one voice, and it woke on that voice saying "Hey
    Bhagwan", "Okay, theek hai" and "Sawan". That is the failure this measurement exists to
    find, shown on the weakest possible model.
- **Recorder.** Tested with a generated tone in place of the microphone:
  - 12 clips a sitting;
  - `--takes=6` recorded only takes 4–6;
  - 61 minutes became a 60-minute file and a 1-minute file.
- **Renderer,** against a fake Bulbul on localhost:
  - 36 positives in two accents and 17 negatives for each voice;
  - a refused voice was skipped after one request;
  - a second run rendered nothing.

**Not checked:** Bulbul saying "Shravaan", any Hindi speaker, any real room.

---

## Findings

*None yet.* When there are, record:
- the summary table `evaluate.py --set wake` prints;
- the hours of household audio, and what was in them;
- the microphone;
- the number and ages of the speakers.

**Then the decision:** which phrase, or both.
