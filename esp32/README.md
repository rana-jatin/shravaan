# esp32/ — the companion on an ESP32-S3

An Arduino sketch that is a device in the same sense as `pi/`: it opens the
voice socket on `backend`, streams the microphone up while it is woken, plays
the reply on a speaker, and every two seconds sends what its sensors measured.
The phone's Health tab shows those readings (`VITE_SENSORS=device`), and its
Voice tab wakes it ("Companion device", see [Talking to it](#talking-to-it)).

```
ESP32-S3 ──ws──▶ backend (npm run dev, :8080) ──▶ sensors capability (24 h, in-process)
                                                        │
phone (mobile app, :5174) ──GET /api/cap/sensors/readings┘  every 2 s, as VITE_UID
```

The wire format is `protocol/src/device.ts`: `hello`, 16 kHz PCM up, 24 kHz
PCM down, and `telemetry`. Nothing here is an npm package.

> Voice and telemetry are reported working on hardware. That verifies the
> connection path, not sensor accuracy or long-run stability. Check the Serial
> monitor below and validate the sensor values before relying on them.

## What it measures

| Sensor | Bus | Sent as | Notes |
|---|---|---|---|
| MAX30102 #1 | I2C 0 (SDA 41, SCL 42) | `heart_rate_bpm`, `spo2_percent` | Maxim's algorithm, 4 s window, recomputed each second |
| MAX30102 #2 | I2C 1 (SDA 8, SCL 9) | `pulse_rate_bpm` (and SpO₂ if #1 has none) | Same address 0x57, hence its own bus |
| Temperature at 0x48 | I2C 0 | `temperature_c` | TMP117 detected by its ID register; otherwise read as MAX30205/TMP102/LM75 |
| INMP441-style I2S mic | WS 4, BCLK 5, DIN 6 | binary frames | 16 kHz, mono |
| MAX98357A-style I2S amp | DOUT 7, BCLK 15, LRCK 16 | (plays) | 24 kHz; the speaker goes on SPK+/SPK- only |

No finger on a pulse sensor means that reading is **left out** of the message.
It is never sent as 0, and the phone shows "—". The MPU-6050 (I2C 0, 0x68 or 0x69)
is sent as `accel_*_g` and `gyro_*_dps`, all six or none, and the phone's Motion
card shows the newest sample. The chip runs at ±16 g, ±2000 °/s and 200 Hz through
its FIFO (SisFall's ranges, so the fall model can score it); only the newest frame
goes out in telemetry. Set `MOTION_CSV_TO_SERIAL` to print every frame to Serial
at 921600 baud and record one for `SisFall_model/src/predict.py --fs 200`. Steps still need a step counter running here at
~50 Hz (`mobile/src/services/steps.ts` is the one to port).

**Every frame also goes to the server**, as `motion` every quarter second
(about 3 KB/s), while the board is connected and whether or not its microphone
is open. That is the stream the fall model reads. The model cannot run on this
chip, so it runs on the laptop, in its own process. See "Fall detection" below.

## Fall detection

The SisFall model runs in `python -m pi_client.fall.serve` on the laptop. The
server forwards each board's `motion` stream to it, and that process runs the
Pi's own streaming detector on the frames, with the same preprocessing.

1. Once: `pip install -e "pi[fall]"` (scikit-learn is pinned to the version the
   artifact was trained with, and the service refuses any other).
2. Start it, from `pi/`:
   ```
   python -m pi_client.fall.serve            # http://127.0.0.1:8790
   ```
   It finds `SisFall_model/models/fall_detector_v1.joblib` by itself.
3. In the server's `.env`, add `FALL_DETECTOR_URL=http://127.0.0.1:8790`, then
   `npm run dev`. The boot log says `fall detection ARMED`. When the board
   connects, it says `fall detection streaming`, and the service says
   `stream started`.
4. **Check the axes.** About a second into each stream the service logs
   `resting gravity`. Standing upright with the board worn at the waist, it
   should say `"axis": "-y", "ok": true`. If it does not, restart the service
   with `--axis-map` (e.g. `--axis-map=-z,x,y`) until it does. The model was
   trained in SisFall's axes, and a board mounted any other way is a different
   signal to it.

**A detected fall is a log line and a row on the phone, and nothing else.** The
service logs `FALL detected` with the model's probability, and the server logs
`FALL detected` with the person and the time. The phone's Health tab
(`VITE_SENSORS=device`) has a "Fall detector" card: whether the detector is
watching this board, and each fall in the last day with its time. Without
`FALL_LOG_PATH` those falls live in the server's memory and a restart forgets
them. With it (e.g. `FALL_LOG_PATH=data/falls.jsonl`, which is
`backend/data/falls.jsonl` under `npm run dev`), each fall is also appended to
that file as a line of JSON, and the last day is read back at boot. Nobody is
told, and the board does not ask anybody whether they are all right. The model was measured on SisFall
recordings, not on this board. Wear it for an ordinary hour and count the
events before anything is built on them.

If the service is not running, the server logs `fall detector not answering`
once, and `fall detector answering again` when it is back. Voice and telemetry
are not affected either way.

### Running the fall service on a public address (Render web service)

It has no login of its own, and `POST /v1/calibration` on it accepts a higher
threshold, so on an address strangers can reach it needs a secret. Make one
(`openssl rand -hex 24`) and set it as `FALL_DETECTOR_TOKEN` on BOTH the fall
service and the backend. The service then answers `401` to everything but a bare
`/health` (point Render's health check there: it returns `{"ok": true}` and
nothing else), and **refuses to start** on a non-loopback `--host` without it.
Start command: `python -m pi_client.fall.serve --host 0.0.0.0 --port $PORT`.
Set the backend's `FALL_DETECTOR_URL` to the service's `https://` address.

### Recalibrating the threshold on this board

Only with the wearer's agreement. Start the service with somewhere to keep
the clips:

```
python -m pi_client.fall.serve --calibrate calibration     # pi/calibration, ignored by git
```

It keeps **only the seconds around each moment the model flags as a fall**:
from 3 s before the flagged window to 5 s after, as
`calibration/round-NNNN/*.csv`, which
`python SisFall_model/src/predict.py --input FILE --fs 200` reads as it is.
Between flags nothing is written; it only counts how long it has watched.
After every 15 minutes of watching (`--calibrate-after`) it scores that
round's clips again with the model's own code. If a higher threshold from
`SisFall_model/models/threshold_sweep.csv` would stop flagging them, the
phone's Health tab gets a "Recalibrate the fall detector?" card. It lists the
flagged moments and the cost, which is the share of SisFall's falls still
found. Nothing changes until someone taps "None was a fall: recalibrate".
"Keep" leaves the threshold alone, and that round is never used to raise it.

The threshold only ever goes up, and never past the sweep's highest row
(0.999). An accepted one comes back after a restart, for the same model. A
round in which the threshold flagged nothing changes nothing and asks nobody
(over hours of watching it allows one flagged moment an hour, the rate the
threshold was trained for). So does a round the model flags even at 0.999,
which is set aside, because no threshold can fix that; retraining can, and
those clips are what it would use.

## Arduino setup

1. Arduino IDE → Boards Manager → **esp32 by Espressif Systems, 3.x**
   (`ESP_I2S.h` exists only in 3.x).
2. Library Manager → **SparkFun MAX3010x Pulse and Proximity Sensor Library**
   (for `spo2_algorithm.h`).
3. Board: **ESP32S3 Dev Module**. If you use the native USB port, set
   *USB CDC On Boot: Enabled* or the Serial monitor stays empty.
4. Open `esp32/shravaan_s3/shravaan_s3.ino` and edit the block at the top:
   `WIFI_SSID`, `WIFI_PASSWORD`, `BACKEND_HOST` (the laptop's IP on the
   hotspot), and `PERSON_UID`.

## Connecting it (phone hotspot)

The phone is the Wi-Fi access point. The laptop and the ESP32 both join it,
and the phone's browser opens the app the laptop serves.

1. **Hotspot on**, then join it from the laptop. Find the laptop's address:
   `ipconfig` → *Wireless LAN adapter Wi-Fi* → IPv4 (e.g. `192.168.43.100`).
   That goes in `BACKEND_HOST` and in `mobile/.env.local` below.
2. **Server** (`.env` at the repo root):
   ```
   DEV_TRUSTED_UID=true          # the ESP32 has no device token
   DEVICE_SENSORS_ENABLED=true   # keep telemetry for the phone
   DEVICE_SENSORS_TOOL=true      # optional: let the voice model ask for fresh readings
   TAP_TO_TALK_ENABLED=true      # let the phone's Voice tab wake the board
   FALL_DETECTOR_URL=http://127.0.0.1:8790  # optional: see "Fall detection"
   # DEVICE_TOKEN_SECRET must be unset (never both)
   ```
   Then `npm run dev`. The boot log lists `GET /api/cap/sensors/readings`,
   `GET /api/cap/talk/status` and `POST /api/cap/talk/wake` under
   "capability routes".
3. **Windows firewall**: the first run asks whether Node may accept
   connections. Allow it on *Private* networks, and make sure the hotspot's
   network is marked Private, or the ESP32 and the phone cannot reach :8080 or
   :5174.
4. **Mobile app** (`mobile/.env.local`):
   ```
   VITE_BACKEND_HTTP_BASE=http://192.168.43.100:8080
   VITE_BACKEND_WS_BASE=ws://192.168.43.100:8080
   VITE_SENSORS=device
   VITE_UID=shravaan-s3-01       # the same string as PERSON_UID in the sketch
   ```
   `npm run mobile`, then open `http://192.168.43.100:5174` on the phone and
   go to the Health tab. Vite reads `.env.local` at start, so restart it after
   editing.
5. **Flash the ESP32** and open the Serial monitor at 115200.

`DEVICE_SENSORS_TOOL` is optional and off by default. When enabled, the voice
model gets a `device_readings` tool, and calls it when somebody asks "what is
my heart rate?". The tool returns the latest values only if the telemetry
arrived in the last 10 seconds, as number, unit and time, marked as the
device's estimate. Nothing is added to the prompt on other turns, so the model
cannot bring a reading up unprompted. A turn that asks takes one extra model
round. The two-second heartbeat itself never opens ASR or calls Sarvam, and
typed mobile chat does not get the tool. (This was `DEVICE_SENSORS_IN_PROMPT`;
the old name set to `true` now refuses to boot and names the new one.)

## First boot: what the Serial monitor should say

```
Temperature sensor: TMP117                       (or the MAX30205 family)
Motion sensor: MPU at 0x68 (WHO_AM_I 0x68), +-16 g +-2000 deg/s, 200 Hz FIFO
Motion first read: accel 0.012 -0.998 0.041 g (about 1 g in total when still)
pulse_1: found; pulse_2: found; temperature: found
Wi-Fi: connected; IP: 192.168.43.57; backend: waiting; mic: asleep; motion: starting
Wi-Fi: connected; IP: 192.168.43.57; backend: ready; mic: asleep; motion: 200 Hz, gaps: 0 chip, 0 send
WebSocket connected; waiting for ready
Backend ready
{"type":"telemetry","heart_rate_bpm":74,"spo2_percent":97,"temperature_c":33.81}  | p1 finger ir=142318 red=118402 algo=75/97  | p2 no-finger ir=1204 red=980
```

After each report, one entry per pulse sensor: whether a finger is on it,
its raw light levels (these stay on the device), and `algo=bpm/SpO2`, the
algorithm's newest answer (-1 for none). A heart rate or SpO₂ is reported
only once three answers in a row agree (within 15 bpm, or 4 %), so a
shaky finger shows `algo=` jumping and nothing in the message. That is on
purpose.

- **`MISSING`** for a sensor: check its wiring and that it has power. The rest
  still work.
- **`motion:`** on the status line is the rate the MPU's stream actually
  reached in the last 5 s. The fall model wants **200 Hz**. The gaps are
  totals since boot, so what matters is whether they keep rising:
  - **`chip`**: the MPU's FIFO overflowed, because the sensor task did not
    drain it for 425 ms. Rising means that task is starved: something on
    core 0 is holding it, or the I2C bus is failing.
  - **`send`**: the board could not send for 2 s while it was streaming, and
    dropped what it had queued. That is nearly always Wi-Fi: a send on a
    stalled link waits up to ~10 s. It goes with `Wi-Fi dropped` or
    `Disconnected` lines, and the fall service logs `stream has a hole`.
    Move the board closer to the hotspot. A gap now and then costs the
    detector a few seconds while it refills its 2 s window.

  Time spent waiting for the laptop (`Backend not reachable`) is not a gap:
  nothing was streaming then. `motion: none` with
  `did not keep +-16 g / +-2000 deg/s` above it means the chip refused the
  ranges, and motion is left out rather than sent 8 times too large.
  `no MPU-6050 found` is wiring.
- **`Backend not reachable`**: wrong `BACKEND_HOST`, the server is not running,
  or the firewall (step 3).
- **The log stops mid-line and the port disconnects**: the board restarted.
  Reopen the Serial Monitor; the second line after a restart is
  `Last reset: ...`. **BROWNOUT** means the supply dipped, almost always the
  speaker and Wi-Fi together on a weak USB port or cable. Use a better
  cable or a powered hub, or feed the amplifier separately. **CRASH** or
  **WATCHDOG**: paste the lines from just before the restart.
- **`Disconnected: ...`** says why each connection ended, and the board
  reconnects 5 s later. `no answer to a ping in 10 s` is a link that died
  silently. `Wi-Fi dropped, reason N`: 200 is lost beacons (too far from the
  phone), 201 the hotspot is gone, and 2, 15, 202 or 204 the password or WPA3
  (set the hotspot to WPA2/WPA3).
- **`Session closed: ... unauthorized`**: the server runs `DEVICE_TOKEN_SECRET`
  instead of `DEV_TRUSTED_UID=true`.
- **`finger` but no `heart_rate_bpm`**: the first value takes about 7
  seconds of a still finger. Read `algo=`:
  - **Jumping (57, 187, 107...)**: the finger is moving or pressed too hard.
    Rest it lightly with no pressure, keep the hand still, and shade the
    sensor from room light. A strip of tape or a velcro band helps more
    than anything in the code.
  - **`SATURATED`**: too much light. Lower `LED_AMPLITUDE` (try `0x24`).
  - **`ir=` under about 80000 with a finger on**: too little. Raise
    `LED_AMPLITUDE` (try `0x5f`).
  - **Steady bpm but SpO₂ far below the other sensor's**: that module's
    LEDs may be swapped (some clones put IR on LED1). Swap `red` and `ir` in
    `drainPulse`.
- **`temperature_c` printed but nothing on the phone**: the value is outside
  25–45 °C, which the server drops as no person's temperature. A sensor in
  open air reads room temperature and shows that. It has to touch skin to
  mean anything.

## Manual connection checks (no Sarvam usage)

The board sends a small `telemetry` heartbeat every two seconds over its
existing WebSocket. The server answers these checks from that heartbeat; they
do not open the microphone, start a voice session, or call Sarvam.

From PowerShell on the laptop, replace `<BACKEND_HOST>` with the laptop's
hotspot IP:

```powershell
curl.exe http://<BACKEND_HOST>:8080/healthz
curl.exe http://<BACKEND_HOST>:8080/readyz
curl.exe -H "X-Claimed-Uid: shravaan-s3-01" http://<BACKEND_HOST>:8080/api/cap/sensors/status
```

`/healthz` and `/readyz` only check the server. `/api/cap/sensors/status`
checks the ESP32 specifically and requires `DEVICE_SENSORS_ENABLED=true`; its
`connected` value is true while the last telemetry was received within 10
seconds. It returns `never_seen` before the first heartbeat and `stale` after
the heartbeat ages out. Under `DEVICE_TOKEN_SECRET`, use the device's
`Authorization: Bearer <device-token>` header instead of `X-Claimed-Uid`.
Poll the status URL every few seconds to watch it continuously; the heartbeat
is sent regardless of whether a finger is on either sensor.

On the phone, the header chip says **Connected** while telemetry arrives, and
**Not connected** ten seconds after it stops. If it says not connected from
the start, the browser console names the reason: usually a 404 (the server is
missing `DEVICE_SENSORS_ENABLED=true`) or a `VITE_UID` that differs from
`PERSON_UID`.

## Talking to it

The microphone is off until something wakes it. The hello says
`listen: "on_wake"`, and the board streams only between the server's `listen`
and its `sleep`, which the Serial monitor prints as `Listening` and `Asleep`.

1. In the app's **Voice** tab, choose **Companion device** at the top. The
   switch appears only when the server has `TAP_TO_TALK_ENABLED=true`. The
   tab's own call closes, so the laptop and the board never both answer.
2. Tap the mic. The board prints `Listening` and the tab says so. Speak to the
   board, and it answers on its own speaker.
3. Tap the button again (it shows a stop square while the board listens) and
   the board's mic goes off **at once**: the server says `sleep`, the board
   prints `Asleep` and stops sending audio, even mid-sentence. Switching back to
   **This device** does the same. Left alone, the server puts it to sleep
   anyway after `LISTEN_IDLE_MS` (10 s) of quiet, counted from the end of its
   reply. Tap again for the next question.

A reminder wakes it too, so the answer is heard. **This device** on the same
switch is the laptop's (or phone's) own microphone and speaker, as before, and
leaves the board asleep. Nothing the board hears comes back to the tab: the
server tells it whether the board is listening, never what it heard.

## What this does not do

- **Readings never reach the safety service**, so its anomaly bands and its
  alerts to the family never see them. They live on the voice server for 24
  hours and are gone on restart. See `ai/src/capabilities/sensors.ts`.
- **Not clinical.** A finger-clip PPG through a reference algorithm, with
  thresholds chosen by judgement. The phone says "sensor measurements, not
  clinical ones", and that is all they are.
- **Half duplex.** The mic is muted while the speaker plays and for 400 ms
  after, so you cannot interrupt it by talking.
- **No wake word.** Saying anything to a sleeping board does nothing. A tap on
  the phone wakes it, or a reminder does.
