# ADR 0016 — Fresh device readings for voice, as a tool, only by opt-in

**Status:** Accepted · **Date:** 2026-11-25 · **Revised:** 2026-11-27 (a tool,
not a prompt block; see "Rejected")

## Context

The ESP32 sends heart rate, SpO₂, pulse and temperature telemetry over the
device WebSocket every two seconds. The backend admits the device, parses each
frame and stores plausible values in the in-process `SensorReadings` buffer.
The phone can read that buffer, but it is intentionally separate from the
safety service and the voice model. Consequently, the model cannot answer
about the readings shown in the Health tab.

The sensor-to-server-to-UI path is already live; there is no need to open a
second connection or involve speech recognition to make the latest values
available to voice.

## Decision

1. **A separate opt-in, off by default.** `DEVICE_SENSORS_TOOL=true` requires
   `DEVICE_SENSORS_ENABLED=true`. It registers one tool, `device_readings`
   (`ai/src/tools/device-sensors.ts`), from the `sensors` capability. Nothing
   is added to identity context, conversation memory or the prompt. Typed chat
   does not use the tool registry and so never has it.
2. **Latest frame only, and only while fresh.** The tool reads the admitted
   person's newest telemetry frame synchronously. A frame over 10 seconds old
   is `{ available: false, reason: "device_not_reporting" }`, and a fresh frame
   that measured nothing (no finger on the sensor) is `"nothing_measured"`:
   data, not errors. Minute history, raw IR/red levels, and other people's
   readings are never returned. `received_at` is the server's receipt time,
   since the device sends none, and `seconds_ago` is computed rather than left
   to the model.
3. **Reference, not medical interpretation.** A result is a number, a unit and
   a time, plus `source: "device_estimate"`. There is a test asserting that is
   all it carries. The description tells the model to say only those, to call
   them the device's estimate, and never to judge or advise. The readings still
   do not reach the safety service, its anomaly bands, or its family alerts.
4. **The model asks; it is not told.** Because nothing is in the prompt, the
   model cannot raise a reading on a turn where nobody asked. Under the prompt
   block, that silence was only an instruction.

## Rejected: the newest frame in every voice prompt

The first version of this ADR (2026-11-25) rendered the frame, with a rules
paragraph, at the end of the system message on every voice turn. It was
replaced two days later, before it was committed, because:

- **It broke the prompt cache for the whole conversation.** The block changed
  every turn (a frame every two seconds, its age every second), and it sat in
  the system message, which comes before the history. The byte-identical
  prefix therefore ended before the history on every turn. "Put it last" only
  protects the system message, not the turns that follow it.
- **Every turn paid its tokens**, including the many that had nothing to do
  with a reading.
- **"Do not bring them up" was a request.** The model saw a heart rate on every
  turn and was asked to keep quiet about it. A tool makes that structural.

## Consequences

- The deployment operator must explicitly turn the feature on; the setting is
  global, not per person. Do not enable it for real users without an
  appropriate consent decision.
- A turn that asks for a reading takes one more model round before it speaks.
  Every other turn costs nothing.
- **Unmeasured:** whether the model chooses `device_readings` over
  `recent_vitals` for "what is my pulse right now", above all on code-mixed
  speech. The descriptions are written to separate "now, from the device" from
  "recorded earlier". A live probe should check that before anybody relies on
  it.
- `DEVICE_SENSORS_IN_PROMPT=true`, the old name, refuses to boot and names the
  new one, so an old `.env` does not come up with the feature silently off.
  `=false` still boots.
- A reconnecting device's values are absent until fresh telemetry arrives.
  Stale readings are never presented as current.
- Measurements remain estimates from the device's sensor pipeline, not
  clinically validated readings. A hardware measurement-validation study and a
  per-person consent control remain open work.
- The health snapshot (ADR 0014) is still a system-message block that moves
  between turns (its `minutes_ago` does), so where it is switched on it has the
  same cache cost. It is not changed here.
