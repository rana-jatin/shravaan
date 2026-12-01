// Shravaan on an ESP32-S3: microphone in, speaker out, and the sensors the
// phone's Health tab shows. See ../README.md for wiring, libraries and setup.
//
// WHAT GOES ON THE WIRE is protocol/src/device.ts: 16 kHz linear16 PCM up,
// 24 kHz linear16 PCM down, a `hello` to open, and a `telemetry` every two
// seconds with what the sensors measured. A reading the device did not take
// is left out of the message, never sent as 0. And a `motion` every quarter
// second with every frame the MPU-6050 sampled, for the fall model, which
// runs on the laptop (pi_client.fall.serve) because it cannot run here.
//
// THE MICROPHONE STREAMS ONLY WHEN THE SERVER SAYS `listen`, and stops on
// `sleep`. The hello asks for that (`listen: "on_wake"`). This board has no
// wake word, so what wakes it is a tap on the phone's Voice tab in "Companion
// device" mode (ai/src/capabilities/talk.ts), or a reminder, which opens the
// ear for the answer. The server puts it back to sleep after LISTEN_IDLE_MS
// of quiet. Streaming all day instead would have it answer whatever the
// laptop's own call answered, in the same room, and bill Sarvam all day.
//
// HEART RATE AND SpO2 ARE COMPUTED HERE, from 4 seconds of PPG at 25 samples
// a second, by Maxim's reference algorithm as SparkFun ships it
// (spo2_algorithm.h, "SparkFun MAX3010x Pulse and Proximity Sensor Library").
// Sampling runs in its own task so a long reply on the speaker does not
// starve it: the sensor's FIFO holds 32 samples, about 1.3 s.
//
// Voice and telemetry are reported working on hardware. That verifies the
// link, not sensor accuracy or long-run stability; see README, "First boot".
//
// THE MOTION STREAM HAS NOT RUN ON HARDWARE IN THIS FORM. The sketch that did
// run left the MPU-6050 at its power-on ranges (+-2 g, +-250 deg/s) and read
// it from a software timer, about 15 times a second. One of its readings was
// gyro_y -250.137, which is -32768 / 131: the chip's rail, so that axis was
// clipped. The version of this file before it had the right ranges and rate
// but never decoded a sample (see be16). This one sets the ranges and rate the
// fall model was trained on (below), decodes them, and keeps that sketch's I2C
// speed, which is what worked on this board. The 5-second status line prints
// the rate the stream actually got.

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <Wire.h>
#include <ESP_I2S.h>
#include <freertos/stream_buffer.h>
#include <mbedtls/base64.h>
#include <time.h>
#include <esp_system.h>
#include <math.h>
#include "spo2_algorithm.h"  // SparkFun MAX3010x library

// ── EDIT THESE ───────────────────────────────────────────────────────────────
// The same 2.4 GHz Wi-Fi the laptop is on (or the phone's hotspot, with the
// laptop joined to it too). The ESP32 cannot join a 5 GHz network.
const char WIFI_SSID[] = "hotspot";
const char WIFI_PASSWORD[] = "12345678";
// The laptop running `npm run dev`: `ipconfig` on the laptop, "Wireless LAN
// adapter Wi-Fi", IPv4 Address. Never "localhost": on the ESP32 that is itself.
const char BACKEND_HOST[] = "shravaan.onrender.com";
const uint16_t BACKEND_PORT = 443;
const char BACKEND_PATH[] = "/";  // every path that is not /chat or /events is the device socket
const bool BACKEND_USE_TLS = true;  // true for wss://; supply a trusted CA below.
// PEM root CA for wss://. Never use setInsecure(). This is GlobalSign Root CA,
// the root of Render's chain (leaf -> GTS WE1 -> GTS Root R4 -> this), checked
// with `openssl s_client -CAfile` on 2026-11-29. It EXPIRES 2028-01-28.
const char BACKEND_CA_CERT[] = R"EOF(
-----BEGIN CERTIFICATE-----
MIIDdTCCAl2gAwIBAgILBAAAAAABFUtaw5QwDQYJKoZIhvcNAQEFBQAwVzELMAkG
A1UEBhMCQkUxGTAXBgNVBAoTEEdsb2JhbFNpZ24gbnYtc2ExEDAOBgNVBAsTB1Jv
b3QgQ0ExGzAZBgNVBAMTEkdsb2JhbFNpZ24gUm9vdCBDQTAeFw05ODA5MDExMjAw
MDBaFw0yODAxMjgxMjAwMDBaMFcxCzAJBgNVBAYTAkJFMRkwFwYDVQQKExBHbG9i
YWxTaWduIG52LXNhMRAwDgYDVQQLEwdSb290IENBMRswGQYDVQQDExJHbG9iYWxT
aWduIFJvb3QgQ0EwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDaDuaZ
jc6j40+Kfvvxi4Mla+pIH/EqsLmVEQS98GPR4mdmzxzdzxtIK+6NiY6arymAZavp
xy0Sy6scTHAHoT0KMM0VjU/43dSMUBUc71DuxC73/OlS8pF94G3VNTCOXkNz8kHp
1Wrjsok6Vjk4bwY8iGlbKk3Fp1S4bInMm/k8yuX9ifUSPJJ4ltbcdG6TRGHRjcdG
snUOhugZitVtbNV4FpWi6cgKOOvyJBNPc1STE4U6G7weNLWLBYy5d4ux2x8gkasJ
U26Qzns3dLlwR5EiUWMWea6xrkEmCMgZK9FGqkjWZCrXgzT/LCrBbBlDSgeF59N8
9iFo7+ryUp9/k5DPAgMBAAGjQjBAMA4GA1UdDwEB/wQEAwIBBjAPBgNVHRMBAf8E
BTADAQH/MB0GA1UdDgQWBBRge2YaRQ2XyolQL30EzTSo//z9SzANBgkqhkiG9w0B
AQUFAAOCAQEA1nPnfE920I2/7LqivjTFKDK1fPxsnCwrvQmeU79rXqoRSLblCKOz
yj1hTdNGCbM+w6DjY1Ub8rrvrTnhQ7k4o+YviiY776BQVvnGCv04zcQLcFGUl5gE
38NflNUVyRRBnMRddWQVDf9VMOyGj/8N7yy5Y0b2qvzfvGn9LhJIZJrglfCm7ymP
AbEVtQwdpf5pLGkkeB6zpxxxYu7KyJesF12KwvhHhm4qxFYxldBniYUr+WymXUad
DKqC5JlR3XC321Y9YeRq4VzW9v493kHMB65jUr9TU/Qr6cf9tveCX4XSQRjbgbME
HMUfpIBvFSDJ3gyICh3WZlXi/EjJKSZp4A==
-----END CERTIFICATE-----
)EOF";
// WHO THIS DEVICE BELONGS TO. The server believes it only under
// DEV_TRUSTED_UID=true, and the phone sees these readings only when its
// VITE_UID is this same string.
const char PERSON_UID[] = "shravaan-s3-01";
// ─────────────────────────────────────────────────────────────────────────────

// I2S microphone and amplifier (speaker is connected ONLY to amplifier SPK+/SPK-).
constexpr int MIC_WS = 4, MIC_BCLK = 5, MIC_DIN = 6;
constexpr int AMP_DOUT = 7, AMP_BCLK = 15, AMP_LRCK = 16;
// Two MAX30102 modules both use address 0x57; keep them on separate I2C buses.
// Bus 0 also carries the temperature sensor.
constexpr int SDA0 = 41, SCL0 = 42, SDA1 = 8, SCL1 = 9;
constexpr uint8_t TMP_ADDR = 0x48, MAX_ADDR = 0x57;
// MPU-6050 on bus 0 too (AD0 low is 0x68, AD0 high 0x69; both are tried).
constexpr uint8_t MPU_ADDRS[] = {0x68, 0x69};
// The MPU samples itself at 200 Hz into its own FIFO and the sensor task only
// drains it, because the SisFall fall model was trained on a 200 Hz stream and
// a timer in software cannot hold a 5 ms period beside Wi-Fi and audio. Ranges
// are SisFall's too (ADXL345 +-16 g, ITG3200 +-2000 deg/s): the chip's +-2 g
// and +-250 deg/s defaults clip a fall, and clipping in that dataset was
// class-correlated (23.3% of fall trials, 0.5% of ADL). Same settings as
// pi/pi_client/sensors/imu.py; keep the two in step.
constexpr float MPU_ACCEL_LSB_PER_G = 2048.0f, MPU_GYRO_LSB_PER_DPS = 16.4f;
constexpr size_t MPU_FRAME_BYTES = 12;  // ax ay az gx gy gz, 2 bytes each, no temperature
// 85 whole frames and 4 bytes: 425 ms at 200 Hz. Not a whole number of frames,
// which is why a full FIFO is also a misaligned one.
constexpr size_t MPU_FIFO_BYTES = 1024;
// One Wire read is capped by its 128-byte buffer: 8 frames of 12 bytes.
constexpr size_t MPU_READ_FRAMES = 8;
// true: print every 200 Hz sample to Serial as `M,<n>,ax,ay,az,gx,gy,gz` (g and
// deg/s) so a recording can be scored with SisFall_model/src/predict.py. That
// is ~8 KB/s, so Serial runs at 921600 while it is on. Keep only those lines:
//   grep '^M,' log.txt | cut -d, -f3- > rec.csv     (then add the header
//   ax,ay,az,gx,gy,gz, and run predict.py --input rec.csv --fs 200)
// A gap in <n> is a dropped sample, and `M,GAP` marks a FIFO overflow.
constexpr bool MOTION_CSV_TO_SERIAL = false;
// EVERY FRAME ALSO GOES TO THE SERVER, as `motion`, MOTION_BATCH_MS at a time,
// whether or not the microphone is open: a fall does not wait for a wake. The
// server's `fall` capability hands the stream to the SisFall model running in
// `python -m pi_client.fall.serve` on the laptop (FALL_DETECTOR_URL), which
// cannot run on this chip. The frames go as the FIFO gave them, 12 bytes each,
// so they are decoded by the same function the Pi decodes its own FIFO with.
// 2.4 KB a second, 3.2 KB as base64: a tenth of what the microphone sends.
constexpr uint32_t MOTION_BATCH_MS = 250;
// How far behind sending may fall: two seconds, protocol/src/device.ts
// MAX_MOTION_FRAMES. A reply on the speaker holds the loop, which still sends
// between blocks of audio. Beyond this the queue is dropped and the stream
// starts again at seq 0, which the model's side reads as a hole and starts its
// detector again rather than score a window across it.
constexpr size_t MOTION_QUEUE_FRAMES = 400;
constexpr int MOTION_HZ = 200;  // what startMotionFifo() sets; the model takes nothing else

// Pulse sensor 1 reports heart rate and SpO2. Pulse sensor 2 reports the
// second pulse rate, and stands in for sensor 1's heart rate and SpO2 when
// sensor 1 has none.
constexpr uint32_t TELEMETRY_EVERY_MS = 2000;
// Below this IR level there is no finger on the sensor. SparkFun's examples
// use 50000 at this LED current; the sketch that ran on this board used 25000,
// and this keeps it. The Serial log's ir= with a finger on and with none is
// what should set it. Judgement, not calibration.
constexpr uint32_t FINGER_IR = 25000;
// A finger counts as lifted only after this many samples in a row below
// FINGER_IR, about half a second. One dim sample is a finger shifting, and
// treating it as a lift threw away four seconds of signal every time a hand
// moved (seen on hardware: finger1 flipping 1, 0, 1, 0 two seconds apart).
constexpr int FINGER_LOST_AFTER = 12;
// The 18-bit ADC's full scale is 262143. At or near it the pulse is clipped
// flat, and nothing computed from it means anything.
constexpr uint32_t SATURATED_IR = 260000;
// Both LEDs' current, 0.2 mA a step: 0x3C is about 12 mA. Raise it if the
// Serial log shows ir= under about 80000 with a finger on; lower it if it
// says SATURATED.
constexpr uint8_t LED_AMPLITUDE = 0x28;  // was 0x3c: pulse 1 read ir=230k-251k, near the 262k clip, and its answers swung 51..166
// The algorithm misses beats on a moving finger. A value it gave within this
// long is still reported, so the phone does not flicker between 72 and "--".
constexpr uint32_t HOLD_MS = 8000;
// What the algorithm returns outside these is noise, not a reading. These are
// NOT clinical limits; the server applies the safety service's own.
constexpr int32_t BPM_MIN = 30, BPM_MAX = 220, SPO2_MIN = 70;
// A value is reported only once the algorithm's last STEADY_OF answers agree
// within these. On a moving or badly pressed finger it said 57 and then 187
// two seconds apart (seen on hardware), and showing either is worse than
// showing nothing. Judgement, not calibration.
constexpr int STEADY_OF = 3;
constexpr int32_t BPM_SPREAD = 15, SPO2_SPREAD = 4;

TwoWire sensorBus(0), pulseBus(1);
I2SClass mic, amplifier;
// Set by the server's play_media, cleared by stop_media: what is coming down
// the socket is music. A spoken reply gates the microphone for 400 ms after its
// last sample (our own voice, heard back); music must not, or "stop" is never
// heard. The volume the server plays it at is what keeps the echo down.
volatile bool mediaOn = false;
WiFiClient localClient;
WiFiClientSecure secureClient;
Client *socketClient = nullptr;
bool backendReady = false;
// Between the server's `listen` and its `sleep`. Never set by anything here:
// every connection starts asleep, and only the server opens the ear.
bool listening = false;
bool micReady = false, amplifierReady = false;
unsigned long lastAudioMs = 0, lastTelemetryMs = 0, lastWifiAttemptMs = 0;
unsigned long lastSocketAttemptMs = 0, lastStatusMs = 0, lastMotionSendMs = 0;
// A ping every 15 s, and no pong within 10 s is a dead link. A phone hotspot
// can drop a connection without either end hearing it close, and TCP on its
// own takes minutes to notice (seen on hardware: readings stopped, and the
// disconnect came minutes later).
constexpr uint32_t PING_EVERY_MS = 15000, PONG_WITHIN_MS = 10000;
unsigned long lastPingMs = 0;
bool awaitingPong = false;
int32_t micRaw[320];  // 20 ms of 32-bit I2S at 16 kHz
int16_t micPcm[320];

// ── types, BEFORE THE FIRST FUNCTION ────────────────────────────────────────
// The Arduino IDE writes a prototype for every function and inserts them all
// just above the first function in the file. A type that a function takes
// must therefore be declared above that point, or the prototype names a type
// that does not exist yet ("'Pulse' was not declared in this scope").

constexpr int WINDOW = 100;  // 4 s at 25 samples a second: what the algorithm expects
static_assert(WINDOW == BUFFER_SIZE, "spo2_algorithm.h expects BUFFER_SIZE samples");

struct Pulse {
  TwoWire *bus;
  const char *name;
  bool present;
  uint32_t ir[WINDOW], red[WINDOW];
  int filled;  // samples in the window
  int fresh;   // samples since the last computation
  bool finger;
  int lowRun;  // samples in a row below FINGER_IR
  int32_t bpm, spo2;       // the last steady values
  uint32_t bpmAt, spo2At;  // millis() of the last steady value, 0 for none
  int32_t bpmSeen[STEADY_OF], spo2Seen[STEADY_OF];  // the algorithm's recent answers, newest last
  int nBpm, nSpo2;
  // For the Serial log only. Raw light levels never leave the device.
  uint32_t lastIr, lastRed;
  int32_t rawBpm, rawSpo2;  // the algorithm's newest answer, -1 for none
};

Pulse pulse1 = {&sensorBus, "pulse_1"}, pulse2 = {&pulseBus, "pulse_2"};

// What the Serial log says about one pulse sensor.
struct Seen {
  uint32_t ir = 0, red = 0;
  int bpm = -1, spo2 = -1;
  bool finger = false;
};

// What the sensor task hands the loop.
struct Readings {
  float bpm1 = NAN, spo21 = NAN, bpm2 = NAN, spo22 = NAN, tempC = NAN;
  // MPU-6050: g and degrees per second. NAN for all six when not read.
  float ax = NAN, ay = NAN, az = NAN, gx = NAN, gy = NAN, gz = NAN;
  Seen p1, p2;
};

// ── I2C ─────────────────────────────────────────────────────────────────────
// Every I2C transfer happens in sensorTask, so the two buses need no lock.

bool readRegister(TwoWire &bus, uint8_t addr, uint8_t reg, uint8_t *data, size_t count) {
  bus.beginTransmission(addr);
  bus.write(reg);
  if (bus.endTransmission(false) != 0 || bus.requestFrom(addr, (uint8_t)count) != count) return false;
  for (size_t i = 0; i < count; ++i) data[i] = bus.read();
  return true;
}

bool writeRegister(TwoWire &bus, uint8_t addr, uint8_t reg, uint8_t value) {
  bus.beginTransmission(addr);
  bus.write(reg);
  bus.write(value);
  return bus.endTransmission() == 0;
}

// ── pulse (MAX30102) ────────────────────────────────────────────────────────

bool initPulse(Pulse &p) {
  uint8_t part = 0;
  if (!readRegister(*p.bus, MAX_ADDR, 0xFF, &part, 1) || part != 0x15) return false;
  writeRegister(*p.bus, MAX_ADDR, 0x09, 0x40);  // reset
  for (int i = 0; i < 20; ++i) {
    uint8_t mode = 0x40;
    delay(5);
    if (readRegister(*p.bus, MAX_ADDR, 0x09, &mode, 1) && !(mode & 0x40)) break;
  }
  writeRegister(*p.bus, MAX_ADDR, 0x02, 0x00);  // no interrupts
  writeRegister(*p.bus, MAX_ADDR, 0x03, 0x00);
  writeRegister(*p.bus, MAX_ADDR, 0x04, 0x00);  // empty the FIFO
  writeRegister(*p.bus, MAX_ADDR, 0x05, 0x00);
  writeRegister(*p.bus, MAX_ADDR, 0x06, 0x00);
  // Average 4, and roll over when full: after a stall the freshest samples
  // are the ones kept. 100 Hz averaged by 4 is the algorithm's 25 Hz.
  writeRegister(*p.bus, MAX_ADDR, 0x08, 0x50);
  writeRegister(*p.bus, MAX_ADDR, 0x0a, 0x27);  // 4096 nA range, 100 Hz, 411 us (18-bit)
  writeRegister(*p.bus, MAX_ADDR, 0x0c, LED_AMPLITUDE);  // red LED
  writeRegister(*p.bus, MAX_ADDR, 0x0d, LED_AMPLITUDE);  // IR LED
  writeRegister(*p.bus, MAX_ADDR, 0x09, 0x03);  // SpO2 mode: red and IR
  p.rawBpm = p.rawSpo2 = -1;
  return true;
}

// Adds `value` to `seen` (newest last). True, with their median in `steady`,
// once the last STEADY_OF answers agree within `spread`.
bool remember(int32_t *seen, int &n, int32_t value, int32_t spread, int32_t &steady) {
  if (n == STEADY_OF) {
    memmove(seen, seen + 1, (STEADY_OF - 1) * sizeof(int32_t));
    --n;
  }
  seen[n++] = value;
  if (n < STEADY_OF) return false;
  int32_t sorted[STEADY_OF];
  memcpy(sorted, seen, sizeof(sorted));
  for (int i = 1; i < STEADY_OF; ++i) {
    for (int j = i; j > 0 && sorted[j - 1] > sorted[j]; --j) {
      int32_t t = sorted[j];
      sorted[j] = sorted[j - 1];
      sorted[j - 1] = t;
    }
  }
  if (sorted[STEADY_OF - 1] - sorted[0] > spread) return false;
  steady = sorted[STEADY_OF / 2];
  return true;
}

void computePulse(Pulse &p) {
  int32_t spo2 = 0, bpm = 0;
  int8_t spo2Valid = 0, bpmValid = 0;
  maxim_heart_rate_and_oxygen_saturation(p.ir, WINDOW, p.red, &spo2, &spo2Valid, &bpm, &bpmValid);
  bool beat = bpmValid && bpm >= BPM_MIN && bpm <= BPM_MAX;
  // SpO2 comes from the same peaks as the heart rate. A window in which the
  // algorithm found no believable beat gives an SpO2 that is noise as well.
  bool oxygen = beat && spo2Valid && spo2 >= SPO2_MIN && spo2 <= 100;
  p.rawBpm = beat ? bpm : -1;
  p.rawSpo2 = oxygen ? spo2 : -1;
  uint32_t now = millis();
  if (now == 0) now = 1;
  int32_t steady = 0;
  if (beat && remember(p.bpmSeen, p.nBpm, bpm, BPM_SPREAD, steady)) { p.bpm = steady; p.bpmAt = now; }
  if (oxygen && remember(p.spo2Seen, p.nSpo2, spo2, SPO2_SPREAD, steady)) { p.spo2 = steady; p.spo2At = now; }
}

void addSample(Pulse &p, uint32_t red, uint32_t ir) {
  p.lastIr = ir;
  p.lastRed = red;
  if (ir < FINGER_IR) {
    if (p.lowRun < FINGER_LOST_AFTER) ++p.lowRun;
    // A shift, not a lift: leave this sample out and keep the window.
    if (p.lowRun < FINGER_LOST_AFTER) return;
    // Lifted: forget the window and what it said, so the next is all finger.
    p.finger = false;
    p.filled = p.fresh = 0;
    p.bpmAt = p.spo2At = 0;
    p.nBpm = p.nSpo2 = 0;
    p.rawBpm = p.rawSpo2 = -1;
    return;
  }
  p.lowRun = 0;
  p.finger = true;
  if (p.filled == WINDOW) {
    memmove(p.ir, p.ir + 1, (WINDOW - 1) * sizeof(uint32_t));
    memmove(p.red, p.red + 1, (WINDOW - 1) * sizeof(uint32_t));
    p.filled = WINDOW - 1;
  }
  p.ir[p.filled] = ir;
  p.red[p.filled] = red;
  ++p.filled;
  // Once a second, over the last four.
  if (p.filled == WINDOW && ++p.fresh >= 25) {
    p.fresh = 0;
    computePulse(p);
  }
}

void drainPulse(Pulse &p) {
  if (!p.present) return;
  uint8_t wr = 0, rd = 0, ovf = 0;
  if (!readRegister(*p.bus, MAX_ADDR, 0x04, &wr, 1) || !readRegister(*p.bus, MAX_ADDR, 0x06, &rd, 1)) return;
  int count = (wr - rd) & 0x1f;
  if (count == 0 && readRegister(*p.bus, MAX_ADDR, 0x05, &ovf, 1) && ovf) count = 32;  // full
  while (count > 0) {
    // The ESP32's Wire buffer is 128 bytes: 21 samples of 6 bytes at a time.
    int take = min(count, 21);
    uint8_t b[21 * 6];
    if (!readRegister(*p.bus, MAX_ADDR, 0x07, b, take * 6)) return;
    for (int i = 0; i < take; ++i) {
      // SpO2 mode: LED1 (red) then LED2 (IR), 18 bits each, MSB first.
      const uint8_t *s = b + i * 6;
      uint32_t red = (((uint32_t)s[0] << 16) | ((uint32_t)s[1] << 8) | s[2]) & 0x3ffff;
      uint32_t ir = (((uint32_t)s[3] << 16) | ((uint32_t)s[4] << 8) | s[5]) & 0x3ffff;
      addSample(p, red, ir);
    }
    count -= take;
  }
}

// ── temperature ─────────────────────────────────────────────────────────────
// 0x48 is a TMP117 (1/128 °C per bit) or a MAX30205, TMP102 or LM75
// (1/256 °C per bit as a 16-bit register). Reading one as the other is
// double or half, which the server then drops as no person's temperature. So
// ask: a TMP117 answers 0x0117 from register 0x0F.

bool tempPresent = false;
float tempLsbC = 1.0f / 256.0f;

void initTemperature() {
  uint8_t b[2];
  if (!readRegister(sensorBus, TMP_ADDR, 0x00, b, 2)) return;
  tempPresent = true;
  bool tmp117 = readRegister(sensorBus, TMP_ADDR, 0x0f, b, 2) && ((((b[0] << 8) | b[1]) & 0x0fff) == 0x117);
  tempLsbC = tmp117 ? 1.0f / 128.0f : 1.0f / 256.0f;
  Serial.printf("Temperature sensor: %s\n", tmp117 ? "TMP117" : "MAX30205/TMP102/LM75 family");
}

float readTemperature() {
  uint8_t b[2];
  if (!tempPresent || !readRegister(sensorBus, TMP_ADDR, 0x00, b, 2)) return NAN;
  return (int16_t)((b[0] << 8) | b[1]) * tempLsbC;
}

// ── motion (MPU-6050) ───────────────────────────────────────────────────────
// +-16 g (2048 LSB/g) and +-2000 deg/s (16.4 LSB/deg/s), 200 Hz through the
// FIFO. Acceleration includes gravity, so a board lying still reads about 1 g
// in total. The phone shows these as measured and draws no conclusion from them.
// Axes are the chip's own. SisFall's frame has gravity on -y when upright; the
// mapping from this board's mounting is done where the model runs, by the Pi's
// own function (`--axis-map` on pi_client.fall.serve), not here.

uint8_t mpuAddr = 0;
// Written by the sensor task on core 0, read by the status line on core 1.
// A 32-bit load is atomic here, and volatile keeps the read from being cached.
volatile uint32_t motionSeq = 0;   // frames drained since boot, for spotting gaps
// Samples lost, counted apart because the fixes are apart. A chip gap is the
// MPU's FIFO overflowing: the sensor task on core 0 did not drain it for 425 ms.
// A send gap is the queue overflowing while a stream was live: the loop on
// core 1 could not send for 2 s, which a stalled Wi-Fi write does (up to ~10 s
// in this core: 10 tries of a 1 s select). Either one leaves a hole the fall
// service logs ("stream has a hole"), and its detector starts again.
volatile uint32_t chipGaps = 0;
volatile uint32_t sendGaps = 0;
uint32_t lastMotionSeq = 0;        // motionSeq at the previous status line

// Raw frames waiting for the loop to send as `motion`: filled by the sensor
// task on core 0, emptied by tickMotion on core 1. `motionQueueSeq` is the
// stream index of the first one, and 0 starts a new stream.
portMUX_TYPE motionLock = portMUX_INITIALIZER_UNLOCKED;
uint8_t motionQueue[MOTION_QUEUE_FRAMES * MPU_FRAME_BYTES];
size_t motionQueued = 0;
uint32_t motionQueueSeq = 0;
// The loop's copy of a batch and the message it goes out in. Global, not on
// the stack: the loop task has 8 KB, and these are 11.
uint8_t motionBatch[MOTION_QUEUE_FRAMES * MPU_FRAME_BYTES];
char motionJson[64 + MOTION_QUEUE_FRAMES * MPU_FRAME_BYTES / 3 * 4 + 3];

// Forget what is queued and begin a new stream at seq 0. After samples were
// lost, and whenever there is nobody to send to, so that every connection's
// stream begins with a frame that follows nothing.
void restartMotionStream() {
  portENTER_CRITICAL(&motionLock);
  motionQueued = 0;
  motionQueueSeq = 0;
  portEXIT_CRITICAL(&motionLock);
}

// `n` frames just read from the FIFO, in order, as raw bytes.
void queueMotion(const uint8_t *frames, size_t n) {
  bool overflowed = false;
  portENTER_CRITICAL(&motionLock);
  if (motionQueued + n > MOTION_QUEUE_FRAMES) {
    // The loop has not sent for two seconds. What is queued is dropped, and
    // these frames start a new stream: seq 0 tells the model's side so.
    motionQueued = 0;
    motionQueueSeq = 0;
    overflowed = true;
  }
  memcpy(motionQueue + motionQueued * MPU_FRAME_BYTES, frames, n * MPU_FRAME_BYTES);
  motionQueued += n;
  portEXIT_CRITICAL(&motionLock);
  // Counted only while a stream is live. With no backend, tickMotion empties
  // the queue every pass, so it overflows only while connectBackend() holds the
  // loop, and a connect to a host that does not answer holds it for 3 s. Those
  // frames had nobody to go to, and the next connection starts at seq 0 anyway:
  // counting them made a board that waited for the laptop look as if it lost
  // samples. `backendReady` is the loop's, read here from the other core; for a
  // counter, a value one pass stale is fine.
  if (overflowed && backendReady) sendGaps = sendGaps + 1;
}

// Empty the FIFO and start it filling: also the way back after an overflow,
// since the frames in an overflowed FIFO are not known to start on a boundary.
bool startMotionFifo() {
  if (!writeRegister(sensorBus, mpuAddr, 0x23, 0x00)) return false;  // nothing into the FIFO
  writeRegister(sensorBus, mpuAddr, 0x1a, 0x02);  // DLPF 94 Hz accel / 98 Hz gyro, 1 kHz base
  writeRegister(sensorBus, mpuAddr, 0x19, 0x04);  // 1 kHz / (1 + 4) = 200 Hz
  writeRegister(sensorBus, mpuAddr, 0x6a, 0x04);  // FIFO reset
  delay(10);
  writeRegister(sensorBus, mpuAddr, 0x6a, 0x40);  // FIFO on
  writeRegister(sensorBus, mpuAddr, 0x23, 0x78);  // gyro x/y/z + accel into it
  uint8_t status;
  readRegister(sensorBus, mpuAddr, 0x3a, &status, 1);  // reading clears a stale overflow flag
  return true;
}

void initMotion() {
  for (uint8_t addr : MPU_ADDRS) {
    uint8_t who;
    // Anything that answers here is taken to be the MPU: 0x68 is the MPU-6050,
    // 0x70/0x71 the 6500/9250, and clones report other values (0x98, 0x72...).
    if (!readRegister(sensorBus, addr, 0x75, &who, 1)) continue;
    // No device reset, as neither the sketch that worked on this board nor
    // pi/pi_client/sensors/imu.py does one. The previous version reset the chip
    // because accel "answered with zeros"; that was the word() macro (see be16),
    // not the chip. Whatever an earlier run left behind
    // (the MPU keeps its power across an ESP32 restart) does not matter, because
    // every register the stream depends on is written here or in
    // startMotionFifo(). That sketch woke the chip with 0x00, its internal
    // oscillator; 0x01 is the Pi's choice and the datasheet's advice, a clock
    // from the gyro, and it is the clock the 200 Hz sample rate is counted on.
    if (!writeRegister(sensorBus, addr, 0x6b, 0x01)) continue;  // wake, gyro clock
    delay(10);
    writeRegister(sensorBus, addr, 0x6c, 0x00);  // no axis in standby
    writeRegister(sensorBus, addr, 0x1b, 0x18);  // gyro +-2000 deg/s
    writeRegister(sensorBus, addr, 0x1c, 0x18);  // accel +-16 g
    // Read the ranges back. Every value is divided by the +-16 g and
    // +-2000 deg/s scale, so a chip still at its defaults would report 8 times
    // the real motion: wrong for the Motion card, and a different signal from
    // the one the fall model learned. Nothing is better than that.
    uint8_t gyroRange = 0, accelRange = 0;
    if (!readRegister(sensorBus, addr, 0x1b, &gyroRange, 1) ||
        !readRegister(sensorBus, addr, 0x1c, &accelRange, 1) ||
        (gyroRange & 0x18) != 0x18 || (accelRange & 0x18) != 0x18) {
      Serial.printf("Motion sensor at 0x%02x did not keep +-16 g / +-2000 deg/s "
                    "(read back accel 0x%02x, gyro 0x%02x); motion is not sent\n",
                    addr, accelRange, gyroRange);
      return;
    }
    mpuAddr = addr;
    delay(100);  // the first samples after waking are zeros
    startMotionFifo();
    Serial.printf("Motion sensor: MPU at 0x%02x (WHO_AM_I 0x%02x), +-16 g +-2000 deg/s, 200 Hz FIFO\n",
                  addr, who);
    Readings probe;
    if (readMotion(probe))
      Serial.printf("Motion first read: accel %.3f %.3f %.3f g (about 1 g in total when still)\n",
                    probe.ax, probe.ay, probe.az);
    return;
  }
  Serial.println("Motion sensor: no MPU-6050 found at 0x68/0x69");
}

// One big-endian 16-bit reading. NOT named `word`: the ESP32 core defines
// `word(...)` as a macro for makeWord(...), which hands back its argument, so
// in the previous version of this file `word(2)` was 2. Every frame came out as
// accel 0.000 0.001 0.002 g and gyro 0.37 0.49 0.61 deg/s, whatever the board
// did, and the compiler's only hint was "variable 'word' set but not used".
int16_t be16(const uint8_t *p) {
  return (int16_t)((p[0] << 8) | p[1]);
}

// Accel x/y/z starting at `a` and gyro x/y/z starting at `g`, into g and deg/s.
void toUnits(const uint8_t *a, const uint8_t *g, Readings &r) {
  r.ax = be16(a) / MPU_ACCEL_LSB_PER_G;
  r.ay = be16(a + 2) / MPU_ACCEL_LSB_PER_G;
  r.az = be16(a + 4) / MPU_ACCEL_LSB_PER_G;
  r.gx = be16(g) / MPU_GYRO_LSB_PER_DPS;
  r.gy = be16(g + 2) / MPU_GYRO_LSB_PER_DPS;
  r.gz = be16(g + 4) / MPU_GYRO_LSB_PER_DPS;
}

bool readMotion(Readings &r) {
  uint8_t b[14];
  if (!mpuAddr || !readRegister(sensorBus, mpuAddr, 0x3b, b, 14)) return false;
  toUnits(b, b + 8, r);  // registers: accel, then temperature, then gyro
  return true;
}

// Empty the FIFO and begin a new stream, counted as a chip gap: the frames
// after this do not follow the ones before.
void resyncMotion(const char *why) {
  startMotionFifo();
  restartMotionStream();
  chipGaps = chipGaps + 1;  // not ++: C++20 deprecates it on a volatile
  if (MOTION_CSV_TO_SERIAL) Serial.println("M,GAP");
  if (why) Serial.printf("Motion: FIFO restarted (%s)\n", why);
}

// FIFO frames carry no marker, so a stream that loses one byte stays one byte
// off for good: every frame after it starts on a low byte, which reads as
// 5 to 16 g and +-2000 deg/s on a board lying still. That happened (2026-11-28):
// a still board decoded to |a| 11.9 g median and the fall service flagged a
// "fall" every 2 to 4 s for an hour, until the FIFO next overflowed. Two ways
// in, two checks. A short read of 0x74 has already taken bytes out of the
// FIFO, so it restarts it rather than carrying on mid-frame. And whatever the
// cause, the newest frame is compared with the data registers, which hold the
// same sample or one 5 ms newer: an aligned stream agrees to well under a g,
// a misaligned one is off by several. MISALIGNED_PASSES in a row (about
// 100 ms) is needed, so one sharp impact between two samples is never it.
constexpr float MISALIGNED_G = 1.5f;
constexpr int MISALIGNED_PASSES = 5;
int misalignedPasses = 0;

// Take every whole frame waiting in the FIFO and leave the newest in `r`, which
// is all the 2-second telemetry shows. Returns how many frames came out. On an
// overflow the stream restarts and the count is 0.
int drainMotion(Readings &r) {
  if (!mpuAddr) return 0;
  uint8_t b[MPU_READ_FRAMES * MPU_FRAME_BYTES];
  uint8_t status = 0;
  if (!readRegister(sensorBus, mpuAddr, 0x3a, &status, 1)) return 0;
  if (!readRegister(sensorBus, mpuAddr, 0x72, b, 2)) return 0;
  size_t count = ((size_t)b[0] << 8) | b[1];
  // Samples were lost. INT_STATUS's FIFO_OFLOW bit says so, but the register
  // map describes it for an enabled interrupt and none is enabled here, so a
  // full FIFO is checked too: it has already overwritten its oldest bytes.
  if ((status & 0x10) || count >= MPU_FIFO_BYTES) {
    resyncMotion(nullptr);
    return 0;
  }
  // Whole frames only. A frame still being written stays in the FIFO, and the
  // next pass starts on its first byte.
  size_t waiting = count / MPU_FRAME_BYTES;
  int taken = 0;
  uint8_t newest[6];  // the last frame's accel bytes, for the alignment check
  while (waiting > 0) {
    size_t n = waiting < MPU_READ_FRAMES ? waiting : MPU_READ_FRAMES;
    if (!readRegister(sensorBus, mpuAddr, 0x74, b, n * MPU_FRAME_BYTES)) {
      resyncMotion("short FIFO read");
      misalignedPasses = 0;
      return taken;
    }
    memcpy(newest, b + (n - 1) * MPU_FRAME_BYTES, 6);
    queueMotion(b, n);  // as read: the fall model's side decodes them
    for (size_t f = 0; f < n; ++f) {
      const uint8_t *p = b + f * MPU_FRAME_BYTES;
      toUnits(p, p + 6, r);  // FIFO frame: accel then gyro, temperature left out
      motionSeq = motionSeq + 1;
      ++taken;
      // Skip rather than block when the Serial buffer is full: a stalled task
      // overflows the FIFO, which is worse than a gap the <n> column shows.
      if (MOTION_CSV_TO_SERIAL && Serial.availableForWrite() >= 64)
        Serial.printf("M,%lu,%.3f,%.3f,%.3f,%.2f,%.2f,%.2f\n", (unsigned long)motionSeq, r.ax,
                      r.ay, r.az, r.gx, r.gy, r.gz);
    }
    waiting -= n;
  }
  uint8_t live[6];
  if (taken > 0 && readRegister(sensorBus, mpuAddr, 0x3b, live, 6)) {
    bool off = false;
    for (int i = 0; i < 6; i += 2)
      if (fabsf((be16(newest + i) - be16(live + i)) / MPU_ACCEL_LSB_PER_G) > MISALIGNED_G) off = true;
    misalignedPasses = off ? misalignedPasses + 1 : 0;
    if (misalignedPasses >= MISALIGNED_PASSES) {
      misalignedPasses = 0;
      resyncMotion("frames misaligned: FIFO and registers disagree");
    }
  }
  return taken;
}

// ── what the sensor task hands the loop ─────────────────────────────────────
// (`Readings` itself is declared with the other types, above the first function.)

Readings shared;
portMUX_TYPE sharedLock = portMUX_INITIALIZER_UNLOCKED;

float held(int32_t value, uint32_t at, bool finger) {
  return finger && at && millis() - at < HOLD_MS ? (float)value : NAN;
}

Seen seenOf(const Pulse &p) {
  Seen s;
  s.ir = p.lastIr;
  s.red = p.lastRed;
  s.bpm = (int)p.rawBpm;
  s.spo2 = (int)p.rawSpo2;
  s.finger = p.finger;
  return s;
}

void sensorTask(void *) {
  uint32_t lastTempMs = 0;
  float tempC = NAN;
  Readings motion;  // the newest MPU frame; kept across loops, since a 20 ms pass may find none
  for (;;) {
    drainPulse(pulse1);
    drainPulse(pulse2);
    drainMotion(motion);
    if (millis() - lastTempMs >= TELEMETRY_EVERY_MS) {
      lastTempMs = millis();
      tempC = readTemperature();
    }
    Readings r;
    r.bpm1 = held(pulse1.bpm, pulse1.bpmAt, pulse1.finger);
    r.spo21 = held(pulse1.spo2, pulse1.spo2At, pulse1.finger);
    r.bpm2 = held(pulse2.bpm, pulse2.bpmAt, pulse2.finger);
    r.spo22 = held(pulse2.spo2, pulse2.spo2At, pulse2.finger);
    r.p1 = seenOf(pulse1);
    r.p2 = seenOf(pulse2);
    r.tempC = tempC;
    r.ax = motion.ax; r.ay = motion.ay; r.az = motion.az;
    r.gx = motion.gx; r.gy = motion.gy; r.gz = motion.gz;
    portENTER_CRITICAL(&sharedLock);
    shared = r;
    portEXIT_CRITICAL(&sharedLock);
    vTaskDelay(pdMS_TO_TICKS(20));  // 25 samples a second arrive; this drains them in ones and twos
  }
}

// ── WebSocket ───────────────────────────────────────────────────────────────

bool readExact(uint8_t *dest, size_t count, uint32_t timeoutMs = 3000) {
  uint32_t since = millis();
  size_t done = 0;
  while (done < count && millis() - since < timeoutMs) {
    int n = socketClient->read(dest + done, count - done);
    if (n > 0) { done += n; since = millis(); }
    else { if (!socketClient->connected()) return false; delay(1); }
  }
  return done == count;
}

bool sendFrame(uint8_t opcode, const uint8_t *data, size_t len) {
  if (!socketClient || !socketClient->connected() || len > 65535) return false;
  uint8_t header[8];
  size_t n = 0;
  header[n++] = 0x80 | opcode;
  if (len < 126) header[n++] = 0x80 | len;
  else { header[n++] = 0x80 | 126; header[n++] = len >> 8; header[n++] = len; }
  uint32_t mask = esp_random();
  memcpy(header + n, &mask, 4);
  n += 4;
  if (socketClient->write(header, n) != n) return false;
  uint8_t block[128];
  const uint8_t *maskBytes = (const uint8_t *)&mask;
  for (size_t pos = 0; pos < len;) {
    size_t take = min(sizeof(block), len - pos);
    for (size_t i = 0; i < take; ++i) block[i] = data[pos + i] ^ maskBytes[(pos + i) & 3];
    if (socketClient->write(block, take) != take) return false;
    pos += take;
  }
  return true;
}

// `why` is printed, once, when there was a connection to lose. Every
// disconnect says why, so a log of one tells which of them it was.
void disconnectBackend(const char *why = nullptr) {
  if (why && socketClient) Serial.printf("Disconnected: %s\n", why);
  backendReady = false;
  listening = false;
  mediaOn = false;
  if (socketClient) socketClient->stop();
  socketClient = nullptr;
}

bool connectBackend() {
  disconnectBackend();
  if (BACKEND_USE_TLS) {
    if (!BACKEND_CA_CERT[0]) { Serial.println("Set BACKEND_CA_CERT for wss://"); return false; }
    // Started once, with three servers: a phone hotspot often resolves or
    // reaches only some of them, and restarting SNTP on every attempt (as this
    // did, with pool.ntp.org alone) throws away a sync still in flight.
    static bool ntpStarted = false;
    if (!ntpStarted) {
      configTime(0, 0, "time.google.com", "time.cloudflare.com", "pool.ntp.org");
      ntpStarted = true;
    }
    uint32_t start = millis();
    while (time(nullptr) < 1700000000 && millis() - start < 15000) delay(100);
    if (time(nullptr) < 1700000000) {
      Serial.println("TLS clock not set: no NTP answer over this Wi-Fi (UDP 123 blocked?)");
      return false;
    }
    secureClient.setCACert(BACKEND_CA_CERT);
    socketClient = &secureClient;
  } else socketClient = &localClient;
  socketClient->setTimeout(3000);
  if (!socketClient->connect(BACKEND_HOST, BACKEND_PORT)) {
    Serial.println("Backend not reachable; retrying"); disconnectBackend(); return false;
  }

  uint8_t nonce[16];
  for (uint8_t &b : nonce) b = (uint8_t)esp_random();
  uint8_t key[32]; size_t keyLen = 0;
  if (mbedtls_base64_encode(key, sizeof(key), &keyLen, nonce, sizeof(nonce)) != 0) {
    disconnectBackend(); return false;
  }
  key[keyLen] = 0;
  socketClient->print(String("GET ") + BACKEND_PATH + " HTTP/1.1\r\nHost: " +
                      BACKEND_HOST + ":" + BACKEND_PORT +
                      "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
                      "Sec-WebSocket-Key: " + (char *)key +
                      "\r\nSec-WebSocket-Version: 13\r\n\r\n");
  String status = socketClient->readStringUntil('\n');
  if (status.indexOf(" 101 ") < 0) {
    Serial.println(String("WebSocket handshake failed: ") + status);
    disconnectBackend(); return false;
  }
  while (socketClient->connected()) {
    String line = socketClient->readStringUntil('\n');
    if (line == "\r" || line.length() == 0) break;
  }
  char hello[160];
  // `on_wake`: hold the microphone until the server says `listen`. See the top.
  // `media: "pcm"`: this board cannot decode a radio stream, so the server does
  // it and sends the audio down this socket like a spoken reply.
  snprintf(hello, sizeof(hello),
           "{\"type\":\"hello\",\"uid\":\"%s\",\"listen\":\"on_wake\",\"media\":\"pcm\"}",
           PERSON_UID);
  if (!sendFrame(1, (const uint8_t *)hello, strlen(hello))) {
    disconnectBackend(); return false;
  }
  awaitingPong = false;
  lastPingMs = millis();
  Serial.println("WebSocket connected; waiting for ready");
  return true;
}

// ── speaker ─────────────────────────────────────────────────────────────────
// The socket is read by the loop, the amplifier is fed by its own task, and a
// byte buffer sits between them. Before this, one 512-byte read (about 10 ms of
// sound at 24 kHz) was written straight to the amplifier, so any late packet
// over TLS, and every telemetry or 200 Hz motion send made between chunks,
// ran the I2S DMA dry: a break in the voice, nearly all the time. The task
// holds back until PLAY_PREBUFFER_BYTES are queued (or the reply's tail has
// stopped arriving), and after an underrun it waits for that much again
// rather than stuttering through whatever trickles in.
const size_t PLAY_BUFFER_BYTES = 32768;       // ~0.7 s at 24 kHz, 16-bit mono
const size_t PLAY_PREBUFFER_BYTES = 9600;     // 200 ms
const uint32_t PLAY_TAIL_MS = 150;            // no new bytes this long: play what is left
StreamBufferHandle_t playBuf = nullptr;
volatile uint32_t lastEnqueueMs = 0;
volatile uint32_t playedChunks = 0, underruns = 0, amplifierWrites = 0;

void playerTask(void *) {
  static uint8_t pcm[512];
  static int16_t stereo[512];
  bool primed = false;
  for (;;) {
    size_t avail = xStreamBufferBytesAvailable(playBuf);
    if (!primed) {
      if (avail >= PLAY_PREBUFFER_BYTES || (avail >= 2 && millis() - lastEnqueueMs > PLAY_TAIL_MS))
        primed = true;
      else { vTaskDelay(pdMS_TO_TICKS(2)); continue; }
    }
    size_t got = xStreamBufferReceive(playBuf, pcm, sizeof(pcm), 0);
    got &= ~(size_t)1;
    if (!got) { primed = false; underruns++; vTaskDelay(pdMS_TO_TICKS(2)); continue; }
    for (size_t i = 0; i < got / 2; ++i) {
      int16_t sample = (int16_t)(pcm[i * 2] | (pcm[i * 2 + 1] << 8));
      stereo[i * 2] = stereo[i * 2 + 1] = sample;
    }
    amplifier.write((const uint8_t *)stereo, got * 2);  // blocks until the DMA takes it
    amplifierWrites++;
    if (!mediaOn) lastAudioMs = millis();  // the microphone stays gated until the speaker is really quiet
  }
}

void playAudio(size_t bytes) {
  while (bytes) {
    size_t take = min(bytes, (size_t)512);
    if (take & 1) --take;
    if (!take) { uint8_t extra; readExact(&extra, 1); break; }
    uint8_t pcm[512];
    if (!readExact(pcm, take)) { disconnectBackend("the server stopped in the middle of a reply"); return; }
    if (!mediaOn) lastAudioMs = millis();
    if (amplifierReady && playBuf) {
      size_t sent = 0;
      uint32_t since = millis();
      while (sent < take && millis() - since < 2000) {  // full: the speaker drains it in real time
        size_t n = xStreamBufferSend(playBuf, pcm + sent, take - sent, pdMS_TO_TICKS(20));
        if (n) { sent += n; since = millis(); lastEnqueueMs = millis(); }
      }
      playedChunks++;
    } else if (amplifierReady) {
      // No buffer (it did not allocate): the old way, straight to the amplifier.
      int16_t stereo[256 * 2];
      for (size_t i = 0; i < take / 2; ++i) {
        int16_t sample = (int16_t)(pcm[i * 2] | (pcm[i * 2 + 1] << 8));
        stereo[i * 2] = stereo[i * 2 + 1] = sample;
      }
      amplifier.write((const uint8_t *)stereo, take * 2);
    }
    bytes -= take;
    // A reply holds the loop for as long as it plays, and the phone calls a
    // device quiet for 10 s disconnected. Seen on hardware: 8-9 s gaps. The
    // motion stream would fall two seconds behind and start again.
    tickTelemetry();
    tickMotion();
    if (!socketClient) return;  // that report failed, and the connection with it
  }
  lastAudioMs = millis();
}

// A frame this device does not use, read and thrown away. Hanging up on it
// instead would drop the call every time the server sent a long message, such
// as play_media with several station URLs.
bool skipPayload(uint64_t length) {
  uint8_t sink[256];
  while (length) {
    size_t take = length < sizeof(sink) ? (size_t)length : sizeof(sink);
    if (!readExact(sink, take)) return false;
    length -= take;
  }
  return true;
}

bool receiveFrame() {
  uint8_t hdr[2];
  if (!readExact(hdr, 2)) return false;
  uint64_t length = hdr[1] & 127;
  if (length == 126) {
    uint8_t ext[2]; if (!readExact(ext, 2)) return false;
    length = (ext[0] << 8) | ext[1];
  } else if (length == 127) {
    uint8_t ext[8]; if (!readExact(ext, 8)) return false;
    length = 0;
    for (uint8_t b : ext) length = (length << 8) | b;
  }
  bool masked = hdr[1] & 0x80;
  uint8_t mask[4];
  if (masked && !readExact(mask, 4)) return false;
  if (masked) return false;  // a server never masks; this is not our server
  uint8_t opcode = hdr[0] & 0x0f;
  if (opcode == 2 || opcode == 0) {  // PCM from the server, streamed straight to the speaker
    playAudio((size_t)length);
    return socketClient && socketClient->connected();
  }
  uint8_t control[512];
  if (length >= sizeof(control)) {
    // play_media with several station URLs is this long. The URLs are of no
    // use here (the server plays them for us), but the frame still says that
    // music has started, and `type` comes first.
    uint8_t head[64];
    if (length > sizeof(head) && opcode == 1) {
      if (!readExact(head, sizeof(head))) return false;
      head[sizeof(head) - 1] = 0;
      if (strstr((char *)head, "\"type\":\"play_media\"")) mediaOn = true;
      return skipPayload(length - sizeof(head));
    }
    return skipPayload(length);
  }
  if (!readExact(control, (size_t)length)) return false;
  control[length] = 0;
  if (opcode == 9) return sendFrame(10, control, length);  // ping -> pong
  if (opcode == 10) { awaitingPong = false; return true; }  // the answer to keepAlive's ping
  if (opcode == 8) return false;
  if (opcode == 1) {
    if (strstr((char *)control, "\"ready\"")) { backendReady = true; Serial.println("Backend ready"); }
    if (strstr((char *)control, "\"type\":\"play_media\"")) mediaOn = true;
    if (strstr((char *)control, "\"type\":\"stop_media\"")) mediaOn = false;
    if (strstr((char *)control, "\"clear_audio\"")) {
      lastAudioMs = millis();
      if (playBuf) xStreamBufferReset(playBuf);  // barge-in: drop what was queued, not just what is coming
    }
    // The whole type, quotes and all: the server sends `{"type":"listen"}`
    // and `{"type":"sleep"}`, and a bare "listen" could be inside some other
    // message's text.
    if (strstr((char *)control, "\"type\":\"listen\"")) {
      listening = true;
      Serial.println("Listening");
    }
    if (strstr((char *)control, "\"type\":\"sleep\"")) {
      listening = false;
      Serial.println("Asleep: the microphone is not sent until the next listen");
    }
    if (strstr((char *)control, "\"session_closed\"")) {
      Serial.println(String("Session closed: ") + (char *)control);
      return false;
    }
  }
  return true;
}

// ── telemetry ───────────────────────────────────────────────────────────────

void appendField(char *json, size_t capacity, const char *name, float value, int decimals) {
  if (isnan(value)) return;  // not measured: left out, never 0
  char field[48];
  snprintf(field, sizeof(field), ",\"%s\":%.*f", name, decimals, value);
  strncat(json, field, capacity - strlen(json) - 1);
}

void sendTelemetry() {
  Readings r;
  portENTER_CRITICAL(&sharedLock);
  r = shared;
  portEXIT_CRITICAL(&sharedLock);

  char json[400] = "{\"type\":\"telemetry\"";
  appendField(json, sizeof(json), "heart_rate_bpm", isnan(r.bpm1) ? r.bpm2 : r.bpm1, 0);
  appendField(json, sizeof(json), "spo2_percent", isnan(r.spo21) ? r.spo22 : r.spo21, 0);
  appendField(json, sizeof(json), "pulse_rate_bpm", r.bpm2, 0);
  appendField(json, sizeof(json), "temperature_c", r.tempC, 2);
  // All six or none: the server drops a half sample.
  if (!isnan(r.ax) && !isnan(r.gz)) {
    appendField(json, sizeof(json), "accel_x_g", r.ax, 3);
    appendField(json, sizeof(json), "accel_y_g", r.ay, 3);
    appendField(json, sizeof(json), "accel_z_g", r.az, 3);
    appendField(json, sizeof(json), "gyro_x_dps", r.gx, 1);
    appendField(json, sizeof(json), "gyro_y_dps", r.gy, 1);
    appendField(json, sizeof(json), "gyro_z_dps", r.gz, 1);
  }
  strncat(json, "}", sizeof(json) - strlen(json) - 1);

  if (backendReady && !sendFrame(1, (const uint8_t *)json, strlen(json))) {
    disconnectBackend("could not send a reading");
  }
  Serial.print(json);
  logPulse("p1", r.p1);
  logPulse("p2", r.p2);
  Serial.println();
}

// After each report, what each pulse sensor saw: whether a finger is on it,
// its light levels, and the algorithm's newest answer (bpm/SpO2, -1 for none)
// before the steadiness check. This is what tells a dim or saturated sensor
// from a moving finger.
void logPulse(const char *name, const Seen &s) {
  Serial.printf("  | %s %s ir=%lu red=%lu", name, s.finger ? "finger" : "no-finger",
                (unsigned long)s.ir, (unsigned long)s.red);
  if (s.ir >= SATURATED_IR) Serial.print(" SATURATED");
  if (s.finger) Serial.printf(" algo=%d/%d", s.bpm, s.spo2);
}

// The server answers a ping by itself (the `ws` library does). Called after
// every frame that arrived has been read, so a pong queued behind a long
// reply is counted before the clock is checked.
bool keepAlive() {
  if (!backendReady) return true;
  uint32_t now = millis();
  if (awaitingPong) {
    if (now - lastPingMs < PONG_WITHIN_MS) return true;
    disconnectBackend("no answer to a ping in 10 s: the link died");
    return false;
  }
  if (now - lastPingMs < PING_EVERY_MS) return true;
  if (!sendFrame(9, nullptr, 0)) {
    disconnectBackend("could not send a ping");
    return false;
  }
  lastPingMs = now;
  awaitingPong = true;
  return true;
}

// Why the chip last started. A board that "just disconnects" has usually
// restarted, and this is the only place the reason survives the restart.
const char *resetReason() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "power on";
    case ESP_RST_EXT: return "the reset pin";
    case ESP_RST_SW: return "a software restart";
    case ESP_RST_PANIC: return "CRASH: the lines just before the restart say where";
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT: return "WATCHDOG: something held the chip for seconds";
    case ESP_RST_BROWNOUT:
      return "BROWNOUT: the supply voltage dipped (speaker and Wi-Fi together on a weak USB port or cable)";
    default: return "other";
  }
}

// Why the hotspot dropped us, as ESP-IDF numbers it: 200 lost beacons (out
// of range, or power saving), 201 the network is gone, 2/15/202/204 the
// password or the WPA3 handshake.
void onWifiDropped(WiFiEvent_t, WiFiEventInfo_t info) {
  Serial.printf("Wi-Fi dropped, reason %d\n", (int)info.wifi_sta_disconnected.reason);
}

void tickTelemetry() {
  if (millis() - lastTelemetryMs < TELEMETRY_EVERY_MS) return;
  lastTelemetryMs = millis();
  sendTelemetry();
}

// Every MOTION_BATCH_MS, every frame the sensor task queued, as one `motion`:
// {"type":"motion","seq":N,"hz":200,"frames":"<base64>"}.
void tickMotion() {
  if (!mpuAddr) return;
  if (!backendReady) {
    restartMotionStream();  // nobody to send to; the next connection starts afresh
    return;
  }
  if (millis() - lastMotionSendMs < MOTION_BATCH_MS) return;
  lastMotionSendMs = millis();
  size_t n;
  uint32_t seq;
  portENTER_CRITICAL(&motionLock);
  n = motionQueued;
  seq = motionQueueSeq;
  memcpy(motionBatch, motionQueue, n * MPU_FRAME_BYTES);
  motionQueued = 0;
  motionQueueSeq += n;
  portEXIT_CRITICAL(&motionLock);
  if (n == 0) return;

  int head = snprintf(motionJson, sizeof(motionJson),
                      "{\"type\":\"motion\",\"seq\":%lu,\"hz\":%d,\"frames\":\"",
                      (unsigned long)seq, MOTION_HZ);
  size_t written = 0;
  // Leaves room after the base64 (and the NUL mbedtls writes) for `"}`.
  if (mbedtls_base64_encode((unsigned char *)motionJson + head, sizeof(motionJson) - head - 1,
                            &written, motionBatch, n * MPU_FRAME_BYTES) != 0) {
    restartMotionStream();  // cannot happen at this size; if it does, the frames are a hole
    return;
  }
  size_t len = head + written;
  motionJson[len++] = '"';
  motionJson[len++] = '}';
  if (!sendFrame(1, (const uint8_t *)motionJson, len)) disconnectBackend("could not send motion");
}

// ── setup and loop ──────────────────────────────────────────────────────────

void setup() {
  Serial.begin(MOTION_CSV_TO_SERIAL ? 921600 : 115200);
  delay(1000);
  Serial.println("Shravaan ESP32-S3 starting");
  Serial.printf("Last reset: %s (code %d)\n", resetReason(), (int)esp_reset_reason());
  // 100 kHz, which is what the sketch that ran on this board used; 400 kHz
  // never has. 100 kHz carries about 11 KB a second. The 200 Hz motion stream
  // is 2.4 KB of it plus register reads, and the pulse sensor and thermometer
  // sharing this bus add a few hundred bytes: about a third, counted in bytes.
  sensorBus.begin(SDA0, SCL0, 100000);
  pulseBus.begin(SDA1, SCL1, 100000);
  pulse1.present = initPulse(pulse1);
  pulse2.present = initPulse(pulse2);
  initTemperature();
  initMotion();
  Serial.printf("pulse_1: %s; pulse_2: %s; temperature: %s\n",
                pulse1.present ? "found" : "MISSING", pulse2.present ? "found" : "MISSING",
                tempPresent ? "found" : "MISSING");
  // Core 0, beside Wi-Fi, at low priority: the loop on core 1 is busy with audio.
  xTaskCreatePinnedToCore(sensorTask, "sensors", 8192, nullptr, 1, nullptr, 0);

  mic.setPins(MIC_BCLK, MIC_WS, -1, MIC_DIN);
  micReady = mic.begin(I2S_MODE_STD, 16000, I2S_DATA_BIT_WIDTH_32BIT,
                       I2S_SLOT_MODE_MONO, I2S_STD_SLOT_LEFT);
  amplifier.setPins(AMP_BCLK, AMP_LRCK, AMP_DOUT);
  amplifierReady = amplifier.begin(I2S_MODE_STD, 24000, I2S_DATA_BIT_WIDTH_16BIT,
                                   I2S_SLOT_MODE_STEREO);
  if (amplifierReady) {
    playBuf = xStreamBufferCreate(PLAY_BUFFER_BYTES, 1);
    // Core 1 with the loop, above it: the I2S write must never wait on a TLS read.
    if (playBuf) {
      if (xTaskCreatePinnedToCore(playerTask, "speaker", 8192, nullptr, 3, nullptr, 1) != pdPASS) {
        Serial.println("Speaker task did not start: playing straight to the amplifier");
        vStreamBufferDelete(playBuf);
        playBuf = nullptr;
      }
    } else {
      Serial.println("Speaker buffer: out of memory, playing straight to the amplifier");
    }
  }
  Serial.printf("Mic: %s; amplifier: %s\n", micReady ? "ready" : "error",
                amplifierReady ? "ready" : "error");
  WiFi.mode(WIFI_STA);
  // Power saving dozes the radio between the hotspot's beacons, and phone
  // hotspots are known to drop an ESP32 that does. This device streams the
  // microphone all the time, so the radio was barely dozing anyway.
  WiFi.setSleep(false);
  WiFi.onEvent(onWifiDropped, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWifiAttemptMs = millis();
}

void loop() {
  if (millis() - lastStatusMs >= 5000) {
    uint32_t now = millis(), seq = motionSeq;
    // Frames per second since the last line, timed by this board's crystal:
    // the one number that says the stream is what the fall model expects
    // (200). The first line's interval began before the stream did.
    char motion[64] = "none";
    if (mpuAddr && lastStatusMs)
      snprintf(motion, sizeof(motion), "%.0f Hz, gaps: %lu chip, %lu send",
               (seq - lastMotionSeq) * 1000.0f / (now - lastStatusMs), (unsigned long)chipGaps,
               (unsigned long)sendGaps);
    else if (mpuAddr)
      strcpy(motion, "starting");
    lastMotionSeq = seq;
    lastStatusMs = now;
    if (playedChunks)
      Serial.printf("Speaker: %lu chunks queued, %lu written, %lu underruns, %u bytes buffered\n",
                    (unsigned long)playedChunks, (unsigned long)amplifierWrites,
                    (unsigned long)underruns,
                    playBuf ? (unsigned)xStreamBufferBytesAvailable(playBuf) : 0u);
    Serial.printf("Wi-Fi: %s; IP: %s; backend: %s; mic: %s; motion: %s\n",
                  WiFi.status() == WL_CONNECTED ? "connected" : "waiting",
                  WiFi.localIP().toString().c_str(), backendReady ? "ready" : "waiting",
                  listening ? "listening" : "asleep", motion);
  }
  tickTelemetry();
  tickMotion();
  if (WiFi.status() != WL_CONNECTED) {
    if (socketClient) disconnectBackend("Wi-Fi lost");
    if (millis() - lastWifiAttemptMs >= 10000) {
      lastWifiAttemptMs = millis();
      WiFi.disconnect();
      WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    }
    delay(20);
    return;
  }
  if (socketClient && !socketClient->connected()) disconnectBackend("the connection dropped");
  if (!socketClient) {
    if (millis() - lastSocketAttemptMs >= 5000) {
      lastSocketAttemptMs = millis();
      connectBackend();
    }
    delay(20);
    return;
  }
  while (socketClient && socketClient->available()) {
    if (!receiveFrame()) {
      disconnectBackend("the server closed it, or a message from it broke off");
      return;
    }
  }
  if (!keepAlive()) return;
  if (!micReady) { delay(20); return; }
  size_t bytes = mic.readBytes((char *)micRaw, sizeof(micRaw));
  // Read continuously to discard microphone echo and stale samples while playing.
  if (!backendReady || !listening || millis() - lastAudioMs < 400) return;
  size_t samples = bytes / sizeof(micRaw[0]);
  for (size_t i = 0; i < samples; ++i) micPcm[i] = (int16_t)(micRaw[i] >> 16);
  if (samples && !sendFrame(2, (const uint8_t *)micPcm, samples * sizeof(int16_t)))
    disconnectBackend("could not send microphone audio");
}