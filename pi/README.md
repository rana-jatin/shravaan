# pi

The real device. Not an npm workspace — this is a plain Python package, run
on the Raspberry Pi itself (Raspberry Pi OS / Debian), not from the Node side
of the repo.

`ai/scripts/device-client.ts` is the laptop stand-in for this: same
hello/ready/PCM protocol, but capturing with `dshow` and running on a dev
machine with no real hardware attached. Read its header comment first — this
package is the same idea, ported to Linux + Python, with sensors added.

## What's here

- `pi_client/main.py` — connects to the backend over the device WebSocket
  protocol (`hello` → `ready`, binary PCM both ways), capturing the mic via
  `ffmpeg` (ALSA) and playing replies via `ffplay`. `play_media` /
  `stop_media` / `set_media_volume` are logged, not implemented — see
  `ai/scripts/device-client.ts`'s `MediaPlayer` for what that needs
  (ducking, a media resolver, gain ramping).
- `pi_client/sensors/imu.py` — MPU6050 (accel + gyro) over I2C, at ±16 g and
  ±2000 °/s, with a 200 Hz FIFO stream for fall detection.
- `pi_client/sensors/climate.py` — BME280 (temperature/humidity/pressure)
  over I2C. It measures the air at the chip — on a Pi worn at the waist,
  warmed by the Pi and by the body, so neither the room's temperature nor
  the person's. It goes out as `raw_payload.ambient_temperature_c`, never as
  `temperature_c`, which is the body-temperature column
  (`docs/07-defect-register.md` D13).
- `pi_client/fall/detector.py` — the SisFall model (`../SisFall_model/`) on
  the IMU's live stream.
- `pi_client/fall/serve.py` — the same detector over HTTP on the laptop, for
  the ESP32, which cannot run the model itself. Not used on the Pi. See
  `../esp32/README.md`, "Fall detection".

Sensor readings are published over MQTT by `sensor_loop` in `main.py`.
Configure `DEVICE_ID` and `MQTT_BROKER_HOST` before running. An optional GPIO
SOS button can be enabled with `SOS_BUTTON_GPIO`; it publishes a separate SOS
event over MQTT. Both loops run only while the client is connected to the
backend.

## Fall detection

Off unless `FALL_MODEL_PATH` points at the artifact
(`SisFall_model/models/fall_detector_v1.joblib`), the `fall` extra is
installed, and a real MPU6050 answered. It says which of those is missing at
boot, and never runs on mock samples.

A detected fall is published as a telemetry point with `motion_state: "fall"`.
Everything after that already existed: the safety service files a FALL alert,
the companion asks the person whether they are all right, and their family is
told only if nobody answers. The detector's probability is kept in
`raw_payload` and never reaches the companion's model
(`docs/adr/0014-health-snapshot-in-prompt.md`).

- **Wear it at the waist.** That is where SisFall's sensor was, and the only
  placement the model has been measured at.
- **Set `IMU_AXIS_MAP`** so that, standing still, the mapped accelerometer
  reads about −1 g on y (SisFall's frame). The client logs which axis gravity
  was on at boot.
- **The preprocessing is not in this package.** `detector.py` imports it from
  the artifact's own project (`src/` beside `models/`) and checks it against
  the artifact, because a copy that drifts from the training code is the usual
  way these pipelines break without anyone noticing.
- **Measured on SisFall, not on this device:** 98.9% of falls found at 0.96
  false alarms per hour of adult activity, and 3.0 per hour of elderly
  activity. Wear it for an hour of ordinary activity and count events before
  anybody's family is emailed on the strength of it.

## Wake word, help phrases and voice (ADR 0015 W-2, W-3b)

Off unless `--wake` (or `WAKE_WORD=on`). With it, the hello says
`listen: "on_wake"` and **nothing leaves the house** until somebody says "Hey
Shravaan" or "Okay Shravaan", or a help phrase ("bachao", "help"...), or the
server opens the microphone for the answer to a reminder. Everything else is
the server's W-1 behaviour: it answers, and sleeps once the conversation has
been quiet for `LISTEN_IDLE_MS`.

- `pi_client/wake/`: openWakeWord's frozen features, and three small heads
  of ours on top (`wake-hey-shravaan`, `wake-okay-shravaan`, `help`), run with
  numpy. `gate.py` decides what leaves the device, and when.
- `pi_client/voice/`: 3D-Speaker's CAM++ on the 1.5 s wake clip, against a
  voiceprint kept in `~/.shravaan/voiceprint.npz` and **nowhere else**. Only
  the verdict `{ match, score, model }` goes to the server.

**It fails open.** If the detector cannot load, the device says why and streams
all day, as it always has. If it dies while running, it streams everything and
answers every `sleep` with a new wake, so help is still heard (ADR 0015 §5).

**The models are provisional.** W-0, which was to measure them on real people
in a real room, was skipped on 2026-09-19. The phrase heads were trained on
synthetic Bulbul speech only, and their thresholds are defaults, not
measurements. Every head says so in the boot log (`provenance`).

### Setup

```bash
pip install -e "pi[wake,voice]"          # the wake word, and the voice check

# The phrase heads, from W-0's training (docs/w0-wake-phrase.md):
python pi/w0/train.py --data w0-data --set wake
python pi/w0/train.py --data w0-data --set help
python pi/w0/export.py --data w0-data    # -> pi/models/*.npz, checked against the pickles

# The speaker model (28 MB, Apache 2.0 per its publisher; not in git):
curl -L -o pi/models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx \
  https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx

python -m pi_client.wake status          # what loads, thresholds, and whether a voice is enrolled
```

The first run downloads openWakeWord's two feature models from its GitHub
releases, so a device's first boot needs the network.

Enrolment is spoken: "meri awaaz pehchaan lo" / "learn my voice", then the
wake phrase three times. It is offered only where the server has
`VOICE_ENROLMENT_ENABLED=true`, which is off by default (consent, ADR 0015
open question 3). "Forget my voice" deletes the file, and so does
`python -m pi_client.wake forget`.

Settings (all optional, read by the device only): `WAKE_PHRASES`,
`WAKE_MODEL_DIR`, `WAKE_THRESHOLD`, `HELP_THRESHOLD`, `VOICE_MODEL_PATH`
(`off` for no verification), `VOICEPRINT_PATH`, `VOICE_MATCH_THRESHOLD`. See
`.env.example`.

The laptop client runs the same engine: `npm run device -w ai -- --mic="…" --wake`.

## Hardware-optional by design

Both sensor drivers try to open their I2C device on `open()` and fall back to
a fixed mock reading if that fails for any reason (no `/dev/i2c-1`, no chip
at the expected address, wrong bus). That's deliberate, same reasoning as the
injectable I/O boundaries on the Node side (`CLAUDE.md`): `pi_client` should
run and be testable on a laptop with no Pi attached, not just on the device.
The one exception is fall detection, which switches itself off on a mocked
IMU — a detector fed a constant has never had the chance to fire.

## Setup

```bash
cd ..
source .venv/bin/activate       # or .venv\Scripts\activate on Windows
pip install -e pi               # or -e "pi[fall]" for fall detection
```

Needs `ffmpeg` on PATH for audio (same as the laptop device client).

## Tests

```bash
pip install -e "pi[fall,test]"
cd pi && python -m pytest
```

The parity tests stream recorded SisFall trials through the detector and
check every event against `SisFall_model/src/predict.py` on the whole file
(same window, same probability). They skip when the dataset (not in git,
729 MB) or the artifact is absent; the rest do not.

The wake tests (`test_wake_*.py`, `test_voice.py`) need `pi[wake,voice]` and
drive the detector, the gate and enrolment with scripted scores, so they need
no model. Two use the real speaker model when it is in `pi/models/`. One of
those compares our CAM++ features with sherpa-onnx's own extractor, and runs
only with `SHERPA_PYTHON` pointing at an interpreter that has sherpa-onnx,
and is a strict xfail: cosine 0.87 to 0.97, not 1.0, for a reason not yet
found (see `pi_client/voice/embedder.py`).

## Running

```bash
DEVICE_TOKEN=<token from /devices/pair> \
  python -m pi_client.main --url ws://<backend-host>:8080 --mic default
```

`DEVICE_TOKEN` (or `--device-token`) is the token the safety service returned
when this Pi was paired. The backend opens the session as the device's owner
and refuses a hello without one, unless it runs with `DEV_TRUSTED_UID` for
local work, where `--uid` is believed as sent.

`--mic` is the ALSA device name (`arecord -L` to list them). `--no-sensors`
skips the IMU/climate polling loop. See `--help` for the rest — rates and
frame size default to the same env vars the backend reads
(`ASR_SAMPLE_RATE`, `TTS_SAMPLE_RATE`, `DEVICE_FRAME_MS`), so pointing both
ends at the same `.env` keeps them in agreement.

## Verifying without a Pi

```bash
python -c "from pi_client.sensors.imu import Imu; i = Imu(); i.open(); print(i.read())"
python -c "from pi_client.sensors.climate import Climate; c = Climate(); c.open(); print(c.read())"
```

Both print a mocked reading (`mocked=True`) off-device. The WS handshake
(`hello` → `ready`) works against a running backend the same way regardless
of platform — only the audio capture/playback and sensor reads need real
Pi hardware.
