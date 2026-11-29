# Shravaan — Report Notes (focused): SisFall model · ESP32 · Backend · Mobile · ai · safety

Scope of this file: `SisFall_model/`, `esp32/`, `backend/`, `mobile/` (§§3–8), plus `ai/` (§11) and `safety/` (§12). `pi/` and `protocol/` appear only where those depend on them.

Tags: **[measured]** measured in this repo · **[design]** a decision · **[not built]** described in the code as possible but not implemented · **[not validated]** not tested on hardware or real people.

> **Citations in §13 are from memory, with no live lookup. Verify each before submitting.**

---

## 1. Motivation (short)

| Pressure | Grounding |
|---|---|
| Falls are a leading cause of injury death in the 60+ group; a long time on the floor worsens outcomes | WHO *Global Report on Falls Prevention in Older Age* (2007); Wild et al., BMJ 1981; Tinetti et al., JAMA 1993 |
| Older adults often live apart from family | UNFPA *India Ageing Report 2023* (verify figures) |
| Wearable fall detectors alert family but cannot ask "are you okay?"; voice companions can ask but cannot sense a fall | Gap this project fills: sense, ask, then tell family |
| Fall detectors tuned in a lab cry wolf in real life, and alarm fatigue makes people ignore or remove them | Bagalà et al., PLoS ONE 2012; Sendelbach & Funk, 2013 |

**The idea in one line:** a worn ESP32 streams motion → a model flags a possible fall → the device **asks the person first** → only if there is no answer does **family get told**. The threshold can be adjusted on that person's own wear, but only upward and only with their consent.

---

## 2. How the four parts fit

```mermaid
flowchart LR
  subgraph W["ESP32-S3 (worn)"]
    IMU[MPU-6050 200 Hz] --> M[motion batches 0.25 s]
    PPG[2x MAX30102 + temp] --> T[telemetry every 2 s]
    MIC[I2S mic] --> V[PCM 16 kHz]
    SPK[I2S amp / speaker]
  end
  M & T & V -- "wss /device" --> BE
  subgraph BE["backend (Node)"]
    GW[device gateway + DeviceAuth]
    FALLCAP[fall capability]
    SENS[sensors capability<br/>24 h buffer]
    ALERT[device-alerts + escalation ladder]
    ROUTES["/api/cap/* routes"]
    MAIL[email notifier]
  end
  FALLCAP -- "HTTP motion stream" --> SVC
  subgraph SVC["Fall service (SisFall_model + pi_client.fall.serve)"]
    DET[streaming detector] --> EXPL[explainer]
    DET --> CAL[calibration rounds]
  end
  SVC -- "fall / reasons / calibration state" --> FALLCAP
  FALLCAP --> ALERT
  ALERT -- "ask via TTS" --> SPK
  ALERT --> MAIL --> FAM[Family inbox]
  ROUTES <-- "poll, HTTP" --> MOB
  subgraph MOB["mobile (React + Vite)"]
    HEALTH[Health tab] --- FALLUI[Fall card, moments, recalibrate card, banner]
    VOICE[Voice tab, tap-to-talk]
    CHAT[Chat tab]
  end
```

Why the model runs in a separate process: the ESP32 cannot run it, and `backend/` is Node. The service imports the **same** preprocessing as training, so there is exactly one implementation of the feature pipeline.

---

## 3. SisFall_model

### 3.1 Dataset and the audit findings that shaped the code

SisFall (Sucerquia et al., 2017): **38 subjects** (SA01–23 young adults, SE01–15 elderly), **4,505 trials** (1,798 falls, 2,707 ADL), **200 Hz**, 14.5 h of ADL. A full audit of the files produced nine constraints, which the code enforces (`TRAIN_PROMPT.md`):

| Finding | Consequence in the code |
|---|---|
| 5 files named `…SE15…` sit in `SA15/` | Subject comes from the **folder**, never the filename |
| Second accelerometer (MMA8451Q, ±8 g) saturates in **23.3 %** of falls vs **0.5 %** of ADL | Dropped: class-correlated clipping is a shortcut. Only ADXL345 + ITG3200 (6 channels) are used |
| Every fall trial ends lying down, every ADL trial ends upright; tilt over the last 2 s separates them at AUC 0.99989 | **Never train or score on whole files**; post-impact lying windows are labelled **negative** |
| 200 Hz carries almost no signal above ~20 Hz (sensor noise) | **Decimate to 50 Hz**, zero-phase FIR |
| Resting gyro bias splits subjects into 3 hardware clusters, and 6 numbers identify the subject at 69.6 % (chance 2.6 %) | **No random split.** Subject-wise CV plus a device-block holdout |
| All 75 elderly fall trials are one subject (SE06) | Never claim "elderly fall performance"; the elderly cohort supports false-alarm claims only |
| Sensors are not factory-calibrated (resting \|a\| 0.91–1.09 g) | Orientation- and magnitude-robust features |

### 3.2 Pipeline

```mermaid
flowchart LR
  A["200 Hz, 6 channels<br/>(ADXL x,y,z + gyro x,y,z)"] --> B["zero-phase FIR<br/>decimate to 50 Hz"]
  B --> C["2 s windows (100 samples)<br/>train stride 0.25 s, eval 0.5 s"]
  C --> D["label per window:<br/>+-0.5 s of impact = fall<br/>+-1.75 s guard = dropped<br/>post-impact lying = negative"]
  C --> E["41 features<br/>impact, free-fall, order, rotation, tilt, movement"]
  D & E --> F["HistGradientBoosting<br/>(scikit-learn)"]
  F --> G["probability per window"]
  G --> H["threshold vs. FA/h<br/>on ADL (sweep)"]
  H --> I["fall_detector_v1.joblib<br/>+ threshold_sweep.csv + metrics.json"]
```

- **Windows are 2 s** at 50 Hz = 100 samples; **41 features** (`FEATURE_NAMES` in `preprocess.py`) grouped into impact, free-fall (< 0.6 g), impact (> 2.0 g), order of the two, rotation, tilt versus gravity, and overall movement.
- **Event merging:** consecutive firing windows are merged into **one event** (`merge_events`), so counting false alarms per hour counts events, not windows.
- **Model:** `HistGradientBoostingClassifier`, six hyper-parameter candidates in `PARAM_GRID`, chosen by subject-wise 5-fold CV. Selected: 200 iterations, lr 0.1, 31 leaves, no L2.
- **Threshold choice:** the highest-sensitivity point with **≤ 1.0 false alarm per hour** of ADL (`TARGET_FA_PER_HOUR`). The full table is saved as `threshold_sweep.csv`, and that file is what makes later adaptation safe (§5).
- **Hard everyday activities** (`HARD_ADL`: D03, D04, D06, D11, D14, D18, D19, such as sitting down hard or jumping) are reported separately, because those are the ones that cause false alarms.

### 3.3 Results [measured]

| Evaluation | Trial sensitivity | False alarms / h | Notes |
|---|---|---|---|
| Subject-wise 5-fold CV, threshold 0.96 | **98.9 %** (1,778 of 1,798) | **0.96** | ROC-AUC 0.9997, PR-AUC 0.9937 |
| Device-block holdout (train SA01–13 + SE01–06; test the rest) | **99.5 %** (744 of 748) | **1.13** | Tests hardware-cluster leakage |
| Adult-trained model on elderly ADL | n/a | **≈ 3.0** | Elderly move differently; the adult-trained model false-alarms about 3× more |

How to describe these honestly:
- **No whole-file accuracy is reported** (it would measure the recording protocol).
- Numbers come from SisFall's lab waist-worn sensor, **not** from this ESP32 or real-world falls **[not validated]**.
- The elderly false-alarm rate (≈ 3/h) is the reason the adaptation in §5 exists.

### 3.4 Scaling the live signal to the model's world

The model only understands SisFall's units and axes. The ESP32 firmware and the service convert:

| Step | Where | Detail |
|---|---|---|
| Sensor range | `esp32/…ino` | MPU-6050 at **±16 g** (2048 LSB/g) and **±2000 °/s** (16.4 LSB/°/s), **200 Hz** FIFO: SisFall's own ranges |
| Wire form | protocol `motion` | The chip's **raw FIFO bytes**, base64, 12 bytes per frame (ax ay az gx gy gz, 2 bytes each), batch every **250 ms**, with `seq` and `hz` |
| Decode | service | `decode_fifo` into g and °/s |
| Axis map | service | Gravity must rest on **−y** (SisFall). The service logs `resting gravity` ~1 s into a stream and says `ok: true/false`; `--axis-map` fixes a differently mounted board |
| Decimate + window | service | Imported from `preprocess.py` (no copy) |
| Streaming edge problem | `detector.py` | The zero-phase filter reads both sides of a sample; a window ending "now" would run off the data. So each window is scored only after a **margin** of later samples arrives (about 0.5 s latency) |
| Gap handling | service | A hole in `seq` **restarts** the detector; it never scores a window across a gap |
| Parity | Pi tests | The live detector's windows equal `predict.py`'s on the same signal (parity test) |

### 3.5 Explanation of a fall (no probability leaves the service)

`reasons.py` asks a counterfactual: if this part of the window looked like everyday movement, would it still fire? Six parts (impact, free fall, their order, rotation, tilt, overall movement) are each replaced by SisFall's **everyday median** (`everyday_reference.json`, built by `reference.py`), and the window is scored again. Output per part: **needed / counted / barely / against**, as order and coarse effect only, never a size. Cost: 7 predictions per fall.
Chosen over tree attribution (Saabas) because the latter credited tilt twice as much as any other part, since tilt is the first split in 41 of 200 trees **[measured]**.
Limits: parts are not independent, so the explanation is "what the detector leaned on", not "what caused it".

---

## 4. How a fall becomes a family alert

### 4.1 Detection to alert

```mermaid
sequenceDiagram
  participant E as ESP32
  participant B as Backend
  participant S as Fall service
  participant P as Person (voice)
  participant F as Family (email)
  participant M as Phone app
  E->>B: motion batches (200 Hz, raw FIFO)
  B->>S: ordered stream per connection
  S-->>B: fall event (time, why, no probability)
  B->>B: fall capability stores it (10 newest, 8 s before)
  B->>B: device-alerts opens vitals ladder AT ONCE
  B->>P: stage 1 'reminded': "are you all right?" (fall-specific copy)
  alt person answers
    P-->>B: any reply, conversation moved on
    B->>B: acknowledged, ladder closes
  else no answer
    B->>P: stage 2 'nudged': asks again (+2 min)
    B->>F: stage 3 'notify': email to EMERGENCY_CONTACTS (+3 min after)
    B->>B: abandon at 30 min
  end
  M->>B: GET /api/cap/device_alerts/open (banner)
  M->>B: GET /api/cap/fall/status, /fall/moments
```

Requires `DEVICE_ALERTS_ENABLED=true` (which itself requires `DEVICE_SENSORS_ENABLED`), plus `FALL_DETECTOR_URL`. **[not validated on hardware]** (ADR 0018).

### 4.2 The ladder

| Stage | Trigger | Action | Default timing |
|---|---|---|---|
| pending | fall detected | Open, one record per episode | immediate |
| reminded | session reachable | Device speaks the fall question | at once |
| nudged | no answer | Asks again | `VITALS_NUDGE_MINUTES` = 2 |
| notify | still no answer | Email contacts | `VITALS_ESCALATE_MINUTES` = 3 (the ADR reads it as "a further 3" minutes) |
| abandoned | too old to act on | Stop | `VITALS_ABANDON_MINUTES` = 30 |
| acknowledged | person answers | Close | any time |

Rules **[design]**:
- **Only climbs.** There is no path down, so it cannot loop.
- **Not reaching the person is more urgent than reaching them and getting no answer.** If the device could never speak (no session), the ladder skips straight to notify.
- **"Answered" means the conversation moved on** since the question (`answeredSinceAsked`), not a keyword. "Theek hoon", "kaun hai" and a complaint about the strap all count.
- **One ladder per kind per person.** While one is open, no second opens. After one opens, **15 min** cooldown (`DEVICE_ALERT_COOLDOWN_MINUTES`).
- **Idempotent id** (`scheduleId@dueAt`): a retry or restart lands on one record.
- An open ladder is lost on restart unless Redis holds the escalation store.

### 4.3 What the family receives

- **Channel:** email only, today. SMTP (relay in India) or a mail web API. **Every configured channel is tried**; two attempts each; the notifier never throws into the speech path.
- **Recipients:** `EMERGENCY_CONTACTS` (name + email list).
- **Urgency is deliberately `reminder`, not `emergency`**, even for a fall. Consumer fall detection is wrong often enough that waking a phone at 3 a.m. would teach recipients to mute it.
- **Subject:** "Possible fall, no reply".
- **Body (fixed template):** when it was observed (local time zone) · "Their device reported a possible fall" · whether the device **asked and got no reply**, or **could not reach them at all** · attempts made · "**This is not a diagnosis… Fall detection is often wrong, and a dropped device looks the same.**" · "A phone call would tell you more than this message can."
- **For a vitals alert** the email also lists the readings that left range (`heart rate: 195 (above 180)`). The person is never told the number aloud.
- A fall email carries **no probability and no severity**.
- **No push notification.** The phone's banner shows only while the app is open; email is what reaches someone not looking.
- Copy status: **English and Hindi are reviewed**; the other nine languages are drafts **[not validated]**.

### 4.4 Separate voice path

Unambiguous spoken phrases ("I have fallen", "bachao") are matched **locally, first, before any network call or LLM** and trigger the contact email directly. A tool, `raise_alarm`, covers what the phrase table cannot. This path does not depend on the ESP32 sensors.

### 4.5 Alert-fatigue controls

Wide bands (HR 40–180, SpO₂ ≥ 90 %, temp 35–39 °C) · vitals must stay out of range **10 s** (five frames) before an alert opens, since one frame once read 57 then 187 two seconds apart · folding + cooldown · the ladder gives up at 30 min · a fall threshold that only rises (§5).

---

## 5. Adaptation: rescaling the threshold, and what "retraining" is and is not

### 5.1 Honest summary

| Capability | Status |
|---|---|
| Re-rank the model's operating point (**threshold**) for this wearer | **Built.** Raise-only, human-approved, bounded by measured costs |
| Keep the seconds around each flagged moment as labelled clips | **Built** (`--calibrate DIR`) |
| **Retrain the model** on those clips | **Not built [not built].** The code says retraining "can" fix what recalibration cannot, and the clips "are what it would use", and keeps them on disk. No automated retrain, no online learning, no weights change on the device |
| Retrain from scratch on SisFall | **Built**: `preprocess.build_dataset` → `train.py` → `reference.py` (offline) |

The system is therefore **adaptive in its decision threshold, not in its weights.** A report should say exactly that.

### 5.2 Recalibration round

```mermaid
stateDiagram-v2
  [*] --> Watching: service started with --calibrate
  Watching --> Watching: nothing flagged, only 'seconds watched' counted<br/>(10 s ring buffer per stream)
  Watching --> ClipSaved: live detector flags a window
  ClipSaved --> Watching: 3 s before .. 5 s after saved as CSV
  Watching --> Closing: 15 min watched AND no clip still collecting its 'after'
  Closing --> kept: events <= allowance at current threshold
  Closing --> ready: a HIGHER measured threshold would be enough
  Closing --> set_aside: even the top row (0.999) would not
  ready --> accepted: person taps 'None was a fall: recalibrate'
  ready --> declined: person taps 'Keep'
  accepted --> Watching: threshold raised, written to calibration.json
  declined --> Watching: round never counted again
  set_aside --> Watching: clips stay on disk for retraining
```

How it works:

1. **Only flagged moments are kept**, 3 s before the flagged window to 5 s after, on the live window grid, in the same CSV format `predict.py` reads. Between flags nothing is written; privacy and disk are both protected.
2. Enough, because the change is **only upward**: a higher threshold can only stop flagging what the current one flagged. Unflagged movement cannot change the answer.
3. After **15 min** of watching (`--calibrate-after`), the clips are re-scored **offline with the model's own `read_signal`, `score_signal`, `merge_events`**, so nothing new decides what a window or event is.
4. **Allowance:** the artifact was trained for ≤ 1 false alarm/hour, so a quarter hour allows none (`floor(0.25)`), an hour allows one, and so on. Accepted and kept rounds are re-counted at each check, so the allowance grows with the evidence.
5. If over the allowance **and** a higher row of `threshold_sweep.csv` would fit, the phone asks (`GET /api/cap/fall/calibration`). The card **lists the flagged moments and the cost**: the share of SisFall's falls still found at that threshold.
6. **The answer is the label.** "None of these was a fall" is what makes them false alarms; nothing in software can know that.
7. **Accept** → `POST /api/cap/fall/calibration {decision:"accept", threshold}` → raised for every stream, logged at **warn** ("fall threshold RAISED"), persisted to `calibration.json`, restored after restart **for the same model artifact only**.
8. **Decline** → logged; that round is never used to raise the threshold ("keep" may mean one was a real fall).

Design guardrails **[design]**:
- **Never down.** An ordinary quarter hour contains none of the hard activities the trained threshold was chosen against, so it cannot prove a lower threshold is safe.
- **Never past the sweep's top row (0.999)**, so every cost shown is a number SisFall measured.
- **One threshold per service**, not per person (the household in scope has one board).
- Only thresholds, times and counts leave the process; **no probabilities**.
- A clip that cannot be written never stops detection; a full disk stops calibration and says so once.
- A round is not closed while a clip is still collecting its "after", else the clip would be missing and the round counted as quiet.

### 5.3 What retraining would involve (for a "future work" section) [not built]

Offline today: `build_dataset` → `train.py` (subject-wise CV, device-block holdout, threshold sweep) → `reference.py` for the explainer's medians → new `fall_detector_v1.joblib` → restart the service (it refuses a scikit-learn version or feature-list mismatch).
A closed-loop version would need: (a) the person's labels on clips (the accept/decline already provides a weak "not a fall" label); (b) **true-fall** positives for this wearer, which nobody has; (c) evaluation on held-out *subjects* so the model does not memorise one person's sensor bias (SisFall's own gyro-bias finding shows this leakage is real); (d) a fresh threshold sweep, since a recalibrated threshold is meaningless for new weights (which is why the saved threshold is tied to the model artifact).

### 5.4 Limits to state

- ≥ 15 min is a **small sample**; the threshold moves slowly and only upward, so it can drift toward missing falls. The cost shown on the card is the safeguard.
- A person tapping "none was a fall" on a real fall silences it. The card shows what it costs.
- The model was never validated on a real, ESP32-mounted wearer's falls.

---

## 6. ESP32 firmware (`esp32/shravaan_s3/shravaan_s3.ino`)

### 6.1 Hardware

| Part | Bus / pins | Output |
|---|---|---|
| ESP32-S3 | n/a | Wi-Fi, TLS WebSocket client |
| INMP441-style I2S mic | WS 4, BCLK 5, DIN 6 | 16 kHz mono PCM, binary frames |
| MAX98357A-style I2S amp + speaker | DOUT 7, BCLK 15, LRCK 16 | Plays 24 kHz PCM |
| MAX30102 #1 | I2C 0 (SDA 41, SCL 42) | `heart_rate_bpm`, `spo2_percent` |
| MAX30102 #2 | I2C 1 (SDA 8, SCL 9), own bus because same address 0x57 | `pulse_rate_bpm` (and SpO₂ if #1 has none) |
| Temperature IC at 0x48 | I2C 0 | `temperature_c` (TMP117 detected by ID; else MAX30205/TMP102/LM75) |
| MPU-6050 (0x68/0x69) | I2C 0 | 200 Hz FIFO, ±16 g, ±2000 °/s |

### 6.2 Behaviour

- **Connects** over Wi-Fi, TLS (`wss`) to the backend; sends `hello{uid, listen:"on_wake"}`. **No device token** → server must run `DEV_TRUSTED_UID=true` **[design; dev-only]**.
- **`listen: "on_wake"`**: the board has no wake word, so the phone's tap-to-talk opens its ear. Before that it streamed all day, and both it and the laptop answered.
- **Telemetry** every **2 s** (`TELEMETRY_EVERY_MS`). **A missing field means "not measured", never 0**: no finger on a pulse sensor means the field is omitted, and the phone shows "—".
- **Pulse/SpO₂:** Maxim algorithm on a 4 s window, recomputed each second, with finger-present threshold (`FINGER_IR` = 25000), saturation guard, a hold time of 8 s, and steadiness checks (BPM spread 15, SpO₂ spread 4) before a value is sent.
- **Motion:** every frame, raw FIFO bytes, batched every **250 ms** (≈ 3 KB/s), whether or not the mic is open; a bounded queue of 400 frames. Misalignment check (`MISALIGNED_G` 1.5 g over 5 passes) for a board worn wrong.
- **Keep-alive:** ping every 15 s, expects a pong within 10 s, else reconnects.
- **Debug:** `MOTION_CSV_TO_SERIAL` prints frames in the format `predict.py --fs 200` reads, to record one's own fall tests.
- **Limits [not validated]:** voice and telemetry are reported working on hardware, which verifies the connection path, not sensor accuracy or long-run stability. The fingertip PPG is hobby-grade; optical sensors vary with skin tone and motion (Bent et al., 2020; Sjoding et al., 2020). The fall model was not trained on this board.

---

## 7. Backend (`backend/`)

### 7.1 Structure

| Part | Role |
|---|---|
| `server.ts` | Boot order and mounting transports. Refuses to boot until device admission is chosen |
| `composition/` | The only place that picks implementations (providers, stores, capabilities, device-auth, chat, device-alerts, chat-photo) |
| `transport/` | HTTP router, health checks, capability routes, device gateway, WebSocket adapters for `/device`, `/chat`, `/events`. **No product logic**: parse, admit, dispatch |

It calls `ai/` (turn loop, capabilities, escalation) and `safety/` (bands, handed in by composition).

### 7.2 Endpoints and sockets

| Surface | Purpose |
|---|---|
| `WS /device` | Voice PCM + `telemetry` + `motion` from the ESP32 or Pi (protocol in `protocol/src/device.ts`) |
| `POST /chat`, `WS /chat` | Typed chat with Groq; streaming `delta` → `done`; optional shared memory |
| `WS /events` | Operator-only event stream (needs `OPERATOR_TOKEN`; 404 otherwise; token in the first frame) |
| `GET /api/cap/sensors/readings` | Newest readings per kind + `statuses` (in range / out of range) under device alerts |
| `GET /api/cap/fall/status` | Is the detector watching this board; the day's falls (time only) |
| `GET /api/cap/fall/moments` | One fall opened: \|a\| 4 s before to 5 s after, every window scored, and **why it fired** |
| `GET/POST /api/cap/fall/calibration` | The recalibration question and the answer |
| `GET /api/cap/device_alerts/open` | Banner: which alert is open, how far the ladder has climbed (no values) |
| `GET /api/cap/medication/schedules` | Read-only schedules |
| `POST /api/cap/talk/wake`, `/talk/sleep` | Phone opens or closes the device's ear |

### 7.3 Fall capability behaviour (`ai/src/capabilities/fall.ts`, wired by backend)

- Forwards each connection's motion stream, **in order**, to `FALL_DETECTOR_URL`. A hole in `seq` restarts the detector.
- Keeps **8 s** of motion so a fall has its "before"; keeps the **newest 10 falls** with theirs; forgets the rest.
- `FALL_LOG_PATH`: each fall is also appended to a JSON Lines file (once when found, once when nothing more will be added; the later line wins); the last day is read back at boot; never pruned. A file that will not write never stops detection.
- Logs `fall detector not answering` once, and `answering again` when it recovers. Voice and telemetry are unaffected.
- **Degrades:** service down → no detection, no crash.

### 7.4 Sensors and device alerts

- `DEVICE_SENSORS_ENABLED`: telemetry kept **per person for 24 h, in-process**, never sent to the safety service. A **display buffer, not a record** [design].
- `DEVICE_SENSORS_TOOL`: registers `device_readings` for the voice model, which returns the latest frame only if ≤ 10 s old. Nothing is in the prompt (a per-turn-changing block broke the cached prefix, ADR 0016).
- `DEVICE_ALERTS_ENABLED` (ADR 0018): the Node copy of the anomaly bands judges each frame; a reading out of range ≥ 10 s, or any fall, opens the ladder (§4).

### 7.5 Security and privacy (backend-relevant)

- **Device admission is mandatory and explicit:** `DEVICE_TOKEN_SECRET` (uid comes from the pairing token's owner; `hello.uid` ignored) **or** `DEV_TRUSTED_UID=true`, never both. With a secret, an unreachable safety service **refuses every device** (fail closed). `DEV_TRUSTED_UID` is for local work and tests only.
- **Capability routes** use the same `DeviceAuth` (`Authorization: Bearer <device token>`); handlers see the admitted person, never the credential.
- **`/events` carries no speech and no reading values**, enforced by an allowlist test.
- **Residency:** voice hops are Sarvam (India) by default; Groq chat/vision, Deepgram, Open-Meteo are opt-in and announced at boot. Typed chat in memory sharing is its own switch (`CHAT_SHARED_MEMORY`).
- **Retries:** GETs only, never POST, so a reading is never stored twice.
- **Single replica only**; the boot log says so. An in-process ladder is lost on restart without Redis.
- **Config** is validated at boot and fails there; `DEVICE_ALERTS_ENABLED` without `DEVICE_SENSORS_ENABLED` refuses to boot.

---

## 8. Mobile app (`mobile/`)

### 8.1 What it is

React + Vite phone UI with three areas: **Chat** (Groq, typed, photo input), **Voice** (Sarvam pipeline, "This device" or "Companion device" tap-to-talk), and **Health** (vitals, motion, falls, trends). It imports `@sp-i/protocol` and `@sp-i/web-client` only.

### 8.2 Health tab feeds (one `SensorService` interface, three implementations)

| Feed | Selected by | Source |
|---|---|---|
| Mock (default) | none | Deterministic: history is a hash of (day, slot), so charts are reproducible; no `Math.random()`; talks to no backend |
| Phone | `VITE_SENSORS=phone` | Steps from the phone's accelerometer while the page is visible; says that heart rate, SpO₂, pulse, temperature and sleep need a wearable |
| Device | `VITE_SENSORS=device` | Polls `GET /api/cap/sensors/readings` as `VITE_UID` |

### 8.3 Fall-related UI

| Component / screen | What it shows |
|---|---|
| `AlertBanner` | While an alert is open: **names the readings, never values**, and how far the ladder has got. The fall card says whether anybody is told, under every state |
| `VitalStatusChip` | "Safe" / "Unsafe" per newest reading (owner's wording; the spoken form is "inside its alert range"). Under `DEVICE_ALERTS_ENABLED` |
| `FallCard`, `FallMomentScreen`, `FallMomentChart` | Each fall in the last day with a time; opening it draws \|a\| as the model read it (its own 50 Hz signal, 4 s before to 5 s after), every window scored, and **why the window fired** (needed / counted / barely / against) |
| `FallCalibrationCard` | "Recalibrate the fall detector?": the flagged moments, the cost, and the buttons "None was a fall: recalibrate" / "Keep" |
| `MotionCard` | The newest MPU-6050 sample |
| `FallWindowCard`, `FallWindowCharts`, `Window3D` | "How fall detection works": SisFall's own recordings cut into the model's 2 s windows (`fall-windows.json`, from `make-fall-windows.py` using the model's own preprocessing and the subject-held-out fold models). **Somebody else's data, labelled as such on screen.** A test holds the file to `preprocess.py`'s window grid and labels |
| `PhoneSensorCard`, `DeviceCard`, `DeviceSheet` | Device connection state and sensor availability |
| Trend, sleep, activity, heart-rate, SpO₂ screens | Compared with the same person's recent readings; the phone **holds no bands of its own** |

### 8.4 Rules the UI follows

- **Never shows a fall probability or a size for any reason.**
- **Readings are compared to the person's own history, not to a band**, except the server's "Safe"/"Unsafe" under device alerts.
- Chat transcript lives in the browser tab only; the server keeps shared memory only if enabled.
- Photos are sent at 1536 px, smoothed; the vision model is told to read only what is printed (measured: it misread an expiry date in 3 of 5 replies at the old size and invented a dose line).
- **Phones do not log in** (a stated starter caveat): chat and Health use `VITE_UID`; **[not validated for production auth]**.

---

## 9. Novelty and state of the art (focused)

### 9.1 Novelty

1. **Ask first, tell second.** A fall opens a *spoken question* on the same device, and the family is told only after no reply. Most pendants and watches alert family directly.
2. **Raise-only, consent-gated, measured-cost recalibration.** The threshold moves only up, only to a row the model was measured at, only when the wearer says "none of these was a fall", and the cost (share of SisFall's falls still found) is shown. Declined rounds are never reused.
3. **Collect only what was flagged.** Calibration keeps ±seconds around alarms, not a continuous recording (less storage and privacy exposure), and still sufficient because the update only goes up.
4. **Counterfactual "why it fired" without exposing a probability.** Parts swapped for SisFall's everyday median; only decisions leave.
5. **One preprocessing implementation** shared by training, the Pi, and the ESP32 service, with a parity test.
6. **Leak-aware evaluation:** dropped the saturating sensor, guard bands, no whole-file metrics, subject-wise CV, device-block holdout, and the elderly-cohort limitation stated outright.
7. **Not reaching ≠ no answer.** The ladder jumps to notify if the device never managed to speak.
8. **Alert emails are written to not be a diagnosis** and are sent at `reminder` urgency by design, to avoid alarm fatigue.
9. **Same-chip data pipeline.** The ESP32 sends the MPU-6050's raw FIFO frames at SisFall's ranges, so no re-scaling guesswork on the server.
10. **The phone's "how it works" screen uses real SisFall recordings in the model's own windows**, labelled as another person's data.

### 9.2 Positioning against the field

| Topic | Field | This project | Caveat |
|---|---|---|---|
| Fall detection | Threshold rules, classical ML, CNN/LSTM on SisFall / MobiFall (review: Igual et al., 2013) | Gradient-boosted trees on 41 hand-built features, subject-wise CV | Real-world falls are harder than lab falls (Bagalà et al., 2012) |
| Wearable PPG | Wrist/finger optical sensors | MAX30102 with Maxim algorithm + steadiness gates | Accuracy depends on motion and skin tone (Bent 2020; Sjoding 2020) |
| Personalisation | On-device fine-tuning, federated learning | Threshold only, human-in-the-loop | Weights are not updated; stated in §5.1 |
| Alerting | Clinical alarm-fatigue practice | Sustain window, folding, cooldown, give-up time, urgency `reminder` | Not clinically validated |
| Edge inference | TinyML on MCU | Model runs on a laptop/Pi because the ESP32 cannot run it | An extra host is required |
| Explainability | SHAP / tree attribution | Counterfactual part-swap, decisions only | Parts not independent |

---

## 10. Limitations and future work

**Limitations (say these plainly):**
1. The fall model has never been tested on this ESP32 or on real falls. Lab false alarms were ≈ 1/h for adults and ≈ 3/h for elderly ADL **[measured]**.
2. Device alerts and fall ladder: **not yet run on hardware** (ADR 0018).
3. Adaptation changes the threshold only; no retraining pipeline from collected clips **[not built]**.
4. One threshold per service, not per person.
5. Family channel is email only; no push or SMS. Fall email copy in nine of eleven languages is a draft (and the spoken question in those languages).
6. The ESP32 has no device token (`DEV_TRUSTED_UID`), so anyone claiming a uid is believed. Dev-only.
7. HR/SpO₂ sensors unvalidated; in-process buffers lost on restart; single replica.
8. The phone has no login.

**Future work:** per-person thresholds · a labelled-clip retraining loop with subject-held-out evaluation · push notifications · pairing token on the ESP32 · real-world fall data collection with consent · validated vitals sensors · persist readings and ladders (Redis) · multi-replica routing.

---

## 11. `ai/` — the conversation and care engine

`ai/` holds everything that is not transport: the turn loop, providers, tools, capabilities, memory, the scheduler and the escalation ladder. It never imports `backend/` (ESLint enforces it, relative paths included) and never imports `safety/`. `backend/composition/` picks the concrete pieces and hands them in. About 60 test files live here and need no credentials or network.

### 11.1 Layout

| Folder | Role |
|---|---|
| `orchestrator/` | `session.ts` (the turn loop, ~2,700 lines, deliberately one machine), `session-registry.ts`, `prompt.ts`, `media-controller.ts` |
| `domain/` | **Pure**, no I/O: turn state, echo guard, circuit breaker, clause chunker, gates, languages, care signals, vitals parsing, panchang, hijri, places |
| `providers/` | Everything that leaves the process, behind an interface: Sarvam ASR/LLM/TTS, Deepgram ASR standby, Groq, elderguard HTTP, fall-detector client, alert stream, mail (SMTP and web API), radio catalogue, Google Calendar |
| `tools/` | The model's function-calling surface (registry, executor, built-ins) |
| `capabilities/` | Self-contained features: medication, check-in, vitals, sensors, fall, device-alerts, talk, emergency, games, music, news, weather, panchang, calendar, wellbeing, voice |
| `memory/` | Distiller, long-term store, profile, memory worker, `mem:writes` stream, care-signals analyser |
| `store/` | Working memory (in-process or Redis), recent-exchange bridge, sensor readings, fall journal, guarded store |
| `scheduler/` | The ticker that turns schedules into due occurrences |
| `escalation/` | The sweep and ladder that walk an unanswered occurrence up to the family |
| `vitals/` | Alert watcher, the shared alert ladder, device alerts |
| `copy/`, `i18n/` | Reviewed spoken copy in 11 languages; the review status of every string |

### 11.2 The turn loop

1. **Session open:** admit the device, fetch JSON context and preferences, warm the profile from long-term memory into working memory, choose the seed language.
2. **Listen:** audio goes to Sarvam `saaras:v3-realtime`. Normalised events drive the state machine: `Idle → Listening → UserSpeaking → Thinking → (ToolWait) → Speaking`, with `Interrupted` for barge-in.
3. **Before anything else on a final transcript:** the **emergency phrase table** (local, no network), then the **speakability gates**: the ASR hears 22 Indian languages but the TTS speaks 11, so the check refuses before connecting (gate 1), before the LLM call on the first transcript (gate 2), and declines a mid-conversation switch into an unspeakable language without ending the session (gate 3).
4. **Prompt:** system prompt + reviewed preferences/profile blocks + the last 8–12 turns. Long-term memory reaches it only through the profile, not a per-turn query.
5. **LLM** (Sarvam-105B conversations model) streams tokens. A **think-filter** removes any leaked reasoning (`<think>…</think>`) so the model's monologue is never spoken.
6. **Clause chunker** cuts the stream at sentence/danda/comma boundaries (first chunk a few words) and feeds Bulbul TTS; first audio depends on the first clause, not the full reply.
7. **Tools** run concurrently with per-call deadlines; a slow tool earns a spoken filler (once per round). The executor guarantees the pending entry is **cleared on every path**: success, timeout, throw, missing tool, refused entitlement.
8. **Barge-in** is accepted only through the **echo guard**; `clear_audio` is sent and the in-flight TTS abandoned.
9. **End of turn:** the turn goes to the window and, off the path, to `mem:writes`.

### 11.3 Defences that keep the loop honest

| Mechanism | What it prevents |
|---|---|
| **Echo guard** (suppression window · confirm-on-transcript · self-text token-overlap) | The bot interrupting itself when its own voice returns through the mic; echo transcribes as our own words, a signal energy-based methods lack |
| **Circuit breaker** (3 failures → open, 10 s probe) | A Redis outage turning into a latency outage: without it every turn waits out a connect timeout before reaching the degraded path |
| **ASR failover table** | Pretending failover exists. Deepgram's standby covers only `hi-IN` and `en-IN`; nine languages have **no** second ASR, and the code says so |
| **Think-filter** | Reasoning text spoken aloud after a model swap |
| **Degradation policy** | Shallow failures are silent; mute failures are spoken once, then the session closes |
| **Script-language detector** | Reading typed-chat replies aloud in the wrong voice: most letters win, so a Hindi reply naming "DOLO-650" is Hindi |
| **Care-signals language gate** | A confident wrong sentiment on a language the model does not handle; absent stays absent, never 0.0 |

### 11.4 Tools and capabilities

- **Built-ins:** `get_time`, `repeat_that`, `set_language`, `set_speaking_pace`, `set_preference`, `remember_this`, `forget_this`, `recall`, `end_conversation`.
- **Capability = a directory plus a line in a list** (`CAPABILITIES` in `capabilities/index.ts`); adding one does not edit anyone else's file. It contributes tools, optional routes, and optional work for the three loops.
- **Unconfigured means unregistered means never described to the user.**
- **A tool result is data, not an error.** "Nothing to repeat" succeeds; `ok:false` costs a spoken fallback key and eleven translations.
- **Vitals tools** (`recent_vitals`, record a reading): `domain/vitals.ts` turns "my sugar was one thirty" into a reading or refuses it. It never says high, low or worrying. Fahrenheit is accepted and converted, because 98.6 read as Celsius would be rejected: the commonest temperature would fail. The bounds are "no person has this" limits, not thresholds.
- **Tool results carry number, unit, time and nothing else**, asserted by a test.
- **Games:** answer key and score live on the session object only (never persisted, never in care signals).
- **Panchang and Hijri:** computed offline (`astronomy-engine`), pinned in tests to Drik Panchang's published values; Muslim festival dates are a New-Delhi crescent **prediction** with `moon_sighting:"expected"` (19/20 month starts, 20/20 with a day-earlier hedge) [measured].

### 11.5 Memory

| Stage | Behaviour |
|---|---|
| Write | Completed turns → `mem:writes` (bounded buffer of 500, drop-oldest-lowest-priority: `correction > session_closed > explicit_recall > turn_completed`, every drop counted) |
| Distil | The worker extracts **durable facts the user chose to tell**, a summary, topics, open threads, mood. A contradiction **supersedes** (retires) the older fact |
| Store | Facts soft-deleted with a timestamp; in-process long-term store (lost on restart) |
| Read | Warmed into working memory at session open; a per-turn query only on explicit recall |
| Bridge | The last hour of exchanges, verbatim, covers the gap before distillation (shared by voice and chat) |
| Choice vs inference | What the person *chose* (name, pace, reply length, opening language, memory on/off) is persisted in Postgres through the safety service; inferred facts are not |
| Opt-out | Memory off, or a visitor's voice: nothing written to `mem:writes` or the bridge |

### 11.6 The three loops (the only three)

| Loop | Behaviour | Safety stance |
|---|---|---|
| **Ticker** (`scheduler/`) | Turns schedules into due occurrences | **Breaks toward silence:** a restart does not replay downtime; a stale occurrence is counted and dropped; the watermark only moves forward. Telling twice means a second tablet; telling never does not |
| **Sweep** (`escalation/`) | Walks each unanswered record up the ladder | Idempotent: reads the record, acts, writes. **Acts before recording** ("reminded" is never written for something nobody heard). Worst crash case: one prompt said twice, 30 s apart |
| **Vitals watcher** (`vitals/`) | Polls the safety service for alerts raised elsewhere; polls at once when the alert stream rings (the stream carries only an alert id; the connection is outbound) | One-direction dependency, no inbound auth on a WebSocket server |

`onOccurrence` never speaks: the sweep owns every unprompted utterance, so the first attempt and the retry follow identical rules.

### 11.7 Escalation (shared by medication, check-in, vitals and device alerts)

See §4.2 for stages and timings. Defaults: medication 10/20/120 min, check-in 20/40/240, vitals and falls 2/3/30. Also:
- **Only climbs; giving up is a feature** (two hours late, "take your tablet" is wrong advice, and a reminder that never stops gets the device unplugged).
- **Notifier:** every configured channel is tried (not the first that works); two attempts each; never throws into the speech path. Email only today (SMTP in India, or a mail API).
- **Contacts** are `EMERGENCY_CONTACTS`; **copy**: Hindi and English reviewed, nine drafts.
- Medication has a read-only route (`GET /api/cap/medication/schedules`), and the family-notification rules are the same ladder rules as for a fall.

### 11.8 Opt-in boundaries (all announced at boot)

Deepgram standby, Groq chat/vision, care signals, Open-Meteo weather, health snapshot in prompt (`VITALS_SNAPSHOT_IN_PROMPT`), device sensors tool, shared chat memory. **Residency is a decision, not a default.**

### 11.9 State of the art and novelty (ai/)

| Area | Field | This project |
|---|---|---|
| Voice agent | Cascaded vs end-to-end speech models (Moshi, Défossez 2024) | Cascaded by necessity (no Indic speech-to-speech); streaming clause chunking recovers latency |
| Memory | MemGPT (Packer 2023), Generative Agents (Park 2023) | Distil-and-supersede worker, warm-at-open, bridge, bounded priority-drop |
| Health safety of a language model | Disclaimers and refusal | **Structural**: the model cannot say a reading is bad because tool results do not carry a judgement, and the bands live in a package the model's side cannot import |
| Reliability engineering | Circuit breakers, idempotent workers | Applied to a care product with silence-biased scheduling |
| Evaluation honesty | Benchmarks | Measured vs estimated tagged; a measured vision probe; golden-date tests for panchang |

### 11.10 Limitations (ai/)

Placeholder copy in nine languages (including emergency phrases) · latency 145 ms over target on paper · `SYSTEM_PROMPT` tuned on the previous model · `RedisMemWriteStream` exists but is not wired · inferred facts lost on restart · single replica · wake word and voice-ID models provisional.

---

## 12. `safety/` — the one place a vital sign is judged

### 12.1 Why it exists as a package

`safety/` is `elderguard-backend`'s pure domain ported into Node (ADR 0017, **paused after stage 1 of 8**). It is a **sibling** of `ai/`; neither imports the other, enforced by ESLint. The reason is architectural, not stylistic: the language model's side of the product must not hold a second opinion about a person's health. Composition hands the judge to `ai/` as an interface (`ReadingJudge`).

It was pulled forward because ADR 0018 needed the bands for the ESP32's readings, which never reach the Python service (the board has no credential there, and the companion's routes cannot file a fall).

### 12.2 Contents (pure functions, no I/O)

| File | Contents |
|---|---|
| `bands.ts` | `BANDS`, `evaluateAnomaly`, `alertTypeFor` |
| `alert-decision.ts` | `decideBatchAlert`: at most one alert per batch; **a fall outranks a reading**; cooldown rule for "too recent to raise another" |
| `device-readings.ts` | `judgeDeviceReadings`: `in_range` / `out_of_range` per metric for a device frame; a second pulse sensor is judged as a heart rate (no second opinion about the same quantity) |
| `telemetry.ts` | What a reading is allowed to be (ingest limits), metric list, motion states |
| `validation.ts` | `Checked<T>` outcomes; refusals are **values, not exceptions** |
| `preferences.ts` | The settings a person chose, validated and merged; the one fenced free-text field (`preferred_name`) |
| `mqtt-message.ts` | Parsing broker messages; **an unreadable SOS is still raised** |
| `csv.ts`, `time.ts`, `uuid.ts` | Export and parsing helpers |

### 12.3 The bands [design]

| Metric | Low | High |
|---|---|---|
| Heart rate (bpm) | 40 | 180 |
| SpO₂ (%) | 90 | none |
| Temperature (°C) | 35.0 | 39.0 |
| Systolic (mmHg) | 90 | 180 |
| Diastolic (mmHg) | 50 | 120 |
| Glucose (mg/dL) | 60 | 300 |

- **Deliberately wide.** These are "staying quiet would be wrong" bounds, the outer edges consumer oximeters and BP monitors already use for their own warnings. Tight bands would fire on a loose strap, an elderly person would learn the device cries wolf, and take it off.
- **A finding names metric, value, direction, threshold, and never a condition, cause or severity.** It is a range check; the Python file was called `ml_eval_service` and the port renamed it so nobody mistakes it for a model.
- A missing metric is **not a finding** (a wristband without SpO₂ is not failing its SpO₂ check). A non-numeric value is skipped, not thrown on; that is sensor damage, not a health event.
- A **fall is its own alert type** and outranks everything, but is still **asked about before anyone is told**.
- **Nothing decided here is emailed.** Only an SOS emails at once; a fall or out-of-range reading becomes an alert row and the companion's ladder asks first.

### 12.4 Two sets of limits that answer different questions

| Set | Question | Example (heart rate) |
|---|---|---|
| **Ingest limits** (`INGEST_LIMITS`) | "Does any person have this?" Sanity check; reject | 20–250 bpm |
| **Anomaly bands** (`BANDS`) | "Is a real reading worth somebody looking at?" | 40–180 bpm |

Ingest limits are wider on purpose so the bands never see an impossible value. `ai/src/domain/vitals.ts` mirrors the ingest limits so the device can refuse a value aloud with a reason; that mirror must be changed together with the original.

### 12.5 Correctness evidence

- Stage 1 was checked against the Python functions on **682 inputs** [measured].
- Language-semantics differences are handled explicitly and tested: Python truthiness vs JavaScript (`{}` is false in Python), booleans refused as numbers (`float(True)` is 1.0 in Python), numeric strings accepted as Python's `float()` allowed.
- In Python a metric missing from the list was accepted over HTTP and silently dropped over MQTT; here one list drives validation, bands, CSV columns and MQTT fields.
- Python's SOS branch was dead and failed silently inside a library callback thread; here parsing is a testable function and a refusal is a value.
- Tests: `alert-decision`, `bands`, `csv`, `device-readings`, `mqtt-message`, `preferences`, `telemetry`.

### 12.6 How it joins the ESP32 path

```mermaid
flowchart LR
  T["telemetry (ESP32, every 2 s)"] --> S[sensors capability<br/>24 h in-process buffer]
  S --> J["judgeDeviceReadings<br/>(safety/ via composition)"]
  J --> ST["statuses: in_range / out_of_range<br/>to the phone (Safe / Unsafe)"]
  J -->|"out of range >= 10 s"| L[ai: vitals alert ladder]
  F[fall service] -->|fall| L
  L --> ASK[ask the person]
  L --> MAIL[email family if no answer]
```

Bands are in `safety/`, the ladder and copy are in `ai/`, and wiring is in `backend/composition/device-alerts.ts`. No threshold appears in `ai/` or on the phone.

### 12.7 Risks stated in the ADR

- **False alarms:** the fingertip sensor is hobby-grade and unvalidated; the fall model was validated on SisFall, not this device.
- **"Safe" is not a clinical verdict:** the wire says `in_range`; the owner chose the phone's wording over the recommended "in range / out of range". "Safe" therefore includes a resting pulse of 175 and SpO₂ of 91; the spoken form says "inside its alert range" for that reason.
- **Until the Python service is gone, a band change must be made in both.**
- Stages 2–8 (ingest, store, pairing, HTTP layer, MQTT consumer, cut-over) are **not done**; this package judges only what a device sends through the voice socket.

### 12.8 State of the art and novelty (safety/)

- **Separation of judgement from conversation by package boundary**, enforced by a linter, so a language model cannot hold a clinical opinion.
- **Honest naming and wording:** `in_range`, "range check, not a model", findings carry no cause or severity.
- **Alert-fatigue-aware thresholds:** consistent with clinical alarm-fatigue findings (Sendelbach & Funk, 2013).
- **Port with verification:** a differential test against the original on 682 inputs, plus explicit handling of language-semantics differences.

---

## 13. References (verify each)

- Sucerquia, A., López, J. D., & Vargas-Bonilla, J. F. (2017). SisFall: A fall and movement dataset. *Sensors*, 17(1), 198.
- Igual, R., Medrano, C., & Plaza, I. (2013). Challenges, issues and trends in fall detection systems. *BioMedical Engineering OnLine*, 12, 66.
- Bagalà, F., et al. (2012). Evaluation of accelerometer-based fall detection algorithms on real-world falls. *PLoS ONE*, 7(5), e37062.
- Pedregosa, F., et al. (2011). Scikit-learn: machine learning in Python. *JMLR*, 12, 2825–2830.
- WHO (2007). *WHO Global Report on Falls Prevention in Older Age.*
- Wild, D., Nayak, U. S., & Isaacs, B. (1981). How dangerous are falls in old people at home? *BMJ*, 282, 266–268.
- Tinetti, M. E., Liu, W. L., & Claus, E. B. (1993). Predictors and prognosis of inability to get up after falls among elderly persons. *JAMA*, 269(1), 65–69.
- Sendelbach, S., & Funk, M. (2013). Alarm fatigue: a patient safety concern. *AACN Advanced Critical Care*, 24(4), 378–386.
- Bent, B., Goldstein, B. A., Kibbe, W. A., & Dunn, J. P. (2020). Investigating sources of inaccuracy in wearable optical heart rate sensors. *npj Digital Medicine*, 3, 18.
- Sjoding, M. W., et al. (2020). Racial bias in pulse oximetry measurement. *NEJM*, 383, 2477–2478.
- UNFPA India (2023). *India Ageing Report 2023.*

**Repo sources:** `SisFall_model/TRAIN_PROMPT.md`, `models/metrics.json`, `models/threshold_sweep.csv`; `pi/pi_client/fall/{detector,calibration,reasons,serve}.py`; `esp32/README.md`, `shravaan_s3.ino`; `protocol/src/device.ts`; `ai/src/capabilities/fall.ts`; `ai/src/vitals/{alert-ladder,device-alerts}.ts`; `ai/src/escalation/ladder.ts`; `ai/src/copy/vitals.ts`; `docs/adr/0014`, `0016`, `0018`.

---

## 14. Appendix: config switches for this scope

| Variable | Default | Effect |
|---|---|---|
| `DEV_TRUSTED_UID` / `DEVICE_TOKEN_SECRET` | none (one required) | Device admission |
| `DEVICE_SENSORS_ENABLED` | off | Keep telemetry 24 h in process, serve to phone |
| `DEVICE_SENSORS_TOOL` | off | Voice model may ask for latest frame |
| `DEVICE_ALERTS_ENABLED` | off | Band labels, banner, ladders for readings and falls (needs sensors) |
| `DEVICE_ALERT_SUSTAIN_SECONDS` | 10 | Out-of-range time before an alert |
| `DEVICE_ALERT_COOLDOWN_MINUTES` | 15 | Quiet period after an alert opens |
| `VITALS_NUDGE/ESCALATE/ABANDON_MINUTES` | 2 / 3 / 30 | Alert ladder |
| `FALL_DETECTOR_URL` | unset | Where the fall service listens |
| `FALL_LOG_PATH` | unset | Append falls to JSON Lines |
| `FALL_CALIBRATION_DIR` / `--calibrate DIR` | unset | Keep flagged clips and run rounds |
| `--calibrate-after` | 15 min | Watching time per round |
| `EMERGENCY_CONTACTS`, `SMTP_*` or mail API vars | unset | Who is emailed and how |
| `TAP_TO_TALK_ENABLED` | off | Phone wakes the device's microphone |
| `VITE_SENSORS` | mock | `phone` or `device` feed |
| `VITE_UID` | n/a | The person the phone reads as |
