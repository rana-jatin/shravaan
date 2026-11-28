/**
 * The anomaly bands, handed to the capabilities that judge a device's readings.
 *
 * THE ONE PLACE `@sp-i/ai` AND `@sp-i/safety` MEET (docs/adr/0017): `ai/` may
 * not import the bands, so it declares `ReadingJudge` and this hands it the
 * implementation. The two types are written apart and agree by shape, and
 * the assignment below is the check that they still do. See docs/adr/0018.
 */

import type { ReadingJudge } from "@sp-i/ai/vitals/device-alerts.ts";
import { judgeDeviceReadings } from "@sp-i/safety/domain/device-readings.ts";

export const deviceReadingJudge: ReadingJudge = judgeDeviceReadings;
