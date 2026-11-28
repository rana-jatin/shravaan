# ADR 0018 — A device's readings and falls, labelled and alerted in this process

**Status:** Accepted · **Date:** 2026-11-28 · **Not yet run on hardware**

**Changes:** five statements in `CLAUDE.md`, each of which now says "except under
`DEVICE_ALERTS_ENABLED`":

- the bands live in the Python service and nowhere else
- nothing tells anybody their reading looked wrong
- the phone never compares against a band
- the device's telemetry alerts nobody
- an ESP32 fall is shown and NOTHING ELSE

**Pauses:** ADR 0017, after its stage 1. This ADR is what stage 1's bands are used for.

## Context

The ESP32 sends heart rate, SpO₂, a second pulse and skin temperature every two seconds, and
the laptop's fall service scores its motion. None of it reaches the safety service: the board
has no credential there, and the companion's routes cannot file a fall. So an out-of-range
reading raised nothing, and a detected fall was a log line that said `told: nobody`.

The owner asked for three things:

- a label on each vital saying safe or unsafe
- an alert system
- an alert when a fall is detected

Merging the safety service into Node (ADR 0017) would deliver this eventually, by way of eight
stages. Everything needed already exists in this process: the vitals alert ladder, its reviewed
copy, the mailer, and (since ADR 0017 stage 1) a verified port of the bands.

## Decision

1. **The same bands, judged here, handed in.**
   - `judgeDeviceReadings` (`safety/src/domain/device-readings.ts`) applies the anomaly bands to
     a device frame. A second pulse sensor is judged as a heart rate.
   - `ai/` may not import `@sp-i/safety` (ADR 0017), so it declares `ReadingJudge`, and
     `backend/src/composition/device-alerts.ts` hands the implementation in.
   - No threshold appears anywhere in `ai/` or in the phone.
2. **The wire says what was checked; the phone says "Safe" or "Unsafe".**
   - The readings route carries `statuses`, which is `in_range` or `out_of_range` for each
     newest value.
   - The phone words them "Safe" and "Unsafe". That wording was the owner's choice. "In range /
     Out of range" was recommended and declined.

   ⚠ The bands are "staying quiet would be wrong" bounds, so "Safe" includes a resting pulse of
   175 and SpO₂ of 91. The spoken form says "inside its alert range" for that reason.
3. **Alerts go onto the existing ladder.** The flow is the vitals one, unchanged: ask, ask again
   after 2 minutes, email `EMERGENCY_CONTACTS` after a further 3, and give up at 30. It uses the
   same copy and the same contacts (`ai/src/vitals/alert-ladder.ts`, now shared).
   - **Readings.** An alert opens after a reading has been out of range for
     `DEVICE_ALERT_SUSTAIN_SECONDS` (10, five frames). One frame of a fingertip sensor on a
     moving finger is not an event: on hardware it read 57 and then 187, two seconds apart.
     That is judgement, not calibration.
   - **Falls.** An alert opens at once.
   - **Folding.** While a ladder of one kind is open for a person, nothing opens another of that
     kind. After one opens, that kind waits `DEVICE_ALERT_COOLDOWN_MINUTES` (15), the safety
     service's cooldown rule.
4. **The phone shows a banner while an alert is open** (`GET /api/cap/device_alerts/open`). It
   names the readings, never their values, and says how far the ladder has got. The fall card
   says whether anybody is told, under every state.
5. **Off by default.** `DEVICE_ALERTS_ENABLED=true` requires `DEVICE_SENSORS_ENABLED=true`, or
   the server refuses to boot. Falls also need `FALL_DETECTOR_URL`, and the boot line says when
   they are not watched.

## What this does not do

- **It does not write anything to the safety service's record.** The readings are still a
  24-hour display buffer in the process, and the falls are what `fall.ts` keeps.
- **An open ladder is lost on restart** unless `REDIS_URL` holds the escalation store.
- **The device still never says a number or a judgement.** The voice tools and the prompt are
  unchanged.
- **There is no push notification.** The banner shows only while the phone has the app open.
  The email is what reaches somebody who is not looking.

## Risks, stated

- **False alarms.** The heart rate and SpO₂ come from a hobby fingertip sensor that has not
  been validated, and the fall model was validated on SisFall, not on this device. The ladder
  asks before it emails for exactly this reason. Expect the first weeks to show how often it
  asks for nothing.
- **"Safe" claims more than the bands know** (decision 2).
- **Two copies of the bands.** Python's and the Node port's agree today: 682 inputs were checked
  against each other in ADR 0017 stage 1. A band changed in one place must change in both
  until the Python service is gone.

## Verified

- `safety/test/device-readings.test.ts`
- `ai/test/device-alerts.test.ts`: the sustain rule, folding, cooldown, falls, the banner's
  fields, and the ladder end to end with a stand-in judge.
- `backend/test/device-alerts.test.ts`: a booted server, with telemetry on the device socket
  judged by the real bands and read back on both phone routes.
- `mobile/test/device-sensor-service.test.ts`

None of this has run on the ESP32. The first check on hardware is a fingertip held off-band, or
the board dropped onto a cushion, watched through the boot line, the banner and the inbox.
